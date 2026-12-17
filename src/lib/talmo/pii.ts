/**
 * 個人情報(住所・口座など)の暗号化。Node標準 crypto の AES-256-GCM だけを使う。
 *
 * - 鍵は環境変数 TALMO_PII_ENCRYPTION_KEY_V<n>(32 byte を base64)。DB・Git・ログ・テスト証跡へ鍵の値を出さない。
 *   欠損・不正長・不正形式は例外(fail closed)。暗号化も復号もしない。
 * - 現行の鍵版は TALMO_PII_CURRENT_KEY_VERSION(既定 1)。新規保存と更新は常に現行鍵で暗号化する(復号後の更新で再暗号化=ローテーション)。
 *   旧版の行を復号するため、旧版の鍵(TALMO_PII_ENCRYPTION_KEY_V1 等)は残しておく。
 * - 更新ごとにランダムな 12 byte の nonce を使う。認証タグ(16 byte)で改ざんを検出する。
 * - AAD に「用途・companyId・employeeId・(振込先スナップショットは runLineId)・keyVersion」を含める。別の行・別の法人・別の鍵版へ暗号文をコピーしても復号できない。
 * - 保存形式: v1.<nonce>.<tag>.<ciphertext>(すべて base64url)。DBのCHECKも同じ形式を要求し、平文を保存させない。
 * - エラー文に平文・鍵・暗号文を含めない。
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export class PiiCryptoError extends Error {
  constructor(readonly kind: "config" | "decrypt", message: string) {
    super(message);
    this.name = "PiiCryptoError";
  }
}

/**
 * 暗号文を結び付ける対象。runLineId があれば「確定版の振込先スナップショット」(明細1件に固定)、無ければ本人の個人情報。
 * 2つはAADの形が違うので、本人情報の暗号文を明細へ(またはその逆に)コピーしても復号できない。
 */
export type PiiBinding = { companyId: string; employeeId: string; runLineId?: string };

const FORMAT = "v1";
const ALGORITHM = "aes-256-gcm";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const b64u = (b: Buffer) => b.toString("base64url");

export function currentKeyVersion(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.TALMO_PII_CURRENT_KEY_VERSION;
  if (raw === undefined || raw === "") return 1;
  if (!/^[1-9]\d{0,1}$/.test(raw)) throw new PiiCryptoError("config", "個人情報の暗号鍵の設定が正しくありません");
  return Number(raw);
}

/** 鍵版の鍵を読む。32 byte でなければ使わない */
function loadKey(version: number, env: NodeJS.ProcessEnv): Buffer {
  const raw = env[`TALMO_PII_ENCRYPTION_KEY_V${version}`];
  // 標準base64の32 byte(44文字)だけを許す。ゆるい解釈(途中で切れる等)で短い鍵を受け入れない
  if (!raw || !/^[A-Za-z0-9+/]{43}=$/.test(raw)) throw new PiiCryptoError("config", "個人情報の暗号鍵の設定が正しくありません");
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32) throw new PiiCryptoError("config", "個人情報の暗号鍵の設定が正しくありません");
  return key;
}

/** 設定が使える状態か(値は読まない)。起動時・画面の案内用 */
export function isPiiEncryptionConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    loadKey(currentKeyVersion(env), env);
    return true;
  } catch {
    return false;
  }
}

function aad(b: PiiBinding, keyVersion: number): Buffer {
  if (!b.companyId || !b.employeeId) throw new PiiCryptoError("config", "個人情報の暗号化の対象が不正です");
  if (b.runLineId !== undefined) {
    if (!b.runLineId) throw new PiiCryptoError("config", "個人情報の暗号化の対象が不正です");
    return Buffer.from(JSON.stringify(["talmo-pii-bank-snapshot", FORMAT, b.companyId, b.employeeId, b.runLineId, keyVersion]), "utf8");
  }
  return Buffer.from(JSON.stringify(["talmo-pii", FORMAT, b.companyId, b.employeeId, keyVersion]), "utf8");
}

export function encryptPii(value: unknown, binding: PiiBinding, env: NodeJS.ProcessEnv = process.env): { encryptedPayload: string; keyVersion: number } {
  const keyVersion = currentKeyVersion(env);
  const key = loadKey(keyVersion, env);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(binding, keyVersion));
  const ct = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { encryptedPayload: [FORMAT, b64u(nonce), b64u(tag), b64u(ct)].join("."), keyVersion };
}

export function decryptPii<T = unknown>(encryptedPayload: string, keyVersion: number, binding: PiiBinding, env: NodeJS.ProcessEnv = process.env): T {
  const key = loadKey(keyVersion, env); // 鍵の不備は config
  try {
    const parts = encryptedPayload.split(".");
    if (parts.length !== 4 || parts[0] !== FORMAT) throw new Error("format");
    const nonce = Buffer.from(parts[1], "base64url");
    const tag = Buffer.from(parts[2], "base64url");
    const ct = Buffer.from(parts[3], "base64url");
    if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES) throw new Error("format");
    const decipher = createDecipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad(binding, keyVersion));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
    return JSON.parse(plain) as T;
  } catch (e) {
    if (e instanceof PiiCryptoError) throw e;
    // 誤鍵・AAD不一致(別行へのコピー)・改ざん・形式不正。理由の詳細は出さない
    throw new PiiCryptoError("decrypt", "個人情報を復号できません");
  }
}

// ---------------------------------------------------------------------
// 汎用の小さな秘密(連絡先メール・メールに載せる秘密リンクなど)の暗号化。
// 個人情報プロファイルと同じ鍵・同じ形式(v1.<nonce>.<tag>.<ciphertext>)を使い、AADには「用途 + 呼び出し側が渡す結び付け先 + 鍵版」を含める。
// 用途と結び付け先が違う暗号文(別の従業員・別のトークン・別の法人)へコピーしても復号できない。
// ---------------------------------------------------------------------
function blobAad(purpose: string, parts: string[], keyVersion: number): Buffer {
  if (!purpose || parts.length === 0 || parts.some((p) => !p)) throw new PiiCryptoError("config", "暗号化の対象が不正です");
  return Buffer.from(JSON.stringify(["talmo-blob", FORMAT, purpose, ...parts, keyVersion]), "utf8");
}

export function encryptBlob(plain: string, purpose: string, parts: string[], env: NodeJS.ProcessEnv = process.env): { encrypted: string; keyVersion: number } {
  const keyVersion = currentKeyVersion(env);
  const key = loadKey(keyVersion, env);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(blobAad(purpose, parts, keyVersion));
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return { encrypted: [FORMAT, b64u(nonce), b64u(cipher.getAuthTag()), b64u(ct)].join("."), keyVersion };
}

export function decryptBlob(encrypted: string, keyVersion: number, purpose: string, parts: string[], env: NodeJS.ProcessEnv = process.env): string {
  const key = loadKey(keyVersion, env);
  try {
    const p = encrypted.split(".");
    if (p.length !== 4 || p[0] !== FORMAT) throw new Error("format");
    const nonce = Buffer.from(p[1], "base64url");
    const tag = Buffer.from(p[2], "base64url");
    if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES) throw new Error("format");
    const decipher = createDecipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(blobAad(purpose, parts, keyVersion));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.from(p[3], "base64url")), decipher.final()]).toString("utf8");
  } catch (e) {
    if (e instanceof PiiCryptoError) throw e;
    throw new PiiCryptoError("decrypt", "復号できません");
  }
}
