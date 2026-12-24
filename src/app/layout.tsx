import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { parsePublicBaseUrl } from "@/lib/billing/config";
import "./globals.css";

const notoSansJP = localFont({
  src: [
    {
      path: "../../assets/fonts/NotoSansJP-Regular.ttf",
      weight: "400",
      style: "normal",
    },
    {
      path: "../../assets/fonts/NotoSansJP-Bold.ttf",
      weight: "700",
      style: "normal",
    },
  ],
  variable: "--font-noto-sans-jp",
  display: "swap",
});

// LINEなどのリンクプレビュー(Open Graph)。og:url は指定しない(共有されたパスのまま開かせる)。
// 画像は絶対URLが要るので、公開origin(TALMO_PUBLIC_BASE_URL)が使えるときだけ付ける。
const publicOrigin = parsePublicBaseUrl(process.env.TALMO_PUBLIC_BASE_URL);

export const metadata: Metadata = {
  metadataBase: publicOrigin ? new URL(publicOrigin) : undefined,
  openGraph: {
    type: "website",
    siteName: "TALMO",
    locale: "ja_JP",
    title: "TALMO シフト・勤怠・給与",
    description: "シフトの確認・希望提出・打刻・給与明細をひとつに。",
    images: publicOrigin ? [{ url: "/pwa-icon/512", width: 512, height: 512, type: "image/png", alt: "TALMO" }] : undefined,
  },
  title: "TALMO 給与明細作成システム",
  description: "TALMO 給与明細自動作成Webアプリ",
  applicationName: "TALMO",
  // iPhoneの「ホーム画面に追加」でアプリ風に開く(manifest は src/app/manifest.ts が自動で配信・リンクされる)
  appleWebApp: { capable: true, title: "TALMO", statusBarStyle: "default" },
  icons: { icon: [{ url: "/pwa-icon/192", sizes: "192x192", type: "image/png" }], apple: [{ url: "/pwa-icon/180", sizes: "180x180", type: "image/png" }] },
  formatDetection: { telephone: false },
};

// safe-area(ノッチ・ホームバー)まで描画し、下部ナビ側で余白を取る。拡大は禁止しない(読みやすさ)
export const viewport: Viewport = { width: "device-width", initialScale: 1, viewportFit: "cover", themeColor: "#ffffff" };

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="ja" className={`${notoSansJP.variable} h-full antialiased`}>
      <body className="min-h-full flex flex-col bg-background text-foreground">
        {children}
      </body>
    </html>
  );
}
