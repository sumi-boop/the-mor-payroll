/**
 * 個人ページの「連絡先・認証用メールアドレス」の登録(プロフィールの連絡先とパスワード再設定の宛先を1つのアドレスにそろえる)。
 *
 * - 申請: ログイン中の本人だけ。アドレスは1回入力し、現在のパスワードを確認して、新しいアドレスにだけ確認リンクを送る(既存の outbox・メール送信を使う)。
 *   確認までは、いまの認証用アドレス(user_contacts)も、プロフィールのメール(自己申告)も変えない。
 * - 確認: 申請した本人がログインした状態でのPOSTだけが確定する(リンクを開くだけ=GET/プレビューでは何も変わらない)。
 *   DB関数が、認証用の宛先の置き換え・旧アドレス宛ての再設定リンクの失効・メールの取消を原子的に行い、同じトランザクションの中で
 *   このサービスがプロフィール(暗号化された個人情報)のメールを同じアドレスにそろえる。どちらかが失敗すれば全体が巻き戻る。
 * - アドレス・トークン・リンクは応答・ログ・監査ログに出さない(監査は申請IDだけ)。
 * - 従業員との紐付けが無い利用者(連絡先の暗号化の結び付け先が無い)は、登録できない旨を返す。
 */
import { randomUUID } from "node:crypto";
import { type Actor, type Db, HttpError, findTenantUserById, requireRole, scoped } from "../authz";
import { checkRateLimit } from "../rateLimit";
import { PiiCryptoError, decryptPii, encryptPii, isPiiEncryptionConfigured } from "../pii";
import { EMPTY_PROFILE, completenessOf, normalizeStored } from "../privateProfile";
import { mapCrypto } from "./privateProfile";
import { hashIfWellFormed, newToken } from "@/lib/auth/secretToken";
import { verifyPassword } from "@/lib/auth/password";
import {
  recoveryEmailCancelDb, recoveryEmailConfirmDb, recoveryEmailInspectDb, recoveryEmailRequestDb, recoveryEmailStatusDb,
} from "@/lib/auth/accountDb";
import { canEmailSecretLinks, publicBaseUrl } from "@/lib/notify/config";
import { resolveEmailProvider } from "@/lib/notify/email";
import { recoveryConfirmLinkPath } from "@/lib/notify/links";
import { recoveryEmailConfirmEmail } from "@/lib/notify/messages";
import { normalizeEmail, openContactEmail, sealContactEmail, sealSecretLink } from "@/lib/notify/secretMail";

export const CONFIRM_MINUTES = 30;
const UNAVAILABLE = "メールの送信設定が未完了のため、いまはメールアドレスを登録できません。管理者にお問い合わせください。";
const CONFLICT = "他の操作と重なったため、登録を完了できませんでした。もう一度リンクを開いてお試しください。";

/** 確認メールを実際に送れる構成か(秘密リンクの公開URL・暗号鍵に加え、メール送信の提供元が有効なこと。無効なら「受付済み」にしない) */
const mailReady = () => canEmailSecretLinks() && publicBaseUrl() !== null && resolveEmailProvider().provider !== null;

export type RecoveryEmailStatus =
  | { applicable: false; reason: "no_employee" }
  | {
      applicable: true;
      mailAvailable: boolean;
      registered: boolean; // 認証用のアドレスが登録されている
      verified: boolean; // 確認済み
      shared: boolean; // 連絡先(プロフィール)と兼用になっている
      pending: boolean; // 確認待ちの申請がある(いまのアドレスは確認が済むまで変わらない)
      pendingExpiresAt: string | null;
      mailStatus: "queued" | "sent" | "unsent" | null;
    };

