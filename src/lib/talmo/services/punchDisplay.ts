/**
 * 店舗の共用端末のQR表示(開始・停止・一覧・QRの発行)。
 *
 * - 開始・停止: 店長=担当店舗 / 給与担当=自法人の店舗。開始は追加認証(step-up)つきのAPIだけから呼ぶ(src/lib/talmo/api.ts)。
 * - 共用端末に渡すのは「表示専用の資格」(乱数トークン)だけ。個人情報・管理機能に入れるログイン情報は渡さず、端末には残さない
 *   (URLのフラグメントで受け取り、画面のメモリにだけ保持する。再読込・閉じると失われ、開始者が再度ペアリングする)。
 *   DBに保存するのはそのSHA-256 hashだけ。
 * - 表示セッションは最長12時間。停止・期限切れ・発行者が権限を失った場合は、QRの更新と打刻確定の両方が拒否される(DBの app_punch.session_state)。
 */
import { type Actor, type Db, HttpError, assertStoreManager, auditLog, scoped } from "../authz";
import { hashIfWellFormed, newToken } from "@/lib/auth/secretToken";
import { DISPLAY_SESSION_MAX_HOURS, QR_REFRESH_SEC, punchDisplayUrl, punchQrUrl, qrSecretFrom, signQrToken } from "../punchQr";
import { type RawDb, authenticateDisplay } from "../punchDb";

/** 1店舗で同時に有効にできる表示セッションの上限(端末の台数の目安。取り違い・乱発の抑止) */
export const MAX_ACTIVE_DISPLAYS_PER_STORE = 5;

export function invalidSessionMessage(reason: string | null): string {
  return reason === "issuer_unauthorized"
    ? "この店舗のQR表示は権限の確認ができないため使えません。店長または給与担当に表示を開始し直してもらってください"
    : "この店舗のQR表示は停止または期限切れです。店長または給与担当に表示を開始し直してもらってください";
}

/** 店舗の表示を管理できる人か: 店長=担当店舗 / 給与担当=自法人の店舗(存在有無を悟らせないよう403で統一) */
async function assertCanManageDisplay(db: Db, actor: Actor, storeId: string) {
  if (actor.role === "manager") return assertStoreManager(actor, storeId);
  if (actor.role === "payroll") {
    const store = await db.store.findFirst({ where: { id: storeId, companyId: actor.companyId }, select: { id: true } });
    if (store) return;
  }
  throw new HttpError(403, "この店舗の操作を行う権限がありません");
}

async function startDisplayImpl(db: Db, actor: Actor, input: { storeId: string; hours?: number }, now: Date = new Date()) {
  await assertCanManageDisplay(db, actor, input.storeId);
  const hours = input.hours ?? DISPLAY_SESSION_MAX_HOURS;
  if (!Number.isFinite(hours) || hours <= 0 || hours > DISPLAY_SESSION_MAX_HOURS) {
    throw new HttpError(400, `表示時間は${DISPLAY_SESSION_MAX_HOURS}時間以内にしてください`);
  }
  const active = await db.punchDisplaySession.count({
    where: { storeId: input.storeId, revokedAt: null, expiresAt: { gt: now } },
  });
  if (active >= MAX_ACTIVE_DISPLAYS_PER_STORE) {
    throw new HttpError(409, "この店舗で同時に表示できる端末数の上限です。使っていない表示を停止してください");
  }
  const { token, hash } = newToken();
  const expiresAt = new Date(now.getTime() + Math.floor(hours * 3600 * 1000));
  const created = await db.punchDisplaySession.create({
    data: { companyId: actor.companyId, storeId: input.storeId, issuedById: actor.userId, tokenHash: hash, createdAt: now, expiresAt },
  });
  // 監査には端末IDと店舗だけを残す(トークンは残さない)
  await auditLog(db, actor, "punch_display_start", "PunchDisplaySession", created.id, `store=${input.storeId}`);
  let pairingUrl: string;
  try {
    pairingUrl = punchDisplayUrl(token);
  } catch {
    throw new HttpError(503, "QR表示の設定(公開URL)が完了していません");
  }
  // トークンの原本を返すのはこの1回だけ(以後は再表示できない)
  return { id: created.id, storeId: input.storeId, expiresAt: expiresAt.toISOString(), pairingUrl };
}

async function stopDisplayImpl(db: Db, actor: Actor, input: { id: string }, now: Date = new Date()) {
  const s = await db.punchDisplaySession.findFirst({ where: { id: input.id } });
  if (!s) throw new HttpError(403, "この店舗の操作を行う権限がありません");
  await assertCanManageDisplay(db, actor, s.storeId);
  // 停止済みなら何もしない(再実行しても結果は同じ)
  const won = await db.punchDisplaySession.updateMany({
    where: { id: s.id, revokedAt: null },
    data: { revokedAt: now, revokedById: actor.userId },
  });
  if (won.count === 1) await auditLog(db, actor, "punch_display_stop", "PunchDisplaySession", s.id, `store=${s.storeId}`);
  return { id: s.id, stopped: true };
}

async function listDisplaysImpl(db: Db, actor: Actor, input: { storeId: string }, now: Date = new Date()) {
  await assertCanManageDisplay(db, actor, input.storeId);
  const rows = await db.punchDisplaySession.findMany({
    where: { storeId: input.storeId, revokedAt: null, expiresAt: { gt: now } },
    orderBy: { createdAt: "desc" },
  });
  // tokenHash は返さない
  return rows.map((r) => ({ id: r.id, storeId: r.storeId, createdAt: r.createdAt.toISOString(), expiresAt: r.expiresAt.toISOString() }));
}

export const startDisplay = scoped(startDisplayImpl);
export const stopDisplay = scoped(stopDisplayImpl);
export const listDisplays = scoped(listDisplaysImpl);

export type DeviceQr =
  | { ok: true; url: string; expiresAt: string; refreshSec: number; sessionExpiresAt: string; storeName: string; sessionId: string }
  | { ok: false; status: 401 | 410; message: string };

/**
 * 表示端末のトークンから、現在のQRを発行する(公開API。Cookieなし。トークンの所持が唯一の資格で、QRの発行以外には使えない)。
 * 形式が不正・未登録は401、停止・期限切れ・発行者の権限喪失は410。個人情報は返さない。
 */
export async function issueDeviceQr(db: RawDb, deviceToken: unknown, now: Date = new Date(), env: NodeJS.ProcessEnv = process.env): Promise<DeviceQr> {
  const hash = hashIfWellFormed(deviceToken);
  if (!hash) return { ok: false, status: 401, message: "表示の資格が正しくありません" };
  const s = await authenticateDisplay(db, hash, now);
  if (!s) return { ok: false, status: 401, message: "表示の資格が正しくありません" };
  if (!s.valid) return { ok: false, status: 410, message: invalidSessionMessage(s.reason) };
  // QRの有効期限は、表示セッションの終了を超えない
  const { token, expiresAt } = signQrToken({ companyId: s.company_id, storeId: s.store_id, sessionId: s.session_id }, now, qrSecretFrom(env));
  const sessionEnd = new Date(s.expires_at_ms);
  return {
    ok: true,
    url: punchQrUrl(token, env),
    expiresAt: new Date(Math.min(expiresAt.getTime(), sessionEnd.getTime())).toISOString(),
    refreshSec: QR_REFRESH_SEC,
    sessionExpiresAt: sessionEnd.toISOString(),
    storeName: s.store_name,
    sessionId: s.session_id,
  };
}
