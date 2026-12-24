"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import * as Tabs from "@radix-ui/react-tabs";
import { Banknote, Bell, CalendarDays, CalendarPlus, ChevronLeft, ChevronRight, ClipboardPenLine, Ellipsis, House, QrCode, ShieldCheck, UserRound } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { LogoutButton } from "@/app/(app)/logout-button";
import { PrivateProfilePanel } from "./private-profile-panel";
import { EmployeeCoverPanel } from "../cover-panel";
import { MyCommutePanel } from "../commute-panel";
import { CorrectionPanel } from "./correction-panel";
import { ShiftCalendar } from "./shift-calendar";
import { EmployeeHome, useApi } from "./employee-home";
import { PreferencePanel } from "./preference-panel";
import { Section, StateBadge, StatusLine, api, dayLabel, downloadWithStepUp, hhmm, tabTriggerClass, useAction, yen } from "../kit";

type PunchStateRes = {
  state: "off" | "working" | "break";
  allowed: string[];
  currentStoreId: string | null;
  stores: { id: string; name: string; kind: string }[];
  events: { id: string; type: string; workDate: string; occurredAt: string }[];
};
type Payslip = { id: string; targetMonth: string; version: number; payDate: string; totalPayment: number; totalDeduction: number; netPayment: number };

const PUNCH_LABEL: Record<string, string> = { clock_in: "出勤", break_start: "休憩開始", break_end: "休憩終了", clock_out: "退勤" };
const STATE_LABEL = { off: "勤務外", working: "勤務中", break: "休憩中" } as const;

/** 画面の種類。home=既定。more=スマホの「その他」メニュー(PCでは使わない) */
/** 個人セッション(「従業員としてログイン」)で使う画面: 打刻・希望提出・シフトだけ */
const PERSONAL_TAB_KEYS = ["punch", "prefs", "shifts"];
const TAB_KEYS = ["home", "punch", "prefs", "shifts", "fix", "slips", "commute", "private", "more"];
/** スマホの「その他」の下に置く画面 */
const MORE_ITEMS = [
  { value: "prefs", label: "希望提出", Icon: CalendarPlus },
  { value: "fix", label: "修正申請", Icon: ClipboardPenLine },
  { value: "slips", label: "給与明細", Icon: Banknote },
  { value: "commute", label: "通勤手当", Icon: Banknote },
  { value: "private", label: "個人情報・振込口座", Icon: UserRound },
] as const;
const TITLES: Record<string, string> = {
  home: "ホーム", punch: "打刻", prefs: "希望提出", shifts: "シフト", fix: "修正申請", slips: "給与明細", commute: "通勤手当", private: "個人情報・振込口座", more: "その他",
};
/** PCのタブの並び */
const DESKTOP_TABS = ["home", "punch", "prefs", "shifts", "fix", "slips", "commute", "private"];
/** スマホの下部ナビ */
const BOTTOM_NAV = [
  { value: "home", label: "ホーム", Icon: House },
  { value: "shifts", label: "シフト", Icon: CalendarDays },
  { value: "punch", label: "打刻", Icon: QrCode },
  { value: "more", label: "その他", Icon: Ellipsis },
] as const;

const PERSONAL_BOTTOM_NAV = [
  { value: "shifts", label: "シフト", Icon: CalendarDays },
  { value: "punch", label: "打刻", Icon: QrCode },
  { value: "prefs", label: "希望提出", Icon: CalendarPlus },
] as const;
const MOBILE_QUERY = "(max-width: 767px)";
const SIDEBAR_QUERY = "(min-width: 64rem)";
function useMediaQuery(query: string) {
  const subscribe = useCallback((callback: () => void) => {
    const media = window.matchMedia(query);
    media.addEventListener("change", callback);
    return () => media.removeEventListener("change", callback);
  }, [query]);
  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches, () => false);
}
function subscribeOnline(cb: () => void) {
  window.addEventListener("online", cb);
  window.addEventListener("offline", cb);
  return () => { window.removeEventListener("online", cb); window.removeEventListener("offline", cb); };
}
function useOnline() {
  return useSyncExternalStore(subscribeOnline, () => navigator.onLine, () => true);
}

