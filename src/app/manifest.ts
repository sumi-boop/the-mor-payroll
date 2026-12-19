import type { MetadataRoute } from "next";

/**
 * ホーム画面に追加したときのアプリ風表示(standalone)。
 * - 認証・給与・口座・打刻のページやAPIをキャッシュするサービスワーカーは使わない(オフラインでは何も保存・打刻しない)。
 * - start_url は従業員メニュー。未ログインならログイン画面へ、ログイン後に戻る(既存の next 付きリダイレクト)。
 * - 公開URL・課金には関与しない。
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "TALMO",
    short_name: "TALMO",
    description: "シフトの確認・希望提出・QR打刻のための個人ページ",
    lang: "ja",
    start_url: "/talmo/employee",
    scope: "/",
    display: "standalone",
    orientation: "portrait",
    background_color: "#ffffff",
    theme_color: "#ffffff",
    icons: [
      { src: "/pwa-icon/192", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/pwa-icon/512", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/pwa-icon/512?maskable=1", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
