import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { decryptSession, SESSION_COOKIE_NAME } from "@/lib/auth/session";

// 認証不要のパス
// 料金・成功/キャンセル・規約・プライバシー・ヘルスチェックは未ログインでも見える。
// Webhookは Cookie ではなく Stripe 署名で認証する(route 側で raw body の署名を検証)。
const PUBLIC_PATHS = ["/login", "/pricing", "/billing/success", "/billing/cancel", "/legal/terms", "/legal/privacy", "/api/health", "/api/stripe/webhook"];

function isPublicPath(pathname: string) {
  return (
    PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(p + "/")) ||
    pathname.startsWith("/api/auth/login")
  );
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (isPublicPath(pathname)) {
    // パスワード変更後など、署名は有効でも認証情報が失効したCookieを持つ場合がある。
    // /login は常に表示可能にし、新しいログインでCookieを更新できるようにする。
    return NextResponse.next();
  }

  const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  const session = await decryptSession(token);

  if (!session) {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json({ error: "認証が必要です" }, { status: 401 });
    }

    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("next", pathname + request.nextUrl.search);
    return NextResponse.redirect(loginUrl);
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
