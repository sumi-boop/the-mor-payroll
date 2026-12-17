"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";
import { LogoutButton } from "@/app/(app)/logout-button";

const LINKS: Record<string, { href: string; label: string }[]> = {
  employee: [{ href: "/talmo/employee", label: "従業員メニュー" }],
  manager: [
    { href: "/talmo/manager", label: "店長メニュー" },
    { href: "/talmo/employee", label: "自分の打刻・申請" },
  ],
  payroll: [{ href: "/talmo/payroll", label: "給与メニュー" }],
};

export function TalmoHeader({ userName, role, roleLabel }: { userName: string; role: string; roleLabel: string }) {
  const pathname = usePathname();
  return (
    <header className="border-b border-border bg-card text-foreground">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded focus:border focus:border-border focus:bg-card focus:px-3 focus:py-2 focus:text-primary">
        本文へ移動
      </a>
      <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-2 px-3 py-2 sm:px-4">
        <div className="min-w-0">
          <span className="text-lg font-bold tracking-wide text-primary">TALMO</span>
          <span className="ml-2 text-xs text-muted-foreground">{roleLabel}</span>
        </div>
        <div className="flex items-center gap-2 text-sm">
          <span className="max-w-[9rem] truncate" title={userName}>{userName}</span>
          <LogoutButton />
        </div>
      </div>
      <nav aria-label="メニュー">
        <div className="mx-auto flex max-w-5xl flex-wrap gap-1 px-2 py-1">
          {(LINKS[role] ?? []).map((l) => (
            <Link
              key={l.href}
              href={l.href}
              aria-current={pathname === l.href ? "page" : undefined}
              className={cn("border-b-2 px-3 py-2 text-sm", pathname === l.href ? "border-primary font-semibold text-primary" : "border-transparent hover:text-primary")}
            >
              {l.label}
            </Link>
          ))}
        </div>
      </nav>
    </header>
  );
}
