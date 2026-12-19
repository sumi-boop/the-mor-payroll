import { NextResponse } from "next/server";
import { deleteSession, getSessionFromCookies } from "@/lib/auth/session";
import { revokeCurrentTrustedDevice } from "@/lib/auth/trustedDevice";
import { isSameOriginRequest } from "@/lib/talmo/csrf";
import { recordAuditLog } from "@/lib/audit";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store, private" } as const;

/** ログアウト: 業務セッションを消し、この端末の「ログインを保持」も失効させる(他の端末のものは残る)。他サイトからの強制ログアウトは同一オリジン確認で止める */
export async function POST(request?: Request) {
  // Next.js は必ず request を渡す(省略は直接呼び出す試験だけ)
  if (request && !isSameOriginRequest(request.headers)) return NextResponse.json({ error: "この操作を行う権限がありません" }, { status: 403, headers: NO_STORE });
  const session = await getSessionFromCookies();
  // 端末保持の失効(DB)を先に確定する。失敗したら成功と見せない: 業務セッションもCookieも残し、もう一度ログアウトできるようにする
  try {
    await revokeCurrentTrustedDevice();
  } catch {
    console.error("trusted device revoke failed");
    return NextResponse.json({ error: "ログアウトを完了できませんでした。時間をおいて、もう一度ログアウトしてください" }, { status: 503, headers: NO_STORE });
  }
  await deleteSession();
  if (session) {
    await recordAuditLog({ userId: session.userId, action: "logout" });
  }
  return NextResponse.json({ ok: true }, { headers: NO_STORE });
}
