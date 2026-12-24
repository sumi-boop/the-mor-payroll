import "server-only";
/**
 * 店長・給与担当のパスキー(WebAuthn)のサービス層。暗号処理(署名・attestation・authenticatorDataの検証)は @simplewebauthn/server に任せ、
 * ここでは自前の暗号処理をしない。ここが決めること:
 *  - 信頼する RP ID と origin は環境変数(src/lib/config/webauthnEnv.ts)だけから決める。リクエストのヘッダーは使わない。未設定・不正なら使えない(fail closed)
 *  - ユーザー検証(UV)を必ず要求する(発行時 userVerification:"required"、検証時 requireUserVerification:true、さらに結果の userVerified も確認)
 *  - チャレンジはDBに置く短命・一回限りの値。用途(register / login / step_up)・法人・利用者・セッション(署名済みのセッション識別子)・sessionVersion・twoFactorVersion に結び付き、
 *    検証の「前」に消費する(失敗しても再利用できない。並行の2リクエストは1つだけが消費できる)
 *  - 署名カウンターはDBが条件付きUPDATEで更新する(後戻り・同値の再利用は拒否)
 * 失敗の理由は呼び出し側(HTTP)へ細かく区別して返さない。監査には用途と分類だけを残す(資格情報・署名・チャレンジは残さない)。
 */
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { withTenant } from "@/lib/talmo/tenantContext";
import { loadWebAuthnConfig, type WebAuthnConfig } from "@/lib/config/webauthnEnv";
import { accountLabelFor } from "./totp";
import {
  pkAdd, pkBegin, pkConsume, pkList, pkRecordFailure, pkRecordUse, pkRevoke,
  type PasskeyFailureReason, type PasskeyRow, type RegisterMode, type SessionBinding,
} from "./passkeyDb";
import type { TfUser } from "./twoFactor";

const inTenant = <T>(u: TfUser, fn: Parameters<typeof withTenant<T>>[2]) => withTenant(prisma, { companyId: u.companyId, userId: u.userId }, fn);

/** ブラウザが待つ時間(ms)。サーバー側のチャレンジの有効期限(2分)より短い */
const CEREMONY_TIMEOUT_MS = 60_000;
export const MAX_PASSKEYS = 10;
/** 受け付ける公開鍵アルゴリズム(COSE): ES256(-7)・EdDSA(-8)・RS256(-257)。ライブラリの既定(-48 など)には任せない */
export const PASSKEY_ALGORITHMS = [-7, -8, -257];
const TRANSPORTS = new Set(["usb", "nfc", "ble", "hybrid", "internal", "smart-card", "cable"]);

export type PasskeyFailure = { ok: false; reason: "unavailable" | "stale" | "not_allowed" | "limit" | "no_passkey" | "invalid" | "duplicate" };

/** 設定が有効なときだけ値を返す(未設定・不正は null = パスキーは使えない) */
export function getWebAuthnConfig(env: NodeJS.ProcessEnv = process.env): WebAuthnConfig | null {
  const r = loadWebAuthnConfig(env);
  return r.ok ? r.config : null;
}

// ---------------------------------------------------------------------
// 入力の検証(境界つき。ライブラリへ渡す前に形と長さを確認する)
// ---------------------------------------------------------------------
const b64url = (max: number) => z.string().min(1).max(max).regex(/^[A-Za-z0-9_-]+$/);
const clientExtensionResults = z.record(z.string().max(64), z.unknown()).refine((o) => Object.keys(o).length <= 8 && JSON.stringify(o).length <= 2048);

export const registrationResponseSchema = z.strictObject({
  id: b64url(512),
  rawId: b64url(512),
  type: z.literal("public-key"),
  authenticatorAttachment: z.enum(["platform", "cross-platform"]).optional(),
  clientExtensionResults,
  response: z.strictObject({
    clientDataJSON: b64url(4096),
    attestationObject: b64url(16384),
    authenticatorData: b64url(8192).optional(),
    transports: z.array(z.string().max(32)).max(8).optional(),
    publicKeyAlgorithm: z.number().int().min(-65536).max(65536).optional(),
    publicKey: b64url(2048).optional(),
  }),
}).refine((r) => r.id === r.rawId);

export const authenticationResponseSchema = z.strictObject({
  id: b64url(512),
  rawId: b64url(512),
  type: z.literal("public-key"),
  authenticatorAttachment: z.enum(["platform", "cross-platform"]).optional(),
  clientExtensionResults,
  response: z.strictObject({
    clientDataJSON: b64url(4096),
    authenticatorData: b64url(4096),
    signature: b64url(2048),
    userHandle: b64url(256).optional(),
  }),
}).refine((r) => r.id === r.rawId);

/** 表示名(画面の一覧用)。制御文字を除き、40文字まで。空なら既定名 */
export function normalizePasskeyLabel(raw: unknown): string {
  const s = typeof raw === "string" ? raw.normalize("NFKC").replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim() : "";
  return Array.from(s).slice(0, 40).join("") || "パスキー";
}

const userHandleOf = (userId: string) => Buffer.from(userId, "utf8").toString("base64url");