/** タブはURLと揃える。お知らせやTALMOロゴからの画面移動も同じ状態を使う。 */
export function EmployeeApp({ personal = false }: { personal?: boolean }) {
  const identity = useApi<{ companyName: string }>("me");
  const requestedTab = useSearchParams().get("tab");
  const tabKeys = personal ? PERSONAL_TAB_KEYS : TAB_KEYS;
  const tab = requestedTab && tabKeys.includes(requestedTab) ? requestedTab : personal ? "punch" : "home";
  const pendingFocus = useRef<string | null>(null);
  const mobile = useMediaQuery(MOBILE_QUERY);
  const sidebar = useMediaQuery(SIDEBAR_QUERY);
  const online = useOnline();
  const current = !mobile && tab === "more" ? "home" : tab;

  const go = useCallback((next: string, focusId?: string) => {
    pendingFocus.current = focusId ?? null;
    // URL(?tab=)を画面に合わせる。再読み込み・共有・お知らせのリンクと同じ形のまま
    const url = new URL(window.location.href);
    if (next === "home") url.searchParams.delete("tab");
    else url.searchParams.set("tab", next);
    window.history.replaceState(null, "", `${url.pathname}${url.search}`);
    if (!focusId) window.scrollTo({ top: 0 });
  }, []);

  // ホームの未登録項目から開いたときは、その入力欄へ移動する(画面の読み込み後に見つかるまで少し待つ)
  useEffect(() => {
    if (!pendingFocus.current) return;
    let tries = 0;
    const timer = setInterval(() => {
      const el = pendingFocus.current ? document.getElementById(pendingFocus.current) : null;
      if (el) {
        el.scrollIntoView({ block: "center" });
        el.focus({ preventScroll: true });
        pendingFocus.current = null;
        clearInterval(timer);
      } else if (++tries > 40) {
        pendingFocus.current = null;
        clearInterval(timer);
      }
    }, 100);
    return () => clearInterval(timer);
  }, [tab]);

  const allContents: Record<string, React.ReactNode> = {
    home: <EmployeeHome go={go} />,
    punch: <PunchPanel go={go} personal={personal} />,
    prefs: <PreferencePanel />,
    shifts: <><EmployeeCoverPanel /><ShiftCalendar /></>,
    fix: <CorrectionPanel />,
    slips: <PayslipPanel />,
    commute: <MyCommutePanel />,
    private: <PrivateProfilePanel go={go} />,
    more: <MorePanel go={go} />,
  };
  const contents = personal ? Object.fromEntries(Object.entries(allContents).filter(([k]) => PERSONAL_TAB_KEYS.includes(k))) : allContents;
  const desktopTabs = personal ? PERSONAL_TAB_KEYS : DESKTOP_TABS;
  const bottomNav = personal ? PERSONAL_BOTTOM_NAV : BOTTOM_NAV;
  const inMore = !personal && MORE_ITEMS.some((m) => m.value === current);
  const activeNav = inMore ? "more" : current;

  return (
    <Tabs.Root value={current} onValueChange={(v) => go(v)} orientation={sidebar ? "vertical" : "horizontal"} className={cn("flex min-w-0 flex-col gap-4 lg:contents", mobile && "pb-[calc(var(--talmo-nav-height)+env(safe-area-inset-bottom)+1rem)]")}>
      {identity.s.status === "ok" && <p className="break-words text-sm font-medium text-muted-foreground lg:col-start-2" data-testid="employee-company">{identity.s.data.companyName}</p>}
      {!online && (
        <p role="status" className="rounded-md border border-warn-field-border bg-warn-field px-3 py-2 text-sm text-warn-text lg:col-start-2">
          オフラインです。打刻や保存はできません。電波の良い場所で開き直してください。
        </p>
      )}
      {!mobile && (
        <Tabs.List aria-label="機能の切り替え" className="flex gap-x-4 overflow-x-auto border-b border-talmo-divider sm:gap-x-6 lg:sticky lg:top-6 lg:col-start-1 lg:row-span-4 lg:row-start-1 lg:flex-col lg:gap-y-1 lg:self-start lg:overflow-visible lg:border-b-0">
          {desktopTabs.map((v) => (
            <Tabs.Trigger
              key={v}
              value={v}
              className={cn(tabTriggerClass, "lg:w-full lg:rounded-md lg:border-b-0 lg:px-3 lg:text-left lg:whitespace-normal lg:data-[state=active]:bg-talmo-leaf")}
            >
              {TITLES[v]}
            </Tabs.Trigger>
          ))}
        </Tabs.List>
      )}
      {mobile && inMore && (
        <div>
          <Button type="button" variant="ghost" size="sm" className="min-h-11 text-primary" onClick={() => go("more")}>
            <ChevronLeft className="size-4" aria-hidden="true" />
            その他に戻る
          </Button>
        </div>
      )}
      {Object.entries(contents).map(([v, node]) => (
        <Tabs.Content
          key={v}
          value={v}
          {...(mobile ? { "aria-labelledby": undefined, "aria-label": TITLES[v] } : {})}
          className="flex min-w-0 flex-col gap-3 focus-visible:outline-none lg:col-start-2 lg:w-full lg:max-w-3xl"
        >
          {node}
        </Tabs.Content>
      ))}
      {mobile && (
        <nav
          aria-label="メインメニュー"
          className="fixed inset-x-0 bottom-0 z-40 border-t border-talmo-divider bg-card pb-[env(safe-area-inset-bottom)]"
        >
          <ul className={cn("mx-auto grid max-w-md", bottomNav.length === 3 ? "grid-cols-3" : "grid-cols-4")}>
            {bottomNav.map(({ value, label, Icon }) => (
              <li key={value}>
                <button
                  type="button"
                  aria-current={activeNav === value ? "page" : undefined}
                  data-testid={`bottom-nav-${value}`}
                  onClick={() => go(value)}
                  className={cn(
                    "flex min-h-[var(--talmo-nav-height)] w-full flex-col items-center justify-center gap-1 px-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    activeNav === value ? "font-bold text-primary" : "font-medium text-muted-foreground"
                  )}
                >
                  <span className={cn("grid h-7 w-12 place-items-center rounded-md", activeNav === value && "bg-talmo-leaf")}>
                    <Icon className="size-5" strokeWidth={activeNav === value ? 2 : 1.65} aria-hidden="true" />
                  </span>
                  {label}
                </button>
              </li>
            ))}
          </ul>
        </nav>
      )}
    </Tabs.Root>
  );
}

