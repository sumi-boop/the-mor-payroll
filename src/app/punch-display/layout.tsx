import type { Metadata } from "next";

// 店舗の共用端末の表示ページ: 検索に載せない・保存させない・Refererを出さない
export const metadata: Metadata = {
  title: "TALMO 打刻QR",
  robots: { index: false, follow: false, noarchive: true, nocache: true },
  referrer: "no-referrer",
};
export const dynamic = "force-dynamic";

export default function PunchDisplayLayout({ children }: { children: React.ReactNode }) {
  return <div className="flex min-h-screen flex-col bg-background text-foreground">{children}</div>;
}
