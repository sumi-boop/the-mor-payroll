/**
 * 動的QR打刻のQRトークン(署名・検証・リンク)。DB・Next非依存の純粋関数(試験しやすいよう server-only も付けない)。
 *
 * - トークン = base64url(JSON payload) + "." + base64url(HMAC-SHA256)。署名鍵は専用の TALMO_PUNCH_QR_SECRET
 *   (セッション鍵・PII鍵・TOTP鍵とは別。署名の入力には用途の接頭辞を付け、他用途の署名と取り違えない)。
 * - payload = 版・法人・店舗・表示セッション・発行時刻(iat)・有効期限(exp)。個人情報は含めない。
 * - 有効期限は最長45秒(QRは30秒ごとに更新する)。検証は署名 → 版 → 期限の順で、署名が合わないものは中身を信用しない。
 * - トークンはURLのフラグメントでだけ運ぶ(サーバーのログ・Refererに出ない)。APIへは本文(POST)で渡す。ログ・監査・DBには残さない。
 */
import { createHmac, timingSafeEqual } from "node:crypto";

/** QRの更新間隔(秒)。表示端末はこの間隔で新しいQRを取りに行く */
export const QR_REFRESH_SEC = 30;
/** QRの有効期限(秒。最長)。更新間隔+端末の遅れの余裕 */
export const QR_TTL_SEC = 45;
/** 発行時刻が未来側にずれていても許す幅(秒。サーバー間の時計ずれ) */
const FUTURE_SKEW_SEC = 5;
/** 表示セッションの最長(時間) */
export const DISPLAY_SESSION_MAX_HOURS = 12;

/** QRのパス。トークンはフラグメント(#t=)に置く */
export const PUNCH_QR_PATH = "/talmo/punch";
/** 表示端末のパス。表示専用の資格はフラグメント(#t=)に置く */
export const PUNCH_DISPLAY_PATH = "/punch-display";

const DOMAIN = "talmo-punch-qr-v1\n";
/** URLのフラグメントに載る形式(payload.signature。どちらもbase64url)。長さの上限で異常な入力を早く弾く */
export const QR_TOKEN_RE = /^[A-Za-z0-9_-]{20,400}\.[A-Za-z0-9_-]{43}$/;

export type QrPayload = {
  v: 1;
  /** 法人ID */
  c: string;
  /** 店舗ID */
  s: string;
  /** 表示セッションID(店舗端末ID) */
  d: string;
  /** 発行時刻(UNIX秒) */
  iat: number;
  /** 有効期限(UNIX秒) */
  exp: number;
};

export type QrFailure = "malformed" | "bad_signature" | "unsupported" | "expired" | "not_yet_valid";
export type QrVerifyResult = { ok: true; payload: QrPayload } | { ok: false; reason: QrFailure };

/** 署名鍵。32文字以上の乱数を要求する(本番の事前検査と同じ基準。弱い値は起動前に検出する) */
export function qrSecretFrom(env: NodeJS.ProcessEnv = process.env): string {
  const s = env.TALMO_PUNCH_QR_SECRET;
  if (!s || s.length < 32) throw new Error("TALMO_PUNCH_QR_SECRET が未設定、または短すぎます");
  return s;
}

function sign(body: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(DOMAIN).update(body).digest();
}

export function signQrToken(input: { companyId: string; storeId: string; sessionId: string }, now: Date, secret: string, ttlSec: number = QR_TTL_SEC): { token: string; expiresAt: Date } {
  const ttl = Math.min(Math.max(1, Math.floor(ttlSec)), QR_TTL_SEC); // 最長45秒を超えて発行しない
  const iat = Math.floor(now.getTime() / 1000);
  const payload: QrPayload = { v: 1, c: input.companyId, s: input.storeId, d: input.sessionId, iat, exp: iat + ttl };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const token = `${body}.${sign(body, secret).toString("base64url")}`;
  return { token, expiresAt: new Date(payload.exp * 1000) };
}

/**
 * 署名・版・期限を検証する。署名が合わないトークンは、中身(法人・店舗)を読まない。
 * checkExpiry=false は「署名だけ」確認する用途(期限切れ後の通信再送が、記録済みの結果を返せるように)。
 */
