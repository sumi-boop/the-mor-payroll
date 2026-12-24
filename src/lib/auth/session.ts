import "server-only";
import { SignJWT, jwtVerify } from "jose";
import { cookies } from "next/headers";
import { randomBytes } from "node:crypto";

const SESSION_COOKIE = "mor_session";
export const SESSION_DURATION_MS = 8 * 60 * 60 * 1000; // 8時間(2FA完了済み)
/** 2FA未完了のセッションの有効期間。設定・検証以外には使えず、短く切る */
export const PENDING_SESSION_DURATION_MS = 30 * 60 * 1000;
/** step-up(追加の本人確認)の有効時間。給与確定・口座CSV・2FA変更などの高感度操作はこの間に確認済みであること */
export const STEP_UP_WINDOW_SEC = 10 * 60;

function getSecretKey() {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 16) {
    throw new Error(
      "SESSION_SECRET が設定されていません。.env に十分な長さのランダムな文字列を設定してください。"
    );
  }
  return new TextEncoder().encode(secret);
}

export type SessionPayload = {
  userId: string;
  loginId: string;
  name: string;
  role: string;
  credentialVersion: string;
  /** DBの users.sessionVersion と一致しなければ失効(パスワード変更・無効化・役割変更・break-glass) */
  sessionVersion: number;
  /** DBの users.twoFactorVersion と一致しなければ失効(2FAの有効化・再設定・無効化・break-glass) */
  twoFactorVersion: number;
  /** この版の2FAを完了したか(2FA不要の利用者は最初から true)。false の間は設定・検証以外の業務へ進めない */
  tf: boolean;
  /** 最後に第二要素(TOTP/回復コード)を確認した時刻(UNIX秒)。ログイン時の2FA完了・step-upで更新。未確認は null */
  stepUpAt: number | null;
  /** この認証(パスワード、2FAが必要なら第二要素の完了)を行った時刻(UNIX秒)。有効期間の起点。step-upや設定変更の再発行では動かさない(セッションが延びない) */
  authAt: number;
  /**
   * 「この端末でログインを保持」から復旧したセッションだけが持つ、端末の識別子(任意。無い既存のセッションはそのまま有効)。
   * 毎リクエスト、DB(関数専用)で「その端末が失効・期限切れでなく、本人・法人が一致する」ことを確認する。再発行(step-up等)でも引き継ぐ。
   * 値は端末トークンではない(トークンはCookie専用)。
   */
  trustedDeviceId?: string;
  /**
   * 「従業員としてログイン」(パスワードのみ)で発行した、個人の範囲だけのセッションの印。無い=通常のセッション。
   * 役割(role)は実際の役割(店長)のまま保持し、権限はDBの現在値で決める。この印のあるセッションは、
   * 明示的に許可された入口(個人のシフト・希望・打刻)以外では常に未ログインとして扱う(src/lib/auth/dal.ts)。
   */
  scope?: "personal";
  /**
   * ログイン・端末復旧のたびに作る、署名済みのランダムなセッション識別子(任意。無い既存のセッションはそのまま有効だが、パスキーの操作には再ログインが必要)。
   * 同じ秒に始まった別のセッションを区別するためのもの(パスキーのチャレンジの結び付き)。再発行では引き継ぐ。有効期間の判定には使わない(それは authAt)。
   * 個人の範囲のセッションに付いていても、パスキーの操作や特権の判断には使われない(個人の範囲は通常の入口で常に未ログイン扱い)
   */
  sid?: string;
};

/** 新しいセッション識別子(128ビットのランダム値, base64url) */
export const newSessionId = (): string => randomBytes(16).toString("base64url");

/** この復旧セッションで、本人情報・振込口座・給与明細に step-up を必須にするか */
export function isRestoredSession(session: { trustedDeviceId?: string }): boolean {
  return typeof session.trustedDeviceId === "string" && session.trustedDeviceId.length > 0;
}

/** step-up が有効時間内か(未来の時刻は無効) */
export function isStepUpFresh(session: { stepUpAt?: number | null }, nowMs = Date.now(), windowSec = STEP_UP_WINDOW_SEC): boolean {
  const at = session.stepUpAt;
  if (typeof at !== "number" || !Number.isFinite(at)) return false;
  const now = Math.floor(nowMs / 1000);
  return at <= now + 5 && now - at <= windowSec;
}

export async function credentialFingerprint(passwordHash: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(passwordHash));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function encryptSession(payload: SessionPayload, expiresAt: Date) {
  return new SignJWT({ ...payload })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
    .sign(getSecretKey());
}

export async function decryptSession(
  token: string | undefined
): Promise<SessionPayload | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, getSecretKey(), {
      algorithms: ["HS256"],
    });
    if (
      typeof payload.userId === "string" &&
      typeof payload.loginId === "string" &&
      typeof payload.name === "string" &&
      typeof payload.role === "string" &&
      typeof payload.credentialVersion === "string" &&
      Number.isInteger(payload.sessionVersion) &&
      Number.isInteger(payload.twoFactorVersion) &&
      typeof payload.tf === "boolean" &&
      (payload.stepUpAt === null || typeof payload.stepUpAt === "number") &&
      typeof payload.authAt === "number" &&
      Number.isFinite(payload.authAt) &&
      // 任意項目: 無ければ従来どおり。あるなら文字列(8〜64文字)でなければ無効
      (payload.trustedDeviceId === undefined || (typeof payload.trustedDeviceId === "string" && payload.trustedDeviceId.length >= 8 && payload.trustedDeviceId.length <= 64)) &&
      // 個人の範囲の印: 値は "personal" だけ。第二要素の確認(step-up)・端末保持とは両立しない(不正な組み合わせは無効)
      (payload.scope === undefined ||
        (payload.scope === "personal" && payload.tf === false && payload.stepUpAt === null && payload.trustedDeviceId === undefined)) &&
      (payload.sid === undefined || (typeof payload.sid === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(payload.sid)))
    ) {
      return {
        userId: payload.userId,
        loginId: payload.loginId,
        name: payload.name,
        role: payload.role,
        credentialVersion: payload.credentialVersion,
        sessionVersion: payload.sessionVersion as number,
        twoFactorVersion: payload.twoFactorVersion as number,
        tf: payload.tf,
        stepUpAt: payload.stepUpAt as number | null,
        authAt: payload.authAt,
        ...(typeof payload.trustedDeviceId === "string" ? { trustedDeviceId: payload.trustedDeviceId } : {}),
        ...(payload.scope === "personal" ? { scope: "personal" as const } : {}),
        ...(typeof payload.sid === "string" ? { sid: payload.sid } : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export async function createSession(payload: SessionPayload) {
  // 期限は認証した時刻(authAt)から数える。再発行(step-up・2FAの変更)で延びない。すでに過ぎていれば発行しない
  // 個人の範囲は tf=false だが、完了済みの通常セッションと同じ有効期間(2FA待ちの短い期間ではない)
  const expiresAt = new Date(payload.authAt * 1000 + (payload.tf || payload.scope === "personal" ? SESSION_DURATION_MS : PENDING_SESSION_DURATION_MS));
  if (expiresAt.getTime() <= Date.now()) throw new Error("session expired");
  const token = await encryptSession(payload, expiresAt);
  const store = await cookies();
  store.set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    expires: expiresAt,
    path: "/",
  });
}

export async function getSessionFromCookies(): Promise<SessionPayload | null> {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  return decryptSession(token);
}

export async function deleteSession() {
  const store = await cookies();
  store.delete(SESSION_COOKIE);
}

export const SESSION_COOKIE_NAME = SESSION_COOKIE;
