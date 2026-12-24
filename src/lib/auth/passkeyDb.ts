/**
 * パスキーのDB関数(schema app_auth の passkey_*)の呼び出し。すべて「本人の検証済みコンテキスト(withTenant で法人と利用者を渡したトランザクション)」の中で呼ぶ。
 * 表への直接アクセスは無い(talmo_app に表権限なし)。公開鍵・カウンター・チャレンジの扱いはDB関数が検査する。署名・秘密はここを通らない。
 */
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";

type Db = Prisma.TransactionClient;

export type PasskeyRow = {
  id: string;
  credentialId: string;
  publicKey: Uint8Array<ArrayBuffer>;
  counter: number;
  transports: string[];
  deviceType: "singleDevice" | "multiDevice";
  backedUp: boolean;
  rpId: string;
  label: string;
  createdAt: Date;
  lastUsedAt: Date | null;
};

/** sid = セッションの署名済みランダム識別子(無ければ undefined = パスキーには再ログインが必要)。authAt は鮮度の判定用で、同一性には使わない */
export type SessionBinding = { sid?: string; authAt: number; sessionVersion: number; twoFactorVersion: number };

/** チャレンジの結び付き: セッション識別子・用途・利用者・両方の版から導く(同じ秒の別セッション・別の用途・版の違いで一致しない) */
export function sessionBindingKey(userId: string, purpose: PasskeyPurpose, b: SessionBinding): string | null {
  if (!b.sid) return null;
  return createHash("sha256").update(["passkey-binding-v1", b.sid, purpose, userId, b.sessionVersion, b.twoFactorVersion].join("\n")).digest("hex");
}
export type PasskeyPurpose = "register" | "login" | "step_up";
export type RegisterMode = "bootstrap" | "add";

export async function pkList(tx: Db, userId: string): Promise<PasskeyRow[]> {
  const rows = await tx.$queryRaw<(Omit<PasskeyRow, "counter" | "publicKey"> & { counter: bigint; publicKey: Buffer })[]>`
    SELECT * FROM app_auth.passkey_list(${userId})`;
  return rows.map((r) => ({ ...r, counter: Number(r.counter), publicKey: new Uint8Array(r.publicKey) }));
}

export async function pkBegin(tx: Db, userId: string, purpose: PasskeyPurpose, mode: RegisterMode | null, challenge: string, b: SessionBinding, now: Date): Promise<"ok" | "stale" | "not_allowed" | "limit" | "no_passkey"> {
  const key = sessionBindingKey(userId, purpose, b);
  if (!key) return "stale";
  const rows = await tx.$queryRaw<{ s: "ok" | "stale" | "not_allowed" | "limit" | "no_passkey" }[]>`
    SELECT app_auth.passkey_begin(${userId}, ${purpose}, ${mode}, ${challenge}, ${b.authAt}::bigint, ${key}, ${b.sessionVersion}::int, ${b.twoFactorVersion}::int, ${now}::timestamptz) AS s`;
  return rows[0].s;
}

export async function pkConsume(tx: Db, userId: string, purpose: PasskeyPurpose, b: SessionBinding, now: Date): Promise<{ challenge: string; mode: RegisterMode | null } | null> {
  const key = sessionBindingKey(userId, purpose, b);
  if (!key) return null;
  const rows = await tx.$queryRaw<{ status: "ok" | "none"; challenge: string | null; mode: RegisterMode | null }[]>`
    SELECT * FROM app_auth.passkey_consume(${userId}, ${purpose}, ${key}, ${b.sessionVersion}::int, ${b.twoFactorVersion}::int, ${now}::timestamptz)`;
  const r = rows[0];
  return r && r.status === "ok" && r.challenge ? { challenge: r.challenge, mode: r.mode } : null;
}

export type NewPasskey = {
  credentialId: string;
  publicKey: Uint8Array;
  counter: number;
  transports: string[];
  deviceType: "singleDevice" | "multiDevice";
  backedUp: boolean;
  rpId: string;
  label: string;
};

export async function pkAdd(tx: Db, userId: string, mode: RegisterMode, k: NewPasskey, b: SessionBinding, now: Date): Promise<{ status: "ok" | "stale" | "not_allowed" | "limit" | "duplicate"; twoFactorVersion: number | null }> {
  const rows = await tx.$queryRaw<{ status: "ok" | "stale" | "not_allowed" | "limit" | "duplicate"; twoFactorVersion: number | null }[]>`
    SELECT * FROM app_auth.passkey_add(${userId}, ${mode}, ${k.credentialId}, ${Buffer.from(k.publicKey)}, ${k.counter}::bigint, ${k.transports}::text[], ${k.deviceType}, ${k.backedUp},
      ${k.rpId}, ${k.label}, ${b.sessionVersion}::int, ${b.twoFactorVersion}::int, ${now}::timestamptz)`;
  return rows[0];
}

export async function pkRecordUse(tx: Db, userId: string, id: string, newCounter: number, backedUp: boolean, purpose: string, b: Pick<SessionBinding, "sessionVersion" | "twoFactorVersion">, now: Date): Promise<"ok" | "counter" | "revoked" | "stale"> {
  const rows = await tx.$queryRaw<{ s: "ok" | "counter" | "revoked" | "stale" }[]>`
    SELECT app_auth.passkey_record_use(${userId}, ${id}, ${newCounter}::bigint, ${backedUp}, ${purpose}, ${b.sessionVersion}::int, ${b.twoFactorVersion}::int, ${now}::timestamptz) AS s`;
  return rows[0].s;
}

export async function pkRevoke(tx: Db, userId: string, id: string, b: Pick<SessionBinding, "sessionVersion" | "twoFactorVersion">, now: Date): Promise<{ status: "ok" | "not_found" | "last_factor" | "stale"; twoFactorVersion: number | null }> {
  const rows = await tx.$queryRaw<{ status: "ok" | "not_found" | "last_factor" | "stale"; twoFactorVersion: number | null }[]>`
    SELECT * FROM app_auth.passkey_revoke(${userId}, ${id}, ${b.sessionVersion}::int, ${b.twoFactorVersion}::int, ${now}::timestamptz)`;
  return rows[0];
}

export type PasskeyFailureReason = "no_challenge" | "verification" | "unknown_credential" | "counter" | "revoked" | "config" | "stale" | "not_allowed" | "limit" | "duplicate";

export async function pkRecordFailure(tx: Db, userId: string, purpose: string, reason: PasskeyFailureReason): Promise<void> {
  await tx.$executeRaw`SELECT app_auth.passkey_record_failure(${userId}, ${purpose}, ${reason})`;
}
