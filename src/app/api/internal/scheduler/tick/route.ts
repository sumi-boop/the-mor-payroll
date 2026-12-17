import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { schedulerSecret } from "@/lib/notify/config";
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, verifySchedulerSignature } from "@/lib/notify/schedulerAuth";
import { runSchedulerTick } from "@/lib/notify/scheduler";
import { checkRateLimit } from "@/lib/talmo/rateLimit";
import { BODY_LIMITS, BodyLimitError, readTextBody } from "@/lib/http/bodyLimit";

export const dynamic = "force-dynamic";

const H = { "Cache-Control": "no-store, private", "X-Robots-Tag": "noindex, nofollow", "X-Content-Type-Options": "nosniff" } as const;

/**
 * 定時実行(外部cronから呼ぶ。5〜15分間隔を想定)。HMAC(専用シークレット)で認証する。
 * 提出締切の通知の作成 → メール送信 → 保持期間を過ぎた通知の削除 → 最終実行の記録。多重実行しても通知は1件(一意キー・SKIP LOCKED)。
 */
export async function POST(request: Request) {
  const secret = schedulerSecret();
  if (!secret) return NextResponse.json({ error: "定時実行が未設定です(TALMO_SCHEDULER_SECRET)" }, { status: 503, headers: H });
  let raw: string;
  try {
    raw = await readTextBody(request, BODY_LIMITS.scheduler);
  } catch (e) {
    if (e instanceof BodyLimitError) return NextResponse.json({ error: e.message }, { status: 413, headers: H });
    return NextResponse.json({ error: "認証が必要です" }, { status: 401, headers: H });
  }
  if (!verifySchedulerSignature({ secret, timestamp: request.headers.get(TIMESTAMP_HEADER), signature: request.headers.get(SIGNATURE_HEADER), rawBody: raw })) {
    return NextResponse.json({ error: "認証が必要です" }, { status: 401, headers: H });
  }
  try {
    checkRateLimit("scheduler", "scheduler-tick", 30);
    return NextResponse.json({ ok: true, ...(await runSchedulerTick(prisma)) }, { headers: H });
  } catch {
    return NextResponse.json({ error: "処理に失敗しました" }, { status: 500, headers: H });
  }
}