export function verifyQrToken(token: unknown, now: Date, secret: string, opts: { checkExpiry?: boolean } = {}): QrVerifyResult {
  if (typeof token !== "string" || !QR_TOKEN_RE.test(token)) return { ok: false, reason: "malformed" };
  const [body, sig] = token.split(".");
  const given = Buffer.from(sig, "base64url");
  const expected = sign(body, secret);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: "bad_signature" };
  let p: unknown;
  try {
    p = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "malformed" };
  }
  const o = p as Partial<QrPayload> | null;
  if (!o || typeof o !== "object") return { ok: false, reason: "malformed" };
  if (o.v !== 1) return { ok: false, reason: "unsupported" };
  if (typeof o.c !== "string" || typeof o.s !== "string" || typeof o.d !== "string" || !Number.isInteger(o.iat) || !Number.isInteger(o.exp)) {
    return { ok: false, reason: "malformed" };
  }
  const payload = o as QrPayload;
  // 署名が正しくても、有効期間が最長を超えるものは受け付けない(鍵が正しい発行側の不具合・設定誤りへの備え)
  if (payload.exp <= payload.iat || payload.exp - payload.iat > QR_TTL_SEC) return { ok: false, reason: "malformed" };
  if (opts.checkExpiry !== false) {
    const nowSec = now.getTime() / 1000;
    if (nowSec >= payload.exp) return { ok: false, reason: "expired" };
    if (nowSec < payload.iat - FUTURE_SKEW_SEC) return { ok: false, reason: "not_yet_valid" };
  }
  return { ok: true, payload };
}

/**
 * QRに載せるリンク。自サービスのHTTPSアドレス(TALMO_PUBLIC_BASE_URL の origin)に固定する。
 * 本番では https のみ。開発(非本番)に限り、ループバック(localhost / 127.0.0.1)の http も許す。
 * 実機(iPhone)確認用に、私設IPv4(RFC1918)のhttpを許すのは次をすべて満たすときだけ:
 *   NODE_ENV=development かつ TALMO_ENV が production でない かつ TALMO_DEV_QR_LAN_ORIGIN と TALMO_PUBLIC_BASE_URL が完全一致。
 * いずれの場合も、URLオブジェクトで検証し、資格情報・パス・クエリ・フラグメントのない単一originだけを返す。
 */
function isRfc1918Ipv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const o = m.slice(1).map((s) => (s.length > 1 && s.startsWith("0") ? NaN : Number(s)));
  if (o.some((n) => !Number.isInteger(n) || n > 255)) return false;
  return o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168);
}

export function punchQrBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.TALMO_PUBLIC_BASE_URL?.trim();
  if (!raw) throw new Error("TALMO_PUBLIC_BASE_URL が未設定です(QRのリンク先を固定できません)");
  const bad = new Error("TALMO_PUBLIC_BASE_URL は https の origin(パス・末尾スラッシュなし)にしてください");
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw bad;
  }
  // 単一originのみ: 資格情報・パス・クエリ・フラグメントなし。正規化後のoriginが入力と一致すること(末尾スラッシュ等を除く)
  if (u.username || u.password || u.search || u.hash || u.pathname !== "/" || raw.endsWith("/") || /[?#@\s]/.test(raw) || u.origin !== raw) throw bad;
  if (u.protocol === "https:") return u.origin;
  if (u.protocol !== "http:") throw bad;
  const production = env.NODE_ENV === "production" || env.TALMO_ENV === "production";
  if (production) throw bad;
  if (u.hostname === "localhost" || u.hostname === "127.0.0.1") return u.origin;
  const lan = env.TALMO_DEV_QR_LAN_ORIGIN?.trim();
  if (env.NODE_ENV === "development" && lan && lan === raw && isRfc1918Ipv4(u.hostname)) return u.origin;
  throw bad;
}

export function punchQrUrl(token: string, env: NodeJS.ProcessEnv = process.env): string {
  return `${punchQrBaseUrl(env)}${PUNCH_QR_PATH}#t=${token}`;
}

export function punchDisplayUrl(deviceToken: string, env: NodeJS.ProcessEnv = process.env): string {
  return `${punchQrBaseUrl(env)}${PUNCH_DISPLAY_PATH}#t=${deviceToken}`;
}
