import type { NextConfig } from "next";

const isProd = process.env.NODE_ENV === "production";

// CSP: Next.js の描画が使うインラインのスクリプト/スタイルは許可し(nonce方式は動的描画が前提のため今回は未採用)、
// 外部への接続・フレーム埋め込み・フォーム送信先・<base>・<object> を自分のオリジンに限る。開発時だけ eval を許す(HMR)。
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isProd ? "" : " 'unsafe-eval'"}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "base-uri 'self'",
  "object-src 'none'",
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()" },
  // HSTS は本番(HTTPS)だけ。開発のhttp://localhostに付けるとブラウザが固定されてしまう
  ...(isProd ? [{ key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" }] : []),
];

// 開発サーバー(next dev)を実機のスマートフォンから開く試験用: 明示した端末のホスト名/IPだけを開発用リソースの取得元として許す。
// 本番(NODE_ENV=production)では無視される(許可なし)。未設定なら従来どおり。HTTPS要件・Cookieのsecure属性・CSPは変更しない。
// 例: TALMO_DEV_ALLOWED_ORIGINS=192.168.0.10  (実機確認の手順は docs/TALMO_QR_PUNCH.md)
const devOrigins = isProd
  ? []
  : (process.env.TALMO_DEV_ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter((s) => /^[A-Za-z0-9.\-*]+$/.test(s));

const nextConfig: NextConfig = {
  // 開発時の画面左下の「N」(Next.jsの開発インジケーター)を出さない(下部ナビと重なるため)
  devIndicators: false,
  ...(devOrigins.length > 0 ? { allowedDevOrigins: devOrigins } : {}),
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      // 招待・パスワード再設定の公開ページとAPI: 保存させない・検索に載せない(秘密のリンクを開くページ)。Referrer-Policy は全体の no-referrer
      ...["/invite", "/forgot-password", "/reset-password", "/confirm-recovery-email", "/punch-display", "/api/auth/:path*", "/api/internal/:path*"].map((source) => ({
        source,
        headers: [
          { key: "Cache-Control", value: "no-store, private" },
          { key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" },
        ],
      })),
      // 個人情報・給与を扱う画面とAPIは、ブラウザ・CDN・プロキシに保存させない
      { source: "/talmo/:path*", headers: [{ key: "Cache-Control", value: "no-store, private" }] },
      { source: "/api/:path*", headers: [{ key: "Cache-Control", value: "no-store, private" }] },
    ];
  },
};

export default nextConfig;
