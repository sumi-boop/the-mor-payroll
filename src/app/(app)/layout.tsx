import { verifySession } from "@/lib/auth/dal";
import { AppNav } from "./app-nav";

export default async function AppLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await verifySession();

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
