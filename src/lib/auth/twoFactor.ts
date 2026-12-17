import "server-only";
/**
 * アプリ2FA(TOTP + 回復コード)のサービス層。
 *
 * 試行の扱い: 検証の前に必ず試行を「予約」する(DBが行ロック下で回数を数え、上限でロックする)。予約は検証の成否に関わらず残るため、
 * 並行リクエストで上限を超えて推測できない。成功(TOTPの確定・回復コードの消費)で回数は0に戻る。
 * 失敗の理由(誤りコード・同じtime stepの再利用・使用済み回復コード)は呼び出し側へ区別して返さない(同じ応答)。
 * コード・秘密・回復コードはログ・監査detail・例外文に出さない(DB側の監査にも method と purpose しか渡さない)。
 */
import { prisma } from "@/lib/db";
import { withTenant } from "@/lib/talmo/tenantContext";
import {
  tfBeginAttempt, tfBeginSetup, tfConfirm, tfDisable, tfListRecovery, tfRecordFailure, tfRegenerateRecovery, tfRevokeRecovery, tfStatus, tfSucceed, tfUseRecovery,
  type TfStatus,
} from "./twoFactorDb";
import { accountLabelFor, base32Decode, base32Encode, generateTotpSecret, normalizeTotpInput, otpauthUri, verifyTotp } from "./totp";
import { decryptTotpSecret, encryptTotpSecret } from "./totpCrypto";
import { generateRecoveryCodeSet, matchRecoveryCode, normalizeRecoveryCode } from "./recoveryCodes";

export type TfUser = { userId: string; companyId: string; role: string };
export const MAX_ATTEMPTS = 5;

