#!/usr/bin/env node
/**
 * 定時実行エンドポイントへ署名付きで POST する(外部cron・Render Cron Job から 5〜15分間隔で実行)。
 * 必要な環境変数: TALMO_PUBLIC_BASE_URL(https の公開URL) / TALMO_SCHEDULER_SECRET(32文字以上)
 * 署名: HMAC-SHA256(secret, `${unix秒}.${本文}`)。シークレット・応答の中身は出力しない(件数だけ)。
 */
import { createHmac } from "node:crypto";

const base = (process.env.TALMO_PUBLIC_BASE_URL ?? "").replace(/\/+$/, "");
const secret = process.env.TALMO_SCHEDULER_SECRET ?? "";
if (!/^https:\/\/[^/\s]+$/.test(base) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base)) {
  console.error("TALMO_PUBLIC_BASE_URL が未設定または不正です");
  process.exit(2);
}
if (secret.length < 32) {
  console.error("TALMO_SCHEDULER_SECRET が未設定または短すぎます(32文字以上)");
  process.exit(2);
}
const body = "{}";
const ts = String(Math.floor(Date.now() / 1000));
const signature = createHmac("sha256", secret).update(`${ts}.${body}`, "utf8").digest("hex");
const res = await fetch(`${base}/api/internal/scheduler/tick`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-talmo-timestamp": ts, "x-talmo-signature": signature },
  body,
  signal: AbortSignal.timeout(60_000),
});
const j = await res.json().catch(() => ({}));
if (!res.ok) {
  console.error(`tick failed: HTTP ${res.status}`);
  process.exit(1);
}
console.log(`tick ok: reminders=${j.deadlines?.reminders ?? 0} closed=${j.deadlines?.closed ?? 0} sent=${j.dispatch?.sent ?? 0} blocked=${j.dispatch?.blocked ?? 0} failed=${j.dispatch?.failed ?? 0}`);
