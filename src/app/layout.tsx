import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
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

export const metadata: Metadata = {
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
