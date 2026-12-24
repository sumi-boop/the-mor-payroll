/**
 * 従業員本人の個人情報・振込口座・年末調整基礎情報。
 * - 本人: actor.employeeId の1件だけ(従業員ID・法人IDは入力から受け取らない)。
 * - 給与担当: 同一法人の入力完了状況の一覧と、年末調整用CSV。店長は呼べない(ルート側でも拒否)。
 * - 内容は pii.ts で暗号化した1つの文字列として保存する。監査ログ・エラー文・レスポンスに個人情報の値は入れない。
 * - 別法人・存在しない従業員は同じ扱い(0件 / 同じ403・404)。DBのRLSも、本人と給与担当以外には自法人でも0行にする。
 */
import { type Actor, type Db, HttpError, atomic, auditLog, isUniqueViolation, requirePayrollAccess, requireRole, scoped } from "../authz";
import { tenantDb } from "../tenant";
import { recoveryEmailStatusDb } from "@/lib/auth/accountDb";
import { PiiCryptoError, decryptPii, encryptPii } from "../pii";
import {
  COMPLETENESS_BITS, type ProfilePayload, type SaveProfileInput, buildCsv, completenessOf, isComplete, last4, missingLabels, normalizeStored, toView,
} from "../privateProfile";

const UNAVAILABLE = "この機能は現在ご利用いただけません。管理者へお問い合わせください";
const CONFLICT = "他の端末または別の操作で情報が更新されています。画面を読み込み直してから、もう一度入力してください";
export const MAX_EXPORT = 500;

export function mapCrypto(e: unknown): never {
  if (e instanceof PiiCryptoError) {
    // 鍵の設定不備は 503、復号不能は 500。どちらも個人情報・鍵・暗号文は出さない
    throw new HttpError(e.kind === "config" ? 503 : 500, e.kind === "config" ? UNAVAILABLE : "情報を読み出せませんでした。管理者へお問い合わせください");
  }
  throw e;
}

function selfEmployeeId(actor: Actor): string {
  requireRole(actor, "employee", "manager", "payroll");
  if (!actor.employeeId) throw new HttpError(403, "従業員情報が紐付いていません");
  return actor.employeeId;
}

function decrypt(row: { encryptedPayload: string; keyVersion: number; companyId: string; employeeId: string }): ProfilePayload {
  try {
    return normalizeStored(decryptPii(row.encryptedPayload, row.keyVersion, { companyId: row.companyId, employeeId: row.employeeId }));
  } catch (e) {
    return mapCrypto(e);
  }
}

const summary = (completeness: number) => ({ complete: isComplete(completeness), missing: missingLabels(completeness) });

async function getMyProfileImpl(db: Db, actor: Actor) {
  const employeeId = selfEmployeeId(actor);
  const row = await db.employeePrivateProfile.findFirst({ where: { employeeId, companyId: actor.companyId } });
  // 連絡先・認証用の兼用メールに登録済みなら、プロフィールのメールは変更できない(変更は確認リンクの手順だけ)
  const emailManaged = (await recoveryEmailStatusDb(db, new Date())).profileLinked;
  if (!row) return { exists: false, version: 0, profile: null, updatedAt: null, emailManaged, ...summary(0) };
  return { exists: true, version: row.version, profile: toView(decrypt(row)), updatedAt: row.updatedAt.toISOString(), emailManaged, ...summary(row.completeness) };
}

/**
 * ホーム用の入力状況。値(住所・連絡先・口座など)は復号せず、保存時に計算済みの完了状況(completeness)だけを返す。
 * 従業員との紐付けが無い(店長兼用で社員リンクなし等)ときは applicable=false にし、「未登録」とは表示させない。
 */
async function getMyProfileStatusImpl(db: Db, actor: Actor) {
  requireRole(actor, "employee", "manager", "payroll");
  if (!actor.employeeId) return { applicable: false as const };
  const row = await db.employeePrivateProfile.findFirst({
    where: { employeeId: actor.employeeId, companyId: actor.companyId },
    select: { completeness: true, version: true },
  });
  const completeness = row?.completeness ?? 0;
  return {
    applicable: true as const,
    exists: row !== null,
    version: row?.version ?? 0,
    items: COMPLETENESS_BITS.map((b) => ({ key: b.key, label: b.label, done: (completeness & b.bit) !== 0 })),
    bankAccountConfigured: (completeness & 16) !== 0,
    ...summary(completeness),
  };
}

/**
 * 保存(upsert)。expectedVersion が現在の版と違えば 409(後勝ちで黙って上書きしない)。
 * 口座番号は、空で送られたら既存の値を保つ(画面は既存の口座番号を持たないため)。
 * レスポンスは入力を反射せず、保存後の版・完了状況・口座末尾4桁だけ。
 */