/** スマホの「その他」: 使用頻度の低い画面への入口と、お知らせ・セキュリティ設定 */
function MorePanel({ go }: { go: (tab: string) => void }) {
  const row = "flex min-h-14 w-full items-center gap-3 py-2 text-left text-sm font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
  return (
    <div className="flex flex-col gap-4">
      <h2 className="text-lg font-bold">その他</h2>
      <ul className="divide-y divide-talmo-divider">
        {MORE_ITEMS.map((m) => (
          <li key={m.value}>
            <button type="button" className={row} data-testid={`more-${m.value}`} onClick={() => go(m.value)}>
              <m.Icon className="size-5 shrink-0 text-primary" strokeWidth={1.75} aria-hidden="true" />
              <span className="min-w-0">{m.label}</span>
              <ChevronRight className="ml-auto size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
      <ul className="divide-y divide-talmo-divider border-t border-talmo-divider">
        <li><Link href="/talmo/notifications" className={row}><Bell className="size-5 text-primary" strokeWidth={1.75} aria-hidden="true" />お知らせ<ChevronRight className="ml-auto size-4 text-muted-foreground" aria-hidden="true" /></Link></li>
        <li><Link href="/account/two-factor" className={row}><ShieldCheck className="size-5 text-primary" strokeWidth={1.75} aria-hidden="true" />セキュリティ設定<ChevronRight className="ml-auto size-4 text-muted-foreground" aria-hidden="true" /></Link></li>
      </ul>
      <AddToHomeGuide />
      <div className="flex flex-wrap items-center gap-2"><LogoutButton /></div>
    </div>
  );
}

const noSubscribe = () => () => {};

/** iPhoneのSafariで、ホーム画面にアプリのように置く手順(すでにホーム画面から開いているときは出さない) */
function AddToHomeGuide() {
  const standalone = useSyncExternalStore(
    noSubscribe,
    () => window.matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true,
    () => true
  );
  if (standalone) return null;
  return (
    <section className="bg-talmo-paper px-3 py-3 text-sm" aria-labelledby="a2hs-title" data-testid="add-to-home-guide">
      <h3 id="a2hs-title" className="mb-1 font-semibold">ホーム画面に追加</h3>
      <p className="text-muted-foreground">iPhoneはSafariの共有ボタン、Androidはブラウザーのメニューから「ホーム画面に追加」を選びます。</p>
    </section>
  );
}

function PunchPanel({ go, personal = false }: { go: (tab: string) => void; personal?: boolean }) {
  const [st, setSt] = useState<PunchStateRes | null>(null);
  const act = useAction();

  const load = useCallback(async () => {
    const r = await api<PunchStateRes>("employee/punch");
    if (r.ok) {
      setSt(r.data);
    } else {
      act.setPhase("error");
      act.setMessage(`失敗: ${r.error}`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  return (
    <Section title="打刻">
      {!st ? (
        <p className="text-sm text-muted-foreground">読み込み中…</p>
      ) : (
        <div className="flex flex-col gap-5">
          <div className="rounded-lg bg-talmo-paper p-4" data-testid="punch-qr-guide">
            <p className="flex flex-wrap items-center gap-2 text-sm" data-testid="punch-state">
              <span className="text-muted-foreground">勤務状態</span>
              <StateBadge kind={st.state === "off" ? "info" : st.state === "working" ? "ok" : "warn"}>{STATE_LABEL[st.state]}</StateBadge>
            </p>
            <h3 className="mt-3 flex items-center gap-2 font-bold"><QrCode className="size-5 shrink-0 text-primary" aria-hidden="true" />店舗のQRで打刻</h3>
            <p className="mt-1 text-sm text-muted-foreground">勤務先のQRを標準カメラで読み取り、出勤・休憩・退勤を選びます。</p>
          </div>
          <StatusLine phase={act.phase} message={act.message} />
          <div>
            <h3 className="mb-1 text-sm font-semibold">直近の打刻</h3>
            {st.events.length === 0 ? (
              <p className="text-sm text-muted-foreground">打刻はまだありません</p>
            ) : (
              <ul className="divide-y divide-talmo-divider text-sm">
                {[...st.events].reverse().map((e) => (
                  <li key={e.id} className="flex min-h-11 items-center justify-between gap-2 py-2">
                    <span>{dayLabel(e.workDate)} {PUNCH_LABEL[e.type]}</span>
                    <span className="tabular-nums">{hhmm(e.occurredAt)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          {!personal && <Button type="button" variant="outline" className="min-h-11 self-start" onClick={() => go("fix")}>打刻の修正を申請</Button>}
        </div>
      )}
    </Section>
  );
}

function PayslipPanel() {
  const [slips, setSlips] = useState<Payslip[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [pdfError, setPdfError] = useState<string | null>(null);
  useEffect(() => {
    void api<Payslip[]>("employee/payslips").then((r) => (r.ok ? setSlips(r.data) : setListError(r.error)));
  }, []);
  return (
    <Section title="給与明細(確定済みのみ)">
      {pdfError && <p role="alert" className="mb-2 text-sm text-error-text">{pdfError}</p>}
      {!slips ? <p className="text-sm" role={listError ? "alert" : undefined}>{listError ? `読み込めませんでした: ${listError}` : "読み込み中…"}</p> : slips.length === 0 ? (
        <p className="text-sm text-muted-foreground">確定済みの明細はまだありません</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {slips.map((s) => (
            <li key={s.id} className="rounded-md border border-border p-3 text-sm">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold">{s.targetMonth}{s.version > 1 ? `(訂正第${s.version}版)` : ""}</span>
                <StateBadge kind="done">確定</StateBadge>
              </div>
              <dl className="mt-2 grid grid-cols-3 gap-1 text-xs">
                <div><dt className="text-muted-foreground">総支給</dt><dd className="tabular-nums">{yen(s.totalPayment)}</dd></div>
                <div><dt className="text-muted-foreground">控除</dt><dd className="tabular-nums">{yen(s.totalDeduction)}</dd></div>
                <div><dt className="text-muted-foreground">差引支給</dt><dd className="font-bold tabular-nums">{yen(s.netPayment)}</dd></div>
              </dl>
              {/* リンク(GET遷移)では追加の本人確認ができないため、step-up対応のダウンロードを使う */}
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="mt-2"
                onClick={async () => {
                  setPdfError(null);
                  const r = await downloadWithStepUp(`employee/payslip-pdf?id=${encodeURIComponent(s.id)}`, "payslip.pdf");
                  if (!r.ok) setPdfError(r.error);
                }}
              >
                PDFをダウンロード
              </Button>

            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}
