/**
 * TOTP秘密鍵の暗号化(AES-256-GCM / AEAD)。個人情報(PII)の暗号鍵とは「別の鍵・別の環境変数・別のAAD用途」で運用する。
 *
 * - 鍵: TALMO_TOTP_ENCRYPTION_KEY_V<n>(32 byteの標準base64・44文字)。現行版は TALMO_TOTP_CURRENT_KEY_VERSION(既定 1)。
 *   PII用(TALMO_PII_ENCRYPTION_KEY_V*)と同じ値は使わない(起動時検査で拒否)。欠損・不正は例外(fail closed)。
 * - AAD: ["talmo-totp","v1",companyId,userId,keyVersion]。別の利用者・別の法人・別の鍵版へ暗号文をコピーしても復号できない。
 * - 保存形式: v1.<nonce>.<tag>.<ciphertext>(base64url)。DBのCHECKも同形式を要求し、平文のbase32は保存できない。
 * - エラー文に平文・鍵・暗号文を含めない。
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export class TotpCryptoError extends Error {
  constructor(readonly kind: "config" | "decrypt", message: string) {
    super(message);
    this.name = "TotpCryptoError";
  }
}

const FORMAT = "v1";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const b64u = (b: Buffer) => b.toString("base64url");

export function currentTotpKeyVersion(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.TALMO_TOTP_CURRENT_KEY_VERSION;
  if (raw === undefined || raw === "") return 1;
  if (!/^[1-9]\d{0,1}$/.test(raw)) throw new TotpCryptoError("config", "2段階認証の暗号鍵の設定が正しくありません");
  return Number(raw);
}

export function loadTotpKey(version: number, env: NodeJS.ProcessEnv = process.env): Buffer {
  const raw = env[`TALMO_TOTP_ENCRYPTION_KEY_V${version}`];
  if (!raw || !/^[A-Za-z0-9+/]{43}=$/.test(raw)) throw new TotpCryptoError("config", "2段階認証の暗号鍵の設定が正しくありません");
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32) throw new TotpCryptoError("config", "2段階認証の暗号鍵の設定が正しくありません");
  return key;
}

export function isTotpEncryptionConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    loadTotpKey(currentTotpKeyVersion(env), env);
    return true;
  } catch {
    return false;
  }
}

function aad(companyId: string, userId: string, keyVersion: number): Buffer {
  if (!companyId || !userId) throw new TotpCryptoError("config", "2段階認証の暗号化の対象が不正です");
  return Buffer.from(JSON.stringify(["talmo-totp", FORMAT, companyId, userId, keyVersion]), "utf8");
}

export function encryptTotpSecret(secretBase32: string, who: { companyId: string; userId: string }, env: NodeJS.ProcessEnv = process.env): { encrypted: string; keyVersion: number } {
  const keyVersion = currentTotpKeyVersion(env);
  const key = loadTotpKey(keyVersion, env);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(who.companyId, who.userId, keyVersion));
  const ct = Buffer.concat([cipher.update(secretBase32, "utf8"), cipher.final()]);
  return { encrypted: [FORMAT, b64u(nonce), b64u(cipher.getAuthTag()), b64u(ct)].join("."), keyVersion };
}

export function decryptTotpSecret(encrypted: string, keyVersion: number, who: { companyId: string; userId: string }, env: NodeJS.ProcessEnv = process.env): string {
  const key = loadTotpKey(keyVersion, env);
  try {
    const p = encrypted.split(".");
    if (p.length !== 4 || p[0] !== FORMAT) throw new Error("format");
    const nonce = Buffer.from(p[1], "base64url");
    const tag = Buffer.from(p[2], "base64url");
    if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES) throw new Error("format");
    const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad(who.companyId, who.userId, keyVersion));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.from(p[3], "base64url")), decipher.final()]).toString("utf8");
  } catch (e) {
    if (e instanceof TotpCryptoError) throw e;
    throw new TotpCryptoError("decrypt", "2段階認証の秘密を復号できません");
  }
}
