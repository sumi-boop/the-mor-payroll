import "server-only";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { getOptionalSession } from "@/lib/auth/dal";
import { type Actor, HttpError, loadActor } from "@/lib/talmo/authz";
import { isSameOriginRequest } from "@/lib/talmo/csrf";

export const PRIVATE_HEADERS = { "Cache-Control": "no-store, private", "X-Content-Type-Options": "nosniff" } as const;

/** ログイン済みの利用者の Actor(DBから引いた範囲)で fn を実行する。例外は固定の文言に変換し、中身はログに出さない */
export async function withActor(request: NextRequest, fn: (actor: Actor) => Promise<unknown>, opts: { mutating: boolean }) {
  try {
    if (opts.mutating && !isSameOriginRequest(request.headers)) {
      return NextResponse.json({ error: "この操作を行う権限がありません" }, { status: 403, headers: PRIVATE_HEADERS });
    }
    const session = await getOptionalSession();
    if (!session) return NextResponse.json({ error: "認証が必要です" }, { status: 401, headers: PRIVATE_HEADERS });
    const actor = await loadActor(prisma, session.userId);
    return NextResponse.json(await fn(actor), { headers: PRIVATE_HEADERS });
  } catch (e) {
    if (e instanceof HttpError) return NextResponse.json({ error: e.message }, { status: e.status, headers: PRIVATE_HEADERS });
    console.error("billing api error:", e instanceof Error ? e.name : "unknown");
    return NextResponse.json({ error: "処理に失敗しました。時間をおいて再度お試しください" }, { status: 500, headers: PRIVATE_HEADERS });
  }
}
