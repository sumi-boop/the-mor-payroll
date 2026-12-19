import "server-only";
/**
 * 従業員の「この端末でログインを保持」。
 *  - 資格: 暗号学的乱数(256bit)の不透明トークンを、専用のHttpOnly Cookieに置く。DBにはSHA-256のhashだけ。業務セッション(mor_session)とは別物。
 *  - 有効期間: 最後に使ってから30日、最初の発行から90日(DBの関数が判定。再発行で延びるのはこの規則の範囲だけ)。
 *  - 発行: 2FA(第二要素)が通った直後の、2FA有効な従業員本人だけ。店長・給与担当・旧管理者には発行しない(DBでも拒否)。
 *  - 復旧: 業務セッションが無いときだけ、このCookieから新しい業務セッションを作る。8時間・2FA・step-upの規則は変えない(step-upは付けない)。
 *  生体認証の代用ではない(端末の画面ロック・生体認証とは無関係)。トークンはログ・URL・応答本文に出さない。
 */
import { cookies } from "next/headers";
import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";
import { withTenant } from "@/lib/talmo/tenantContext";
import { hashIfWellFormed, newToken } from "./secretToken";
import { tdIssue, tdRevoke } from "./trustedDeviceDb";

/** 本番は __Host- 付き(Secure・Path=/・Domain無しのCookieだけが受け付けられる)。開発(http)では接頭辞なし */
export function trustedDeviceCookieName(): string {
  return process.env.NODE_ENV === "production" ? "__Host-mor_device" : "mor_device";
}

export const TRUSTED_DEVICE_IDLE_MS = 30 * 24 * 60 * 60 * 1000;

function baseOptions() {
  return { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax" as const, path: "/" };
}

export async function setTrustedDeviceCookie(token: string, expiresAt: Date) {
  const store = await cookies();
  store.set(trustedDeviceCookieName(), token, { ...baseOptions(), expires: expiresAt });
}

export async function clearTrustedDeviceCookie() {
  const store = await cookies();
  store.set(trustedDeviceCookieName(), "", { ...baseOptions(), maxAge: 0, expires: new Date(0) });
}

export async function readTrustedDeviceToken(): Promise<string | null> {
  const store = await cookies();
  const v = store.get(trustedDeviceCookieName())?.value;
  return hashIfWellFormed(v) ? (v as string) : null;
}

export async function hasTrustedDeviceCookie(): Promise<boolean> {
  return (await readTrustedDeviceToken()) !== null;
}

/**
 * 2FAを通過した従業員本人の端末を保持する(呼び出し側で「第二要素が通った直後」だけに限る)。
 * 発行できない(従業員でない・2FA未設定など)ときは何も設定せず false。
 */
export async function issueTrustedDevice(u: { userId: string; companyId: string; role: string }, now = new Date()): Promise<boolean> {
  if (u.role !== "employee") return false;
  const { token, hash } = newToken();
  const code = await withTenant(prisma, { companyId: u.companyId, userId: u.userId }, (tx) => tdIssue(tx, u.userId, randomUUID(), hash, now));
  if (code !== "ok") return false;
  await setTrustedDeviceCookie(token, new Date(now.getTime() + TRUSTED_DEVICE_IDLE_MS));
  return true;
}

/**
 * ログアウト: この端末のトークンだけをDBで失効させ、確定してからCookieを消す(Cookieが無い・不正ならCookieを消すだけ)。
 * DBの失効に失敗したときは例外を投げ、Cookieは残す(呼び出し側が「ログアウトできていない」と伝え、再試行できる)。
 */
export async function revokeCurrentTrustedDevice(now = new Date()): Promise<void> {
  const token = await readTrustedDeviceToken();
  const hash = hashIfWellFormed(token);
  if (hash) await tdRevoke(prisma, hash, now);
  await clearTrustedDeviceCookie();
}