async function fail(u: TfUser, purpose: string, reason: PasskeyFailureReason): Promise<void> {
  try {
    await inTenant(u, (tx) => pkRecordFailure(tx, u.userId, purpose, reason));
  } catch {
    // 監査の書き込みに失敗しても、検証の結果(失敗)は変えない
  }
}

// ---------------------------------------------------------------------
// 一覧(画面用。公開鍵・カウンターは含めない)
// ---------------------------------------------------------------------
export type PublicPasskey = { id: string; label: string; deviceType: string; backedUp: boolean; createdAt: string; lastUsedAt: string | null; usable: boolean };

export async function listPasskeys(u: TfUser, cfg: WebAuthnConfig | null = getWebAuthnConfig()): Promise<PublicPasskey[]> {
  const rows = await inTenant(u, (tx) => pkList(tx, u.userId));
  return rows.map((k) => ({
    id: k.id,
    label: k.label,
    deviceType: k.deviceType,
    backedUp: k.backedUp,
    createdAt: k.createdAt.toISOString(),
    lastUsedAt: k.lastUsedAt ? k.lastUsedAt.toISOString() : null,
    // いまの RP ID で使える資格情報か(RP ID を変えると、以前のものは使えない)
    usable: cfg !== null && k.rpId === cfg.rpId,
  }));
}

/** いまの設定(RP ID)で使えるパスキーが1つ以上あるか(画面が既定の確認方法を決めるのに使う) */
export async function hasUsablePasskey(u: TfUser, cfg: WebAuthnConfig | null = getWebAuthnConfig()): Promise<boolean> {
  if (!cfg) return false;
  return (await inTenant(u, (tx) => pkList(tx, u.userId))).some((k) => k.rpId === cfg.rpId);
}

// ---------------------------------------------------------------------
// 登録
// ---------------------------------------------------------------------
export async function beginRegistration(
  u: TfUser, b: SessionBinding, mode: RegisterMode, now = new Date(), cfg: WebAuthnConfig | null = getWebAuthnConfig()
): Promise<{ ok: true; options: PublicKeyCredentialCreationOptionsJSON } | PasskeyFailure> {
  if (!cfg) return { ok: false, reason: "unavailable" };
  const existing = await inTenant(u, (tx) => pkList(tx, u.userId));
  const name = accountLabelFor(u.role, u.userId); // 氏名・メール・ログインIDは載せない仮名
  const options = await generateRegistrationOptions({
    rpName: cfg.rpName,
    rpID: cfg.rpId,
    userName: name,
    userDisplayName: name,
    userID: new Uint8Array(Buffer.from(u.userId, "utf8")),
    attestationType: "none",
    supportedAlgorithmIDs: PASSKEY_ALGORITHMS,
    timeout: CEREMONY_TIMEOUT_MS,
    excludeCredentials: existing.map((k) => ({ id: k.credentialId, transports: k.transports })),
    authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
  });
  const s = await inTenant(u, (tx) => pkBegin(tx, u.userId, "register", mode, options.challenge, b, now));
  if (s !== "ok") {
    await fail(u, "register", s === "no_passkey" ? "not_allowed" : s);
    return { ok: false, reason: s };
  }
  return { ok: true, options };
}

export async function finishRegistration(
  u: TfUser, b: SessionBinding, expectedMode: RegisterMode, response: RegistrationResponseJSON, label: unknown, now = new Date(), cfg: WebAuthnConfig | null = getWebAuthnConfig()
): Promise<{ ok: true; twoFactorVersion: number; mode: RegisterMode } | PasskeyFailure> {
  if (!cfg) return { ok: false, reason: "unavailable" };
  // 検証の前に消費する(失敗しても再利用できない)
  const ch = await inTenant(u, (tx) => pkConsume(tx, u.userId, "register", b, now));
  if (!ch || !ch.mode) {
    await fail(u, "register", "no_challenge");
    return { ok: false, reason: "invalid" };
  }
  // 発行時のモード(bootstrap / add)と、いまのセッションが満たした条件(HTTP層)のモードが違えば、消費したうえで拒否する
  if (ch.mode !== expectedMode) {
    await fail(u, "register", "not_allowed");
    return { ok: false, reason: "not_allowed" };
  }
  let verified;
  try {
    verified = await verifyRegistrationResponse({
      response,
      expectedChallenge: ch.challenge,
      expectedOrigin: cfg.origins,
      expectedRPID: cfg.rpId,
      requireUserPresence: true,
      requireUserVerification: true,
      supportedAlgorithmIDs: PASSKEY_ALGORITHMS,
    });
  } catch {
    await fail(u, "register", "verification");
    return { ok: false, reason: "invalid" };
  }
  if (!verified.verified || !verified.registrationInfo || !verified.registrationInfo.userVerified) {
    await fail(u, "register", "verification");
    return { ok: false, reason: "invalid" };
  }
  const info = verified.registrationInfo;
  const transports = Array.from(new Set((info.credential.transports ?? response.response.transports ?? []).filter((t) => TRANSPORTS.has(t)))).slice(0, 8);
  const r = await inTenant(u, (tx) =>
    pkAdd(tx, u.userId, ch.mode as RegisterMode, {
      credentialId: info.credential.id,
      publicKey: info.credential.publicKey,
      counter: info.credential.counter,
      transports,
      deviceType: info.credentialDeviceType,
      backedUp: info.credentialBackedUp,
      rpId: cfg.rpId,
      label: normalizePasskeyLabel(label),
    }, b, now)
  );
  if (r.status !== "ok" || r.twoFactorVersion === null) {
    await fail(u, "register", r.status === "ok" ? "stale" : r.status);
    return { ok: false, reason: r.status === "ok" ? "stale" : r.status };
  }
  return { ok: true, twoFactorVersion: r.twoFactorVersion, mode: ch.mode };
}

