/**
 * 定時実行エンドポイントの認証(専用シークレットによるHMAC-SHA256)。
 *   署名対象: `${timestamp}.${rawBody}`  ヘッダー: x-talmo-timestamp(UNIX秒)/ x-talmo-signature(hex)
 * - 許容時刻差は±5分(古い署名の再送を拒否)。窓内の再送は、処理が冪等(一意キー・SKIP LOCKED)なので害がない。
 * - 比較は定数時間。シークレット未設定なら常に拒否(呼び出し側は503で「未設定」を返す)。
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const TIMESTAMP_HEADER = "x-talmo-timestamp";
export const SIGNATURE_HEADER = "x-talmo-signature";
const TOLERANCE_SEC = 300;

export function signScheduler(secret: string, timestamp: string, rawBody: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${rawBody}`, "utf8").digest("hex");
}

export function verifySchedulerSignature(a: { secret: string | null; timestamp: string | null; signature: string | null; rawBody: string; nowMs?: number }): boolean {
  if (!a.secret || !a.timestamp || !a.signature) return false;
  if (!/^\d{9,12}$/.test(a.timestamp) || !/^[0-9a-f]{64}$/.test(a.signature)) return false;
  const skew = Math.abs((a.nowMs ?? Date.now()) / 1000 - Number(a.timestamp));
  if (!(skew <= TOLERANCE_SEC)) return false;
  const expected = Buffer.from(signScheduler(a.secret, a.timestamp, a.rawBody), "hex");
  const given = Buffer.from(a.signature, "hex");
  return expected.length === given.length && timingSafeEqual(expected, given);
}
