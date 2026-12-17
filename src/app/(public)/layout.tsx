import Link from "next/link";
import { CONTACT_PHONE, CONTACT_PHONE_HREF } from "@/lib/contact";
import { OPERATOR_NAME } from "@/lib/legal/conditions";
import { LegalLinks } from "./legal/legal-links";

/** 未ログインでも見える公開ページの共通枠(白地・深緑・黒。注意だけ橙) */
export default function PublicLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <header className="border-b border-border">
        <div className="mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-2 px-4 py-3">
          <Link href="/pricing" className="text-lg font-bold tracking-wide text-primary">TALMO</Link>
          <nav aria-label="公開ページ" className="flex flex-wrap gap-4 text-sm">
            <Link href="/pricing" className="hover:text-primary hover:underline">料金</Link>
            <Link href="/legal/terms" className="hover:text-primary hover:underline">利用規約</Link>
            <Link href="/legal/privacy" className="hover:text-primary hover:underline">プライバシー</Link>
            <Link href="/legal/commercial-transactions" className="hover:text-primary hover:underline">特商法表示</Link>
            <Link href="/login" className="font-semibold text-primary hover:underline">ログイン</Link>
          </nav>
        </div>
      </header>
      <main id="main" className="mx-auto w-full max-w-3xl flex-1 px-4 py-8">{children}</main>
      <footer className="border-t border-border">
        <div className="mx-auto max-w-3xl space-y-2 px-4 py-4 text-sm text-muted-foreground">
          <LegalLinks />
          <p>運営: {OPERATOR_NAME}</p>
          お問い合わせ: <a href={CONTACT_PHONE_HREF} className="text-primary underline">{CONTACT_PHONE}</a>
        </div>
      </footer>
    </div>
  );
}
