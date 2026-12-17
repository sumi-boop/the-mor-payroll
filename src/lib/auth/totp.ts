/**
 * TOTP(RFC 6238 / HOTP RFC 4226)。Node標準 crypto だけを使い、外部の2FAライブラリには依存しない。
 *
 * - 方式: HMAC-SHA1・6桁・30秒。Google Authenticator / Microsoft Authenticator / 1Password / Authy 等の標準アプリと互換。
 * - 時計ずれは前後1 step(±30秒)だけ許す。どの step で一致したかを返す(呼び出し側がリプレイ防止に使う)。
 * - コード比較は定数時間。3つの候補 step を常にすべて計算する(一致した位置で処理時間が変わらない)。
 * - 秘密・コードはエラー文・ログに含めない(この層は文字列を返すだけで、出力しない)。
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const TOTP_PERIOD_SEC = 30;
export const TOTP_DIGITS = 6;
export const TOTP_SKEW_STEPS = 1;
export const TOTP_ISSUER = "TALMO";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buf: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  const clean = text.replace(/[\s-]/g, "").replace(/=+$/, "").toUpperCase();
  if (!/^[A-Z2-7]*$/.test(clean)) throw new Error("invalid base32");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** 160 bit(20 byte)の乱数。RFC 4226 の推奨長 */
export function generateTotpSecret(): Buffer {
  return randomBytes(20);
}

/** HOTP(RFC 4226)。counter は 0 以上の整数 */
export function hotp(secret: Uint8Array, counter: number, digits = TOTP_DIGITS, algorithm: "sha1" | "sha256" | "sha512" = "sha1"): string {
  if (!Number.isSafeInteger(counter) || counter < 0) throw new RangeError("counter");
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac(algorithm, secret).update(msg).digest();
  const offset = h[h.length - 1] & 0x0f;
  const bin = ((h[offset] & 0x7f) << 24) | (h[offset + 1] << 16) | (h[offset + 2] << 8) | h[offset + 3];
  return String(bin % 10 ** digits).padStart(digits, "0");
}

export const totpStep = (nowMs: number): number => Math.floor(nowMs / 1000 / TOTP_PERIOD_SEC);

export function totp(secret: Uint8Array, nowMs: number, digits = TOTP_DIGITS, algorithm: "sha1" | "sha256" | "sha512" = "sha1"): string {
  return hotp(secret, totpStep(nowMs), digits, algorithm);
}

/** 利用者の入力を整える(空白・ハイフンを除く)。6桁の数字でなければ null */
export function normalizeTotpInput(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.normalize("NFKC").replace(/[\s-]/g, "");
  return /^\d{6}$/.test(s) ? s : null;
}

/**
 * コードを検証し、一致した time step を返す(不一致は null)。前後 TOTP_SKEW_STEPS step を許す。
 * 同じ step の再利用拒否(リプレイ防止)は呼び出し側(DB)で行う。
 */
export function verifyTotp(secret: Uint8Array, rawCode: unknown, nowMs: number): number | null {
  const code = normalizeTotpInput(rawCode);
  const expectBuf = Buffer.from(code ?? "000000", "utf8");
  const current = totpStep(nowMs);
  let matched: number | null = null;
  for (let d = -TOTP_SKEW_STEPS; d <= TOTP_SKEW_STEPS; d++) {
    const step = current + d;
    if (step < 0) continue;
    const candidate = Buffer.from(hotp(secret, step), "utf8");
    const same = timingSafeEqual(candidate, expectBuf);
    if (same && code !== null) matched = step;
  }
  return matched;
}

/**
 * otpauth URI(認証アプリ・QR用)。issuer は TALMO。アカウント表示(label)には個人情報(氏名・メール・ログインID)を載せない。
 */
export function otpauthUri(secretBase32: string, accountLabel: string): string {
  if (!/^[A-Z2-7]+$/.test(secretBase32)) throw new Error("invalid secret");
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(accountLabel)) throw new Error("invalid label");
  const params = new URLSearchParams({ secret: secretBase32, issuer: TOTP_ISSUER, algorithm: "SHA1", digits: String(TOTP_DIGITS), period: String(TOTP_PERIOD_SEC) });
  return `otpauth://totp/${encodeURIComponent(TOTP_ISSUER)}:${encodeURIComponent(accountLabel)}?${params.toString()}`;
}

/** 認証アプリに表示される識別子。氏名・メール・ログインIDを使わず、役割+利用者IDから作る短い仮名 */
export function accountLabelFor(role: string, userId: string): string {
  const short = createHmac("sha256", "talmo-totp-label").update(userId).digest("hex").slice(0, 6);
  return `${role === "payroll" ? "payroll" : role === "manager" ? "manager" : "staff"}-${short}`;
}
