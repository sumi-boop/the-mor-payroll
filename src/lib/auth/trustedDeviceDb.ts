/**
 * 端末保持(信頼済み端末)のDB関数(schema app_auth)の呼び出し。表への直接アクセスは無い(talmo_app に表権限なし)。
 *  - issue: 本人の検証済みコンテキスト(withTenant)の中で呼ぶ。2FA完了後だけ。
 *  - authenticate / revoke: 未ログイン。資格は端末トークンのhashだけ(トークン自体はここへ渡らない)。
 */
import type { Prisma, PrismaClient } from "@prisma/client";

type Db = Prisma.TransactionClient | PrismaClient;

export async function tdIssue(tx: Db, userId: string, id: string, tokenHash: string, now: Date): Promise<"ok" | "not_allowed"> {
  const rows = await tx.$queryRaw<{ s: "ok" | "not_allowed" }[]>`
    SELECT app_auth.trusted_device_issue(${userId}, ${id}, ${tokenHash}, ${now}::timestamptz) AS s`;
  return rows[0].s;
}

export type TrustedDeviceAuth =
  | { status: "invalid" | "revoked" | "expired" | "stale" }
  | {
      status: "ok";
      deviceId: string;
      userId: string;
      loginId: string;
      name: string;
      role: string;
      credentialVersion: string;
      sessionVersion: number;
      twoFactorVersion: number;
      expiresAtMs: number;
    };

export async function tdAuthenticate(db: Db, tokenHash: string, now: Date): Promise<TrustedDeviceAuth> {
  const rows = await db.$queryRaw<(Record<string, unknown> & { status: string })[]>`
    SELECT * FROM app_auth.trusted_device_authenticate(${tokenHash}, ${now}::timestamptz)`;
  const r = rows[0];
  if (!r || r.status !== "ok") return { status: (r?.status ?? "invalid") as "invalid" | "revoked" | "expired" | "stale" };
  return {
    status: "ok",
    deviceId: r.deviceId as string,
    userId: r.userId as string,
    loginId: r.loginId as string,
    name: r.name as string,
    role: r.role as string,
    credentialVersion: r.credentialVersion as string,
    sessionVersion: Number(r.sessionVersion),
    twoFactorVersion: Number(r.twoFactorVersion),
    expiresAtMs: Number(r.expiresAtMs),
  };
}

/**
 * 復旧で作った業務セッションが指す端末が、いまも有効か(読み取りのみ)。失効・期限切れ・本人/法人の不一致・利用者の状態変更はすべて false。
 * 業務のリクエストごとに呼ぶ(DAL)。ログアウトで失効すれば、同時の復旧で発行された業務Cookieも次のリクエストから使えない。
 */
export async function tdSessionValid(db: Db, deviceId: string, userId: string, companyId: string, now: Date): Promise<boolean> {
  const rows = await db.$queryRaw<{ ok: boolean }[]>`
    SELECT app_auth.trusted_device_session_valid(${deviceId}, ${userId}, ${companyId}, ${now}::timestamptz) AS ok`;
  return rows[0]?.ok === true;
}

export async function tdRevoke(db: Db, tokenHash: string, now: Date): Promise<"ok" | "not_found"> {
  const rows = await db.$queryRaw<{ s: "ok" | "not_found" }[]>`SELECT app_auth.trusted_device_revoke(${tokenHash}, ${now}::timestamptz) AS s`;
  return rows[0].s;
}