async function saveMyProfileImpl(db: Db, actor: Actor, input: SaveProfileInput) {
  const employeeId = selfEmployeeId(actor);
  const { expectedVersion, ...fields } = input;
  const existing = await db.employeePrivateProfile.findFirst({ where: { employeeId, companyId: actor.companyId } });
  if ((existing?.version ?? 0) !== expectedVersion) throw new HttpError(409, CONFLICT);

  const prev = existing ? decrypt(existing) : null;
  // 電話番号は画面から外した。送られてこなければ、保存済みの値(旧データ)を残す
  const payload: ProfilePayload = { ...fields, phone: fields.phone ?? prev?.phone ?? "" };
  if (prev && payload.accountNumber === "") payload.accountNumber = prev.accountNumber;
  // 兼用に登録済みのメールは、プロフィールの保存では変えない(認証用の宛先と食い違わせない)。入力は無視して、保存済みの値を保つ
  if ((await recoveryEmailStatusDb(db, new Date())).profileLinked) payload.email = prev?.email ?? "";
  if (payload.currentSameAsResident) {
    // 住民票と同じなら、現住所の入力は残さない
    Object.assign(payload, { currentPostalCode: "", currentPrefecture: "", currentCity: "", currentStreet: "", currentBuilding: "" });
  }
  const completeness = completenessOf(payload);
  let enc: { encryptedPayload: string; keyVersion: number };
  try {
    enc = encryptPii(payload, { companyId: actor.companyId, employeeId });
  } catch (e) {
    return mapCrypto(e);
  }

  let version: number;
  if (existing) {
    const r = await db.employeePrivateProfile.updateMany({
      where: { id: existing.id, companyId: actor.companyId, employeeId, version: existing.version },
      data: { encryptedPayload: enc.encryptedPayload, keyVersion: enc.keyVersion, completeness, version: existing.version + 1 },
    });
    if (r.count !== 1) throw new HttpError(409, CONFLICT);
    version = existing.version + 1;
  } else {
    try {
      await atomic(db, (t) =>
        t.employeePrivateProfile.create({ data: { companyId: actor.companyId, employeeId, encryptedPayload: enc.encryptedPayload, keyVersion: enc.keyVersion, completeness } })
      );
    } catch (e) {
      // 二重送信・同時の初回保存。一意制約(1従業員1件)が止めた
      if (isUniqueViolation(e)) throw new HttpError(409, CONFLICT);
      throw e;
    }
    version = 1;
  }
  // 操作名・操作者・対象だけ。値・差分は入れない
  await auditLog(db, actor, "employee_private_profile_update", "Employee", employeeId);
  return { saved: true, version, ...summary(completeness), bankAccountConfigured: payload.accountNumber.length > 0, bankAccountLast4: last4(payload.accountNumber) };
}

/** 給与担当: 自法人の在籍従業員の入力完了状況(暗号文は復号しない) */
async function listProfilesImpl(db: Db, actor: Actor) {
  requirePayrollAccess(actor);
  const employees = await tenantDb(db, actor).employees.activeWithPrivateProfileStatus();
  const rows = employees.map((e) => {
    const completeness = e.privateProfile?.completeness ?? 0;
    return {
      employeeId: e.id,
      employeeNumber: e.employeeNumber ?? "",
      name: e.name,
      registered: e.privateProfile !== null,
      updatedAt: e.privateProfile?.updatedAt.toISOString() ?? null,
      ...summary(completeness),
    };
  });
  return { maxExport: MAX_EXPORT, total: rows.length, completeCount: rows.filter((r) => r.complete).length, employees: rows };
}

/**
 * 給与担当: 選んだ従業員の基礎情報CSV。既定は口座情報を含めない。includeBank は完全な口座番号を含める専用操作(監査ログは別の操作名)。
 * 他法人のID・存在しないID・未登録の従業員は区別なく対象外にする。
 */
async function exportProfilesImpl(db: Db, actor: Actor, input: { employeeIds: string[]; includeBank: boolean }) {
  requirePayrollAccess(actor);
  const ids = [...new Set(input.employeeIds)];
  if (ids.length === 0 || ids.length > MAX_EXPORT) throw new HttpError(400, `出力する従業員は1〜${MAX_EXPORT}人で選んでください`);
  const rows = await db.employeePrivateProfile.findMany({
    relationLoadStrategy: "join",
    where: { companyId: actor.companyId, employeeId: { in: ids }, employee: { companyId: actor.companyId, status: "active" } },
    select: { companyId: true, employeeId: true, encryptedPayload: true, keyVersion: true, employee: { select: { employeeNumber: true, name: true } } },
  });
  if (rows.length === 0) throw new HttpError(404, "出力できる登録済みの情報がありません");
  const data = rows
    .map((r) => ({ employeeNumber: r.employee.employeeNumber ?? "", sortName: r.employee.name, profile: decrypt(r) }))
    .sort((a, b) => a.employeeNumber.localeCompare(b.employeeNumber, "ja") || a.sortName.localeCompare(b.sortName, "ja"));
  const body = buildCsv(data, { includeBank: input.includeBank });
  await auditLog(db, actor, input.includeBank ? "payroll_private_profile_export_bank" : "payroll_private_profile_export", "Company", actor.companyId, `count=${rows.length}`);
  return {
    body,
    contentType: "text/csv; charset=utf-8",
    fileName: input.includeBank ? "talmo_private_profiles_with_bank.csv" : "talmo_year_end_basic_info.csv",
  };
}

export const getMyProfile = scoped(getMyProfileImpl);
export const getMyProfileStatus = scoped(getMyProfileStatusImpl);
export const saveMyProfile = scoped(saveMyProfileImpl);
export const listProfiles = scoped(listProfilesImpl);
export const exportProfiles = scoped(exportProfilesImpl);
