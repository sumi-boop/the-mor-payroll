"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Bell, ShieldCheck } from "lucide-react";
import { cn } from "@/lib/utils";
import { LogoutButton } from "@/app/(app)/logout-button";
import { homePathFor } from "@/lib/talmo/home";

const LINKS: Record<string, { href: string; label: string }[]> = {
  employee: [{ href: "/talmo/employee", label: "個人ページ" }],
  manager: [
    { href: "/talmo/manager", label: "店舗管理" },
    { href: "/talmo/employee", label: "自分の打刻・申請" },
  ],
  payroll: [{ href: "/talmo/payroll", label: "給与管理" }],
};

/** 給与管理の明示付与がある店長にだけ、共通ナビへ足す(給与担当と同じ画面) */
const PAYROLL_LINK = { href: "/talmo/payroll", label: "給与管理" };

const MOBILE_LABELS: Record<string, string> = { "/talmo/employee": "打刻・申請" };

/** お知らせの未読件数(30秒ごと・画面移動時・既読化の通知で更新)。0件のときは数を出さない */
function useUnreadCount(pathname: string, enabled = true) {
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
    if (!enabled) return; // 個人セッションではお知らせを使わない(APIも許可していない)
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
    const t = setInterval(() => { if (document.visibilityState === "visible") void refresh(); }, 30_000);
    window.addEventListener("talmo:notifications-changed", refresh);
    return () => { clearInterval(t); window.removeEventListener("talmo:notifications-changed", refresh); };
  }, [refresh, pathname, enabled]);
  return n;
}

export function TalmoHeader({ userName, role, roleLabel, payrollAccess = false, personal = false }: { userName: string; role: string; roleLabel: string; payrollAccess?: boolean; personal?: boolean }) {
  const pathname = usePathname();
  const unread = useUnreadCount(pathname, !personal);
  const employeeHome = role === "employee" && pathname === "/talmo/employee" && !personal;
  // 店舗管理画面のみ、スマホ幅でナビを短い表記+アイコンにして全リンクを収める(md以上は従来表示)
  const managerCompact = role === "manager" && pathname === "/talmo/manager";
  return (
    <header className="border-b border-talmo-divider bg-card pt-[env(safe-area-inset-top)] text-foreground">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded focus:border focus:border-border focus:bg-card focus:px-3 focus:py-2 focus:text-primary">
        本文へ移動
      </a>
      <div className="mx-auto flex min-h-14 max-w-6xl items-center justify-between gap-2 px-4 sm:px-8 lg:group-has-[.talmo-sidebar]/talmo:max-w-none">
        <div className="flex min-w-0 items-center gap-2">
          <Link href={homePathFor(role)} className="inline-flex min-h-11 shrink-0 items-center text-xl font-bold tracking-tight text-primary">TALMO</Link>
          <span className={cn("shrink-0 text-xs text-muted-foreground", employeeHome && "hidden md:inline")}>{roleLabel}</span>
        </div>
        <div className="flex min-w-0 items-center justify-end gap-2 text-sm">
          <span className="min-w-0 max-w-[9rem] truncate" title={userName}>{userName}</span>
          {employeeHome && (
            <Link href="/talmo/notifications" aria-label={unread > 0 ? `お知らせ、未読${unread}件` : "お知らせ"} className="relative grid min-h-11 min-w-11 shrink-0 place-items-center text-primary md:hidden">
              <Bell className="size-5" strokeWidth={1.75} aria-hidden="true" />
              {unread > 0 && <span className="absolute top-2.5 right-2.5 size-2 rounded-full bg-accent" aria-hidden="true" />}
            </Link>
          )}
          {personal && <Link href="/login" className="inline-flex min-h-11 shrink-0 items-center text-xs text-primary underline">通常のログインに切り替え</Link>}
          <div className={cn("shrink-0", employeeHome && "hidden md:block")}><LogoutButton /></div>
        </div>
      </div>
      <nav aria-label="メニュー" className={employeeHome ? "hidden md:block" : undefined}>
        <div className="mx-auto flex max-w-6xl gap-1 overflow-x-auto px-2 sm:px-6 lg:group-has-[.talmo-sidebar]/talmo:max-w-none">
          {[...(LINKS[role] ?? []), ...(role === "manager" && !personal && payrollAccess ? [PAYROLL_LINK] : [])].map((l) => (
            <Link
              key={l.href}
              href={l.href}
              aria-label={managerCompact ? l.label : undefined}
              aria-current={pathname === l.href ? "page" : undefined}
              className={cn("inline-flex min-h-11 shrink-0 items-center border-b-2 px-3 py-2 text-sm", pathname === l.href ? "border-primary font-semibold text-primary" : "border-transparent hover:text-primary")}
            >
              {managerCompact ? (
                <>
                  <span aria-hidden="true" className="md:hidden">{MOBILE_LABELS[l.href] ?? l.label}</span>
                  <span aria-hidden="true" className="hidden md:inline">{l.label}</span>
                </>
              ) : l.label}
            </Link>
          ))}
          {!personal && <Link
            href="/account/two-factor"
            aria-label={managerCompact ? "セキュリティ設定" : undefined}
            className={cn("ml-auto inline-flex min-h-11 shrink-0 items-center border-b-2 border-transparent px-3 py-2 text-sm hover:text-primary", managerCompact && "min-w-11 justify-center px-2 md:px-3")}
          >
            {managerCompact ? (
              <>
                <ShieldCheck className="size-5 md:hidden" strokeWidth={1.75} aria-hidden="true" />
                <span aria-hidden="true" className="hidden md:inline">セキュリティ設定</span>
              </>
            ) : "セキュリティ設定"}
          </Link>}
          {!personal && <Link
            href="/talmo/notifications"
            aria-label={managerCompact ? (unread > 0 ? `お知らせ、未読${unread}件` : "お知らせ") : undefined}
            aria-current={pathname === "/talmo/notifications" ? "page" : undefined}
            className={cn("flex min-h-11 shrink-0 items-center gap-1 border-b-2 px-3 py-2 text-sm", managerCompact && "relative min-w-11 justify-center px-2 md:px-3", pathname === "/talmo/notifications" ? "border-primary font-semibold text-primary" : "border-transparent hover:text-primary")}
          >
            {managerCompact ? (
              <>
                <Bell className="size-5 md:hidden" strokeWidth={1.75} aria-hidden="true" />
                <span aria-hidden="true" className="hidden md:inline">お知らせ</span>
                {unread > 0 && <span className="absolute right-0 top-1 min-w-4 rounded-sm bg-accent px-1 text-center text-[0.65rem] leading-4 font-bold text-accent-foreground md:static md:min-w-0 md:px-1.5 md:text-xs md:leading-normal" aria-hidden="true">{unread > 99 ? "99+" : unread}</span>}
              </>
            ) : (
              <>
                お知らせ
                {unread > 0 && <span className="rounded-sm bg-accent px-1.5 text-xs font-bold text-accent-foreground" aria-label={`未読${unread}件`}>{unread > 99 ? "99+" : unread}</span>}
              </>
            )}
          </Link>}
        </div>
      </nav>
    </header>
  );
}