async function getRecoveryEmailStatusImpl(db: Db, actor: Actor): Promise<RecoveryEmailStatus> {
  requireRole(actor, "employee", "manager", "payroll");
  if (!actor.employeeId) return { applicable: false, reason: "no_employee" };
  const s = await recoveryEmailStatusDb(db, new Date());
  const m = s.mailStatus;
  return {
    applicable: true,
    mailAvailable: mailReady(),
    registered: s.registered,
    verified: s.verified,
    shared: s.profileLinked,
    pending: s.pending,
    pendingExpiresAt: s.pendingExpiresAt,
    mailStatus: !s.pending ? null : m === "sent" ? "sent" : m === "queued" || m === "sending" ? "queued" : "unsent",
  };
}

export type RequestOutcome = "queued" | "mail_unavailable" | "no_employee" | "rate_limited";

async function requestRecoveryEmailImpl(db: Db, actor: Actor, input: { email: string; currentPassword: string }): Promise<{ outcome: RequestOutcome; message: string; expiresInMinutes?: number }> {
  requireRole(actor, "employee", "manager", "payroll");
  if (!actor.employeeId) {
    return { outcome: "no_employee", message: "従業員情報と紐付いていないアカウントのため、メールアドレスを登録できません。管理者にお問い合わせください。" };
  }
  const email = normalizeEmail(input.email);
  if (!email) throw new HttpError(400, "メールアドレスの形式が正しくありません");
  const base = publicBaseUrl();
  if (!mailReady() || !base || !isPiiEncryptionConfigured()) return { outcome: "mail_unavailable", message: UNAVAILABLE };

  // 現在のパスワードの確認(総当たりを抑えるため、成否にかかわらず回数を数える)
  checkRateLimit(actor.userId, "recovery-email:password", 8, 10 * 60_000);
  const user = await findTenantUserById(db, actor.userId);
  if (!user?.isActive || !(await verifyPassword(input.currentPassword, user.passwordHash))) throw new HttpError(400, "現在のパスワードが正しくありません");

  const { token, hash } = newToken();
  const id = randomUUID();
  const tpl = recoveryEmailConfirmEmail();
  let sealedEmail: { encrypted: string; keyVersion: number };
  let sealedLink: { encrypted: string; keyVersion: number };
  try {
    sealedEmail = sealContactEmail(email, actor.companyId, actor.employeeId);
    sealedLink = sealSecretLink(`${base}${recoveryConfirmLinkPath(token)}`, "recovery_email_confirm", id);
  } catch (e) {
    if (e instanceof PiiCryptoError) return { outcome: "mail_unavailable", message: UNAVAILABLE };
    throw e;
  }
  const code = await recoveryEmailRequestDb(db, {
    id, tokenHash: hash, now: new Date(), encryptedEmail: sealedEmail.encrypted, keyVersion: sealedEmail.keyVersion,
    subject: tpl.subject, body: tpl.body, cipher: sealedLink.encrypted, cipherKeyVersion: sealedLink.keyVersion,
    // パスワードを確認した利用者の行の版。確認の最中に認証情報が変わっていたら、DBがロック下で拒否する
    expectedSessionVersion: user.sessionVersion, expectedTwoFactorVersion: user.twoFactorVersion, expectedEmployeeId: actor.employeeId,
  });
  switch (code) {
    case "ok_mail":
      return {
        outcome: "queued",
        expiresInMinutes: CONFIRM_MINUTES,
        message: `入力したアドレスへ確認メールを送る準備ができました(送信の受付です。届くまで数分かかることがあります)。メールのリンクを、このアカウントでログインした状態で開き、「登録する」を押すまで、現在の設定は変わりません。リンクは${CONFIRM_MINUTES}分間・1回だけ使えます。`,
      };
    case "no_employee":
      return { outcome: "no_employee", message: "従業員情報と紐付いていないアカウントのため、メールアドレスを登録できません。管理者にお問い合わせください。" };
    case "rate_limited":
      return { outcome: "rate_limited", message: "登録の依頼が多すぎます。1時間ほど待ってからお試しください。" };
    case "credentials_changed":
      throw new HttpError(409, "確認の途中でアカウントの情報が変更されました。もう一度やり直してください。");
    case "inactive":
      throw new HttpError(403, "このアカウントは利用できません");
    default:
      throw new HttpError(403, "この操作を行う権限がありません");
  }
}

