/**
 * 個人情報APIの簡易レート制限(利用者ごとの固定窓。メモリ内)。
 * 認証済みの利用者の誤操作・総当たり的な連打・CSVの連続出力を抑える小さな保護。複数インスタンスでは各インスタンスごとに数える
 * (全体の上限が必要になったら、共有ストアへ置き換える。残リスクとして docs に記載)。
 */
import { HttpError } from "./httpError";

type Bucket = { start: number; count: number };
const buckets = new Map<string, Bucket>();
const MAX_KEYS = 20_000;

export function checkRateLimit(userId: string, name: string, max: number, windowMs = 60_000, now = Date.now()): void {
  const key = `${name}:${userId}`;
  const b = buckets.get(key);
  if (!b || now - b.start >= windowMs) {
    if (buckets.size >= MAX_KEYS) {
      for (const [k, v] of buckets) if (now - v.start >= windowMs) buckets.delete(k);
      // それでも満杯なら、古い順(Mapは挿入順)に1割を捨てる。全消去すると、キーを大量に作るだけで他人の制限が解除されてしまう
      if (buckets.size >= MAX_KEYS) {
        let drop = Math.ceil(MAX_KEYS / 10);
        for (const k of buckets.keys()) {
          if (drop-- <= 0) break;
          buckets.delete(k);
        }
      }
    }
    buckets.set(key, { start: now, count: 1 });
    return;
  }
  b.count += 1;
  if (b.count > max) {
    const wait = Math.max(1, Math.ceil((b.start + windowMs - now) / 1000));
    throw new HttpError(429, `操作が多すぎます。${wait}秒ほど待ってからもう一度お試しください`);
  }
}

export function resetRateLimits() {
  buckets.clear();
}