// ---------------------------------------------------------------------
// 認証(login = パスワード後の2FA確認 / step_up = 高感度操作の前の追加確認)
// ---------------------------------------------------------------------
export type AuthPurpose = "login" | "step_up";

export async function beginAuthentication(
  u: TfUser, b: SessionBinding, purpose: AuthPurpose, now = new Date(), cfg: WebAuthnConfig | null = getWebAuthnConfig()
): Promise<{ ok: true; options: PublicKeyCredentialRequestOptionsJSON } | PasskeyFailure> {
  if (!cfg) return { ok: false, reason: "unavailable" };
  const keys = (await inTenant(u, (tx) => pkList(tx, u.userId))).filter((k) => k.rpId === cfg.rpId);
  if (keys.length === 0) return { ok: false, reason: "no_passkey" };
  const options = await generateAuthenticationOptions({
    rpID: cfg.rpId,
    timeout: CEREMONY_TIMEOUT_MS,
    userVerification: "required",
    allowCredentials: keys.map((k) => ({ id: k.credentialId, transports: k.transports })),
  });
  const s = await inTenant(u, (tx) => pkBegin(tx, u.userId, purpose, null, options.challenge, b, now));
  if (s !== "ok") {
    await fail(u, purpose, s === "no_passkey" ? "not_allowed" : s);
    return { ok: false, reason: s };
  }
  return { ok: true, options };
}

export async function finishAuthentication(
  u: TfUser, b: SessionBinding, purpose: AuthPurpose, response: AuthenticationResponseJSON, now = new Date(), cfg: WebAuthnConfig | null = getWebAuthnConfig()
): Promise<{ ok: true } | PasskeyFailure> {
  if (!cfg) return { ok: false, reason: "unavailable" };
  const ch = await inTenant(u, (tx) => pkConsume(tx, u.userId, purpose, b, now));
  if (!ch) {
    await fail(u, purpose, "no_challenge");
    return { ok: false, reason: "invalid" };
  }
  const keys = await inTenant(u, (tx) => pkList(tx, u.userId));
  const key: PasskeyRow | undefined = keys.find((k) => k.credentialId === response.id && k.rpId === cfg.rpId);
  if (!key) {
    await fail(u, purpose, "unknown_credential");
    return { ok: false, reason: "invalid" };
  }
  // 発見可能な資格情報が返す userHandle は、この利用者のものでなければならない(別の利用者の資格情報を使い回せない)
  if (response.response.userHandle !== undefined && response.response.userHandle !== userHandleOf(u.userId)) {
    await fail(u, purpose, "verification");
    return { ok: false, reason: "invalid" };
  }
  let verified;
  try {
    verified = await verifyAuthenticationResponse({
      response,
      expectedChallenge: ch.challenge,
      expectedOrigin: cfg.origins,
      expectedRPID: cfg.rpId,
      credential: { id: key.credentialId, publicKey: key.publicKey, counter: key.counter, transports: key.transports },
      requireUserVerification: true,
    });
  } catch {
    await fail(u, purpose, "verification");
    return { ok: false, reason: "invalid" };
  }
  if (!verified.verified || !verified.authenticationInfo.userVerified || verified.authenticationInfo.credentialID !== key.credentialId) {
    await fail(u, purpose, "verification");
    return { ok: false, reason: "invalid" };
  }
  const used = await inTenant(u, (tx) => pkRecordUse(tx, u.userId, key.id, verified.authenticationInfo.newCounter, verified.authenticationInfo.credentialBackedUp, purpose, b, now));
  if (used !== "ok") {
    await fail(u, purpose, used === "counter" ? "counter" : used === "stale" ? "stale" : "revoked");
    return { ok: false, reason: "invalid" };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------
// 失効(特権ロールは最後の第二要素を失効できない。DBが拒否する)
// ---------------------------------------------------------------------
export async function revokePasskey(
  u: TfUser, b: Pick<SessionBinding, "sessionVersion" | "twoFactorVersion">, id: string, now = new Date()
): Promise<{ ok: true; twoFactorVersion: number } | { ok: false; reason: "not_found" | "last_factor" | "stale" }> {
  const r = await inTenant(u, (tx) => pkRevoke(tx, u.userId, id, b, now));
  if (r.status !== "ok" || r.twoFactorVersion === null) return { ok: false, reason: r.status === "ok" ? "stale" : r.status };
  return { ok: true, twoFactorVersion: r.twoFactorVersion };
}