async function cancelRecoveryEmailImpl(db: Db, actor: Actor) {
  requireRole(actor, "employee", "manager", "payroll");
  const r = await recoveryEmailCancelDb(db, new Date());
  if (r === "not_open") throw new HttpError(409, "取り消せる確認待ちの申請がありません");
  return { ok: true };
}

export type LinkStatus = "valid" | "invalid" | "wrong_account" | "used" | "revoked" | "expired";

/** リンクの状態の表示だけ(何も変更しない)。トークンの形式が不正ならDBへ問い合わせない */
async function inspectRecoveryEmailLinkImpl(db: Db, actor: Actor, input: { token: unknown }): Promise<{ status: LinkStatus }> {
  requireRole(actor, "employee", "manager", "payroll");
  const hash = hashIfWellFormed(input.token);
  if (!hash) return { status: "invalid" };
  return { status: await recoveryEmailInspectDb(db, hash, new Date()) };
}

/**
 * 確定。DB関数で認証用の宛先を置き換えたうえで、同じトランザクションでプロフィールのメールを同じアドレスにそろえる。
 * プロフィール以外の項目(口座・住所など)はそのまま保つ。プロフィールがまだ無ければ、メールだけの行を作る。
 */
async function confirmRecoveryEmailImpl(db: Db, actor: Actor, input: { token: unknown }): Promise<{ status: Exclude<LinkStatus, "valid"> | "ok" }> {
  requireRole(actor, "employee", "manager", "payroll");
  checkRateLimit(actor.userId, "recovery-email:confirm", 10);
  const hash = hashIfWellFormed(input.token);
  if (!hash) return { status: "invalid" };
  const row = await recoveryEmailConfirmDb(db, hash, new Date());
  if (row.status !== "ok") return { status: row.status };
  if (!row.employeeId || !row.encryptedEmail || row.keyVersion === null || row.employeeId !== actor.employeeId) throw new HttpError(500, "処理に失敗しました。時間をおいて再度お試しください");

  try {
    const email = openContactEmail(row.encryptedEmail, row.keyVersion, actor.companyId, row.employeeId);
    const existing = await db.employeePrivateProfile.findFirst({ where: { employeeId: row.employeeId, companyId: actor.companyId } });
    const prev = existing ? normalizeStored(decryptPii(existing.encryptedPayload, existing.keyVersion, { companyId: actor.companyId, employeeId: row.employeeId })) : { ...EMPTY_PROFILE };
    const payload = { ...prev, email };
    const enc = encryptPii(payload, { companyId: actor.companyId, employeeId: row.employeeId });
    const completeness = completenessOf(payload);
    if (existing) {
      const r = await db.employeePrivateProfile.updateMany({
        where: { id: existing.id, companyId: actor.companyId, employeeId: row.employeeId, version: existing.version },
        data: { encryptedPayload: enc.encryptedPayload, keyVersion: enc.keyVersion, completeness, version: existing.version + 1 },
      });
      if (r.count !== 1) throw new HttpError(409, CONFLICT); // 同時のプロフィール保存。全体を巻き戻す(リンクは使えるまま)
    } else {
      await db.employeePrivateProfile.create({
        data: { companyId: actor.companyId, employeeId: row.employeeId, encryptedPayload: enc.encryptedPayload, keyVersion: enc.keyVersion, completeness },
      });
    }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    if ((e as { code?: string })?.code === "P2002") throw new HttpError(409, CONFLICT); // 同時の初回保存
    return mapCrypto(e);
  }
  return { status: "ok" };
}

export const getRecoveryEmailStatus = scoped(getRecoveryEmailStatusImpl);
export const requestRecoveryEmail = scoped(requestRecoveryEmailImpl);
export const cancelRecoveryEmail = scoped(cancelRecoveryEmailImpl);
export const inspectRecoveryEmailLink = scoped(inspectRecoveryEmailLinkImpl);
export const confirmRecoveryEmail = scoped(confirmRecoveryEmailImpl);
