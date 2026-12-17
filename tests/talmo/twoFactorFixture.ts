/** 2FAの試験用部品。管理ロールで2FAを登録済みの状態を作り、TOTPコードを計算する(本番の登録フローは別の試験で通す) */
import { randomBytes } from "node:crypto";
import { testPrisma as admin } from "../testDb";
import { base32Decode, base32Encode, totp } from "@/lib/auth/totp";
import { encryptTotpSecret } from "@/lib/auth/totpCrypto";
import { hashRecoveryCode } from "@/lib/auth/recoveryCodes";

export type Enrolled = { secret: string; code: (atMs?: number) => string; recovery: string[] };

/** 利用者に2FAを登録する(秘密は暗号化して保存。回復コードも設定)。twoFactorVersion は増やさない(ログイン前の状態づくり用) */
export async function enrollTwoFactor(userId: string, opts: { recoveryCodes?: string[]; lastUsedStep?: number | null } = {}): Promise<Enrolled> {
  const u = await admin.user.findUniqueOrThrow({ where: { id: userId }, select: { companyId: true } });
  const secret = base32Encode(randomBytes(20));
  const { encrypted, keyVersion } = encryptTotpSecret(secret, { companyId: u.companyId, userId });
  await admin.$executeRaw`
    INSERT INTO user_two_factor ("userId", "companyId", "encryptedSecret", "secretKeyVersion", "enabledAt", "lastUsedStep", "recoveryGeneration")
    VALUES (${userId}, ${u.companyId}, ${encrypted}, ${keyVersion}::int, now(), ${opts.lastUsedStep ?? null}::bigint, 1)`;
  const recovery = opts.recoveryCodes ?? [];
  for (const c of recovery) {
    const h = await hashRecoveryCode(c);
    await admin.$executeRaw`INSERT INTO two_factor_recovery_codes (id, "userId", "companyId", generation, salt, "codeHash") VALUES (gen_random_uuid()::text, ${userId}, ${u.companyId}, 1, ${h.salt}, ${h.hash})`;
  }
  const key = base32Decode(secret);
  return { secret, code: (atMs = Date.now()) => totp(key, atMs), recovery };
}

/** 全ての店長・給与担当に2FAを登録する(既存の試験を、2FA必須の本番の挙動のまま通すため)。利用者ID → 登録情報 */
export async function enrollPrivileged(): Promise<Map<string, Enrolled>> {
  const users = await admin.user.findMany({ where: { role: { in: ["manager", "payroll"] } }, select: { id: true } });
  const m = new Map<string, Enrolled>();
  for (const u of users) m.set(u.id, await enrollTwoFactor(u.id));
  return m;
}
