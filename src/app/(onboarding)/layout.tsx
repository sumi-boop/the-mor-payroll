import type { Metadata } from "next";

// 秘密のリンクを開く公開ページ: 検索に載せない・保存させない・Refererを出さない
export const metadata: Metadata = {
  title: "TALMO",
  robots: { index: false, follow: false, noarchive: true, nocache: true },
  referrer: "no-referrer",
};
export const dynamic = "force-dynamic";

export default function OnboardingLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <header className="border-b border-border">
        <div className="mx-auto flex max-w-md items-center px-4 py-3">
          <span className="text-lg font-bold tracking-wide text-primary">TALMO</span>
          <span className="ml-2 text-xs text-muted-foreground">アカウント</span>
        </div>
      </header>
      <main id="main" className="mx-auto w-full max-w-md flex-1 px-4 py-6">{children}</main>
      <footer className="border-t border-border px-4 py-3 text-center text-xs text-muted-foreground">
        このページのリンクは他の人に共有しないでください
      </footer>
    </div>
  );
}
