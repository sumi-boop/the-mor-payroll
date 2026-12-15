import { redirect } from "next/navigation";
import { verifySession } from "@/lib/auth/dal";
import { homePathFor } from "@/lib/talmo/home";
import { AppNav } from "./app-nav";

export default async function AppLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await verifySession();
  // 旧給与アプリの画面は旧管理者だけ。TALMOの役割は各自の画面へ戻す
  if (session.role !== "admin") redirect(homePathFor(session.role));

  return (
    <div className="flex min-h-full flex-1 flex-col">
      <AppNav userName={session.name} />
      <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6">{children}</main>
      <footer className="border-t border-border bg-card px-4 py-3 text-center text-xs text-muted-foreground print:hidden">
        THE MOR 給与明細自動作成システム
      </footer>
    </div>
  );
}
