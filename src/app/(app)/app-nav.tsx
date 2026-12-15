"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { KeyRound, Menu, X } from "lucide-react";
import { useState } from "react";
import { cn } from "@/lib/utils";
import { LogoutButton } from "./logout-button";

const NAV_ITEMS = [
  { href: "/dashboard", label: "ダッシュボード" },
  { href: "/import", label: "CSV取込" },
  { href: "/salaried", label: "正社員給与入力" },
  { href: "/deductions", label: "月別控除設定" },
  { href: "/payroll", label: "給与計算確認" },
  { href: "/payroll/transfer-list", label: "振込先一覧" },
  { href: "/employees", label: "従業員マスタ" },
  { href: "/history", label: "履歴" },
];

function isCurrent(pathname: string, href: string) {
  if (href === "/payroll") return pathname === href;
  return pathname === href || pathname.startsWith(`${href}/`);
}

export function AppNav({ userName }: { userName: string }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);

  return (
    <header className="bg-navy text-navy-foreground print:hidden">
      <div className="mx-auto flex max-w-7xl items-center justify-between gap-3 px-4 py-3">
        <Link href="/dashboard" className="min-w-0 font-bold tracking-wide" onClick={() => setOpen(false)}>
          <span className="text-lg">THE MOR</span>
          <span className="ml-2 hidden text-xs font-normal opacity-80 sm:inline">
            給与明細自動作成システム
          </span>
        </Link>
        <div className="hidden items-center gap-4 text-sm md:flex">
          <span className="opacity-90">{userName} さん</span>
          <Link href="/account/password" className="inline-flex items-center gap-1 text-xs text-white/90 hover:underline">
            <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
            パスワード変更
          </Link>
          <LogoutButton />
        </div>
        <button
          type="button"
          className="inline-flex h-10 w-10 items-center justify-center rounded-md border border-white/20 md:hidden"
          aria-label={open ? "メニューを閉じる" : "メニューを開く"}
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? <X aria-hidden="true" /> : <Menu aria-hidden="true" />}
        </button>
      </div>
      <nav className={cn("border-t border-white/10", open ? "block" : "hidden md:block")} aria-label="メインナビゲーション">
        <div className="mx-auto grid max-w-7xl grid-cols-1 gap-1 px-3 py-2 md:flex md:flex-wrap md:px-2 md:py-0">
          {NAV_ITEMS.map((item) => {
            const current = isCurrent(pathname, item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                aria-current={current ? "page" : undefined}
                onClick={() => setOpen(false)}
                className={cn(
                  "rounded-md px-3 py-2.5 text-sm text-navy-foreground/90 transition-colors md:rounded-b-none md:py-2",
                  current ? "bg-white/20 font-semibold text-white" : "hover:bg-white/10"
                )}
              >
                {item.label}
              </Link>
            );
          })}
          <div className="mt-2 grid gap-3 border-t border-white/10 pt-3 text-sm md:hidden">
            <span className="opacity-90">{userName} さん</span>
            <div className="flex items-center justify-between gap-2">
              <Link href="/account/password" onClick={() => setOpen(false)} className="inline-flex items-center gap-1 text-xs text-white/90 hover:underline">
                <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                パスワード変更
              </Link>
              <LogoutButton />
            </div>
          </div>
        </div>
      </nav>
    </header>
  );
}
