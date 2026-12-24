import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { decryptSession, SESSION_COOKIE_NAME } from "@/lib/auth/session";
import { PERSONAL_API_PREFIXES, PERSONAL_PAGE_PATHS } from "@/lib/talmo/personalPaths";

// 認証不要のパス
// 料金・成功/キャンセル・規約・プライバシー・ヘルスチェックは未ログインでも見える。
// Webhookは Cookie ではなく Stripe 署名で認証する(route 側で raw body の署名を検証)。
// 招待登録・パスワード再設定の画面とAPIは未ログインで使う(トークンの所持だけが資格。URLのフラグメントで運び、APIへは本文で渡す)。
// 定時実行(/api/internal/scheduler)は Cookie ではなく専用シークレットのHMAC署名で認証する(route 側で検証)。
const PUBLIC_PATHS = [
  "/login", "/pricing", "/billing/success", "/billing/cancel", "/legal/terms", "/legal/privacy", "/legal/commercial-transactions", "/api/health", "/api/stripe/webhook",
  "/invite", "/forgot-password", "/reset-password", "/api/auth/invitation",
  // メールアドレス確認の画面(ページの外枠だけ。秘密はフラグメントに置かれ、確認のAPI(/api/auth/recovery-email)は通常のログイン必須。ログインしていない人にも「同じアカウントでログインして開き直す」案内を出すため公開)
  "/confirm-recovery-email", "/api/auth/password-reset", "/api/internal/scheduler",
  // 従業員の「この端末でログインを保持」の復旧。資格は専用Cookie(DB関数が検証)。業務セッションが無い状態で呼ぶ
  "/api/auth/device",
  // 店舗の共用端末のQR表示。Cookieではなく「表示専用トークン」(URLのフラグメントで受け、本文でAPIへ渡す)だけで動く。QRの発行以外はできない
  "/punch-display", "/api/punch-display",
  // ホーム画面追加用のmanifestとアイコン(固定の画像だけ。個人情報・業務データは含まない)
  "/manifest.webmanifest", "/pwa-icon",
];

// 2FA未完了(tf=false)のセッションが使えるパス: 2FAの検証・設定の画面とAPI、ログアウトだけ。業務のページ・APIは proxy で止める(最終判定は dal.ts がDBの現在値で行う)
const TWO_FACTOR_PATHS = ["/login/two-factor", "/account/two-factor", "/api/auth/two-factor", "/api/auth/logout"];

function isTwoFactorPath(pathname: string) {
  return TWO_FACTOR_PATHS.some((p) => pathname === p || pathname.startsWith(p + "/"));
}

function isPublicPath(pathname: string) {
  return (
    // 共有リンク用の固定の案内ページ(業務データなし)。このパスそのものだけを公開し、配下は公開しない
    pathname === "/staff" ||
    PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(p + "/")) ||
    pathname.startsWith("/api/auth/login")
  );
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // /login/two-factor は「公開」ではなくセッションが要る(下で処理)。ここで /login の前方一致から外す
  if (pathname === "/login/two-factor" || pathname.startsWith("/login/two-factor/")) return gate(request, pathname);

  if (isPublicPath(pathname)) {
    // パスワード変更後など、署名は有効でも認証情報が失効したCookieを持つ場合がある。
    // /login は常に表示可能にし、新しいログインでCookieを更新できるようにする。
    return NextResponse.next();
  }

  return gate(request, pathname);
}

async function gate(request: NextRequest, pathname: string) {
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

  // 個人セッション(「従業員としてログイン」)は、個人の画面と業務API・ログアウト以外に進めない(署名済みCookieの scope で判定。最終判定は dal.ts と業務APIの入口)
  if (session.scope === "personal") {
    const under = (p: string) => pathname === p || pathname.startsWith(p + "/");
    if (pathname.startsWith("/api/")) {
      if (!PERSONAL_API_PREFIXES.some(under)) return NextResponse.json({ error: "この操作を行う権限がありません" }, { status: 403 });
    } else if (!PERSONAL_PAGE_PATHS.some(under)) {
      return NextResponse.redirect(new URL("/talmo/employee", request.url));
    }
    return NextResponse.next();
  }

  // 2FA未完了のセッションは、検証・設定の画面とAPI以外に進めない(署名済みCookieの tf=false で判定。DBの状態確認は dal.ts)
  if (!session.tf && !isTwoFactorPath(pathname)) {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json({ error: "2段階認証が必要です。パスキーまたは認証アプリのコードで確認してください", code: "two_factor_required" }, { status: 403 });
    }
    return NextResponse.redirect(new URL("/login/two-factor", request.url));
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
