import { redirect } from "next/navigation";
import type { Metadata } from "next";
import { verifyPartialSession } from "@/lib/auth/dal";
import { requiresTwoFactor } from "@/lib/auth/twoFactorPolicy";
import { homePathFor } from "@/lib/talmo/home";
import { LogoutButton } from "@/app/(app)/logout-button";
import { TwoFactorManager } from "./two-factor-manager";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "セキュリティ設定 | TALMO", robots: { index: false, follow: false } };

export default async function TwoFactorSettingsPage() {
  const v = await verifyPartialSession();
  if (v.state === "verify_required") redirect("/login/two-factor");
  if (v.session.role === "admin") redirect(homePathFor(v.session.role)); // 旧給与アプリの管理者は対象外
  const required = requiresTwoFactor(v.session.role);
  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <header className="border-b border-border bg-card">
        <div className="mx-auto flex max-w-xl items-center justify-between px-4 py-3">
          <div>
            <span className="text-lg font-bold tracking-wide text-primary">TALMO</span>
            <span className="ml-2 text-xs text-muted-foreground">セキュリティ設定</span>
          </div>
          <LogoutButton />
        </div>
      </header>
      <main id="main" className="mx-auto w-full max-w-xl flex-1 px-4 py-5">
        <TwoFactorManager required={required} setupRequired={v.state === "setup_required"} homePath={homePathFor(v.session.role)} />
      </main>
    </div>
  );
}
