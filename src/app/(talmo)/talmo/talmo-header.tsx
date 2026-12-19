"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { LogoutButton } from "@/app/(app)/logout-button";

const LINKS: Record<string, { href: string; label: string }[]> = {
  employee: [{ href: "/talmo/employee", label: "個人ページ" }],
  manager: [
    { href: "/talmo/manager", label: "店長メニュー" },
    { href: "/talmo/employee", label: "自分の打刻・申請" },
  ],
  payroll: [{ href: "/talmo/payroll", label: "給与メニュー" }],
};

/** お知らせの未読件数(30秒ごと・画面移動時・既読化の通知で更新)。0件のときは数を出さない */
function useUnreadCount(pathname: string) {
  const [n, setN] = useState(0);
  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/talmo/notifications/unread-count");
      if (res.ok) setN(((await res.json()) as { unreadCount: number }).unreadCount);
    } catch {
      /* 通信失敗時は前の値のまま */
    }
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
    const t = setInterval(() => { if (document.visibilityState === "visible") void refresh(); }, 30_000);
    window.addEventListener("talmo:notifications-changed", refresh);
    return () => { clearInterval(t); window.removeEventListener("talmo:notifications-changed", refresh); };
  }, [refresh, pathname]);
  return n;
}

export function TalmoHeader({ userName, role, roleLabel }: { userName: string; role: string; roleLabel: string }) {
  const pathname = usePathname();
  const unread = useUnreadCount(pathname);
  return (
    <header className="border-b border-border bg-card pt-[env(safe-area-inset-top)] text-foreground">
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
          <Link
            href="/account/two-factor"
            className="ml-auto border-b-2 border-transparent px-3 py-2 text-sm hover:text-primary"
          >
            セキュリティ設定
          </Link>
          <Link
            href="/talmo/notifications"
            aria-current={pathname === "/talmo/notifications" ? "page" : undefined}
            className={cn("flex items-center gap-1 border-b-2 px-3 py-2 text-sm", pathname === "/talmo/notifications" ? "border-primary font-semibold text-primary" : "border-transparent hover:text-primary")}
          >
            お知らせ
            {unread > 0 && <span className="rounded-sm bg-accent px-1.5 text-xs font-bold text-accent-foreground" aria-label={`未読${unread}件`}>{unread > 99 ? "99+" : unread}</span>}
          </Link>
        </div>
      </nav>
    </header>
  );
}