const inTenant = <T>(u: TfUser, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(prisma, { companyId: u.companyId, userId: u.userId }, fn);

export type SecondFactorInput = { code?: unknown; recoveryCode?: unknown };
export type VerifyResult =
  | { ok: true; method: "totp" | "recovery" }
  | { ok: false; reason: "invalid" | "locked" | "not_enabled"; retryAfterSec?: number };

const retryAfter = (until: Date | null, now: Date) => (until ? Math.max(1, Math.ceil((until.getTime() - now.getTime()) / 1000)) : undefined);

/**
 * 第二要素(TOTP または 回復コード)の検証。どちらか一方だけを渡す。成功時は消費まで確定する(同じ time step・同じ回復コードは再利用不可)。
 * purpose は監査用の用途名(login / step_up / setup / disable / recovery_regenerate など。英小文字と _ だけ)。
 */
export async function verifySecondFactor(u: TfUser, input: SecondFactorInput, purpose: string, now = new Date()): Promise<VerifyResult> {
  const hasCode = input.code !== undefined && input.code !== null && input.code !== "";
  const hasRecovery = input.recoveryCode !== undefined && input.recoveryCode !== null && input.recoveryCode !== "";
  if (hasCode === hasRecovery) return { ok: false, reason: "invalid" }; // どちらか一方のみ

  // 1) 試行の予約と暗号文の取得
  const pre = await inTenant(u, async (tx) => {
    const a = await tfBeginAttempt(tx, u.userId, now, MAX_ATTEMPTS);
    if (a.status !== "ok") return { a } as const;
    return { a, st: await tfStatus(tx, u.userId, now) } as const;
  });
  if (pre.a.status === "locked") return { ok: false, reason: "locked", retryAfterSec: retryAfter(pre.a.lockedUntil, now) };
  if (pre.a.status === "no_row" || !pre.st?.enabled || !pre.st.encryptedSecret || pre.st.secretKeyVersion === null) return { ok: false, reason: "not_enabled" };
  const st = pre.st;

  if (hasCode) {
    if (!normalizeTotpInput(input.code)) {
      await inTenant(u, (tx) => tfRecordFailure(tx, u.userId, "totp", purpose));
      return { ok: false, reason: "invalid" };
    }
    const secret = base32Decode(decryptTotpSecret(st.encryptedSecret!, st.secretKeyVersion!, u));
    const step = verifyTotp(secret, input.code, now.getTime());
    if (step === null) {
      await inTenant(u, (tx) => tfRecordFailure(tx, u.userId, "totp", purpose));
      return { ok: false, reason: "invalid" };
    }
    const r = await inTenant(u, (tx) => tfSucceed(tx, u.userId, step, purpose, now));
    if (r !== "ok") {
      await inTenant(u, (tx) => tfRecordFailure(tx, u.userId, "totp", purpose)); // リプレイ(同じ/古い time step)
      return { ok: false, reason: r === "replay" ? "invalid" : "not_enabled" };
    }
    return { ok: true, method: "totp" };
  }

  if (!normalizeRecoveryCode(input.recoveryCode)) {
    await inTenant(u, (tx) => tfRecordFailure(tx, u.userId, "recovery", purpose));
    return { ok: false, reason: "invalid" };
  }
  const candidates = await inTenant(u, (tx) => tfListRecovery(tx, u.userId));
  const id = await matchRecoveryCode(input.recoveryCode, candidates);
  if (!id) {
    await inTenant(u, (tx) => tfRecordFailure(tx, u.userId, "recovery", purpose));
    return { ok: false, reason: "invalid" };
  }
  const used = await inTenant(u, (tx) => tfUseRecovery(tx, u.userId, id, purpose, now));
  if (used !== "ok") {
    await inTenant(u, (tx) => tfRecordFailure(tx, u.userId, "recovery", purpose)); // 並行で先に使われた
    return { ok: false, reason: "invalid" };
  }
  return { ok: true, method: "recovery" };
}

/** 画面用の状態(秘密・hashは含めない) */
export type PublicTwoFactorStatus = {
  enabled: boolean;
  required: boolean;
  pending: boolean;
  recoveryRemaining: number;
  enabledAt: string | null;
  lockedUntil: string | null;
};

export async function getTwoFactorStatus(u: TfUser, requiredByRole: boolean, now = new Date()): Promise<PublicTwoFactorStatus> {
  const st: TfStatus = await inTenant(u, (tx) => tfStatus(tx, u.userId, now));
  return {
    enabled: st.enabled,
    required: requiredByRole,
    pending: st.pendingFresh,
    recoveryRemaining: st.recoveryRemaining,
    enabledAt: st.enabledAt ? st.enabledAt.toISOString() : null,
    lockedUntil: st.lockedUntil && st.lockedUntil > now ? st.lockedUntil.toISOString() : null,
  };
}

/** 設定の開始: 新しい秘密を作り、暗号化して保留に置く。秘密は応答で一度だけ返す(画面のQR・手入力用)。呼び出し側がパスワード(と、有効済みなら現在の第二要素)を確認済みであること */
export async function startSetup(u: TfUser, now = new Date()): Promise<{ secret: string; otpauthUri: string }> {
  const secretBase32 = base32Encode(generateTotpSecret());
  const { encrypted, keyVersion } = encryptTotpSecret(secretBase32, u);
  await inTenant(u, (tx) => tfBeginSetup(tx, u.userId, encrypted, keyVersion, now));
  return { secret: secretBase32, otpauthUri: otpauthUri(secretBase32, accountLabelFor(u.role, u.userId)) };
}

export type ConfirmResult =
  | { ok: true; recoveryCodes: string[]; twoFactorVersion: number }
  | { ok: false; reason: "invalid" | "locked" | "no_pending" | "expired"; retryAfterSec?: number };

/** 設定の確認: 正しいTOTPが入力されて初めて有効化する。回復コードを新規発行して一度だけ返す */
export async function confirmSetup(u: TfUser, code: unknown, now = new Date()): Promise<ConfirmResult> {
  const pre = await inTenant(u, async (tx) => {
    const a = await tfBeginAttempt(tx, u.userId, now, MAX_ATTEMPTS);
    if (a.status !== "ok") return { a } as const;
    return { a, st: await tfStatus(tx, u.userId, now) } as const;
  });
  if (pre.a.status === "locked") return { ok: false, reason: "locked", retryAfterSec: retryAfter(pre.a.lockedUntil, now) };
  const st = pre.st;
  if (pre.a.status === "no_row" || !st?.pendingSecret || st.pendingKeyVersion === null) return { ok: false, reason: "no_pending" };
  if (!st.pendingFresh) return { ok: false, reason: "expired" };

  const secret = base32Decode(decryptTotpSecret(st.pendingSecret, st.pendingKeyVersion, u));
  const step = normalizeTotpInput(code) ? verifyTotp(secret, code, now.getTime()) : null;
  if (step === null) {
    await inTenant(u, (tx) => tfRecordFailure(tx, u.userId, "totp", "setup_confirm"));
    return { ok: false, reason: "invalid" };
  }
  const set = await generateRecoveryCodeSet();
  const r = await inTenant(u, (tx) => tfConfirm(tx, u.userId, step, set.rows, now));
  if (r.status !== "ok" || r.twoFactorVersion === null) return { ok: false, reason: r.status === "expired" ? "expired" : "no_pending" };
  return { ok: true, recoveryCodes: set.plain, twoFactorVersion: r.twoFactorVersion };
}

/** 無効化(従業員のみ。店長・給与担当はDBが拒否する)。呼び出し側がパスワードと第二要素を確認済みであること */
export async function disableTwoFactor(u: TfUser, now = new Date()) {
  return inTenant(u, (tx) => tfDisable(tx, u.userId, now));
}

/** 回復コードの再生成(未使用の旧コードは全て失効)。新しいコードを一度だけ返す */
export async function regenerateRecoveryCodes(u: TfUser, now = new Date()): Promise<{ ok: true; recoveryCodes: string[] } | { ok: false }> {
  const set = await generateRecoveryCodeSet();
  const r = await inTenant(u, (tx) => tfRegenerateRecovery(tx, u.userId, set.rows, now));
  return r === "ok" ? { ok: true, recoveryCodes: set.plain } : { ok: false };
}

/** 回復コードの全失効(再生成はしない)。失効した件数を返す */
export async function revokeAllRecoveryCodes(u: TfUser, now = new Date()): Promise<number> {
  return inTenant(u, (tx) => tfRevokeRecovery(tx, u.userId, now));
}
