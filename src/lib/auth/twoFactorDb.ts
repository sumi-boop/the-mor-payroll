/**
 * 2FAのDB関数(schema app_auth)の呼び出し。すべて「本人の検証済みコンテキスト(withTenant で法人と利用者を渡したトランザクション)」の中で呼ぶ。
 * 表への直接アクセスは無い(talmo_app に表権限なし)。秘密(暗号文)・回復コードのhashだけがここを通る。コード・平文の秘密は渡さない。
 */
import type { Prisma } from "@prisma/client";

type Db = Prisma.TransactionClient;

export type TfStatus = {
  enabled: boolean;
  pendingFresh: boolean;
  encryptedSecret: string | null;
  secretKeyVersion: number | null;
  pendingSecret: string | null;
  pendingKeyVersion: number | null;
  lastUsedStep: number | null;
  lockedUntil: Date | null;
  recoveryRemaining: number;
  enabledAt: Date | null;
};

export async function tfStatus(tx: Db, userId: string, now: Date): Promise<TfStatus> {
  const rows = await tx.$queryRaw<(Omit<TfStatus, "lastUsedStep"> & { lastUsedStep: bigint | null })[]>`
    SELECT * FROM app_auth.two_factor_status(${userId}, ${now}::timestamptz)`;
  const r = rows[0];
  return { ...r, lastUsedStep: r.lastUsedStep === null ? null : Number(r.lastUsedStep) };
}

export async function tfBeginAttempt(tx: Db, userId: string, now: Date, max: number): Promise<{ status: "ok" | "locked" | "no_row"; lockedUntil: Date | null }> {
  const rows = await tx.$queryRaw<{ status: "ok" | "locked" | "no_row"; lockedUntil: Date | null }[]>`
    SELECT * FROM app_auth.two_factor_begin_attempt(${userId}, ${now}::timestamptz, ${max}::int)`;
  return rows[0];
}

export async function tfRecordFailure(tx: Db, userId: string, method: "totp" | "recovery", purpose: string): Promise<void> {
  await tx.$executeRaw`SELECT app_auth.two_factor_record_failure(${userId}, ${method}, ${purpose})`;
}

export async function tfSucceed(tx: Db, userId: string, step: number, purpose: string, now: Date): Promise<"ok" | "replay" | "not_enabled"> {
  const rows = await tx.$queryRaw<{ s: "ok" | "replay" | "not_enabled" }[]>`
    SELECT app_auth.two_factor_succeed(${userId}, ${step}::bigint, ${purpose}, ${now}::timestamptz) AS s`;
  return rows[0].s;
}

export async function tfListRecovery(tx: Db, userId: string): Promise<{ id: string; salt: string; codeHash: string }[]> {
  return tx.$queryRaw`SELECT * FROM app_auth.two_factor_list_recovery(${userId})`;
}

export async function tfUseRecovery(tx: Db, userId: string, codeId: string, purpose: string, now: Date): Promise<"ok" | "used"> {
  const rows = await tx.$queryRaw<{ s: "ok" | "used" }[]>`
    SELECT app_auth.two_factor_use_recovery(${userId}, ${codeId}, ${purpose}, ${now}::timestamptz) AS s`;
  return rows[0].s;
}

export async function tfRegenerateRecovery(tx: Db, userId: string, hashes: { salt: string; hash: string }[], now: Date): Promise<"ok" | "not_enabled"> {
  const rows = await tx.$queryRaw<{ s: "ok" | "not_enabled" }[]>`
    SELECT app_auth.two_factor_regenerate_recovery(${userId}, ${JSON.stringify(hashes)}::jsonb, ${now}::timestamptz) AS s`;
  return rows[0].s;
}

export async function tfRevokeRecovery(tx: Db, userId: string, now: Date): Promise<number> {
  const rows = await tx.$queryRaw<{ n: number }[]>`SELECT app_auth.two_factor_revoke_recovery(${userId}, ${now}::timestamptz) AS n`;
  return rows[0].n;
}

export async function tfBeginSetup(tx: Db, userId: string, encrypted: string, keyVersion: number, now: Date): Promise<void> {
  await tx.$executeRaw`SELECT app_auth.two_factor_begin_setup(${userId}, ${encrypted}, ${keyVersion}::int, ${now}::timestamptz)`;
}

export async function tfConfirm(tx: Db, userId: string, step: number, hashes: { salt: string; hash: string }[], now: Date): Promise<{ status: "ok" | "no_pending" | "expired"; twoFactorVersion: number | null }> {
  const rows = await tx.$queryRaw<{ status: "ok" | "no_pending" | "expired"; twoFactorVersion: number | null }[]>`
    SELECT * FROM app_auth.two_factor_confirm(${userId}, ${step}::bigint, ${JSON.stringify(hashes)}::jsonb, ${now}::timestamptz)`;
  return rows[0];
}

export async function tfDisable(tx: Db, userId: string, now: Date): Promise<{ status: "ok" | "not_enabled" | "required_by_role"; twoFactorVersion: number | null }> {
  const rows = await tx.$queryRaw<{ status: "ok" | "not_enabled" | "required_by_role"; twoFactorVersion: number | null }[]>`
    SELECT * FROM app_auth.two_factor_disable(${userId}, ${now}::timestamptz)`;
  return rows[0];
}
