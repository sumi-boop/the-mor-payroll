"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import * as Tabs from "@radix-ui/react-tabs";
import { Banknote, Bell, CalendarDays, CalendarPlus, ChevronLeft, ChevronRight, ClipboardPenLine, Ellipsis, House, QrCode, ShieldCheck, UserRound } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { LogoutButton } from "@/app/(app)/logout-button";
import { PrivateProfilePanel } from "./private-profile-panel";
import { ShiftCalendar } from "./shift-calendar";
import { EmployeeHome, useApi } from "./employee-home";
import { PreferencePanel } from "./preference-panel";
import { Field, Section, StateBadge, StatusLine, api, dayLabel, downloadWithStepUp, hhmm, selectCls, tabTriggerClass, textareaCls, todayJst, useAction, yen } from "../kit";

type PunchStateRes = {
  state: "off" | "working" | "break";
  allowed: string[];
  currentStoreId: string | null;
  stores: { id: string; name: string; kind: string }[];
  events: { id: string; type: string; workDate: string; occurredAt: string }[];
};
type Correction = { id: string; workDate: string; reason: string; status: string; decisionNote: string | null };
type Payslip = { id: string; targetMonth: string; version: number; payDate: string; totalPayment: number; totalDeduction: number; netPayment: number };

const PUNCH_LABEL: Record<string, string> = { clock_in: "出勤", break_start: "休憩開始", break_end: "休憩終了", clock_out: "退勤" };
const STATE_LABEL = { off: "勤務外", working: "勤務中", break: "休憩中" } as const;

/** 画面の種類。home=既定。more=スマホの「その他」メニュー(PCでは使わない) */
const TAB_KEYS = ["home", "punch", "prefs", "shifts", "fix", "slips", "private", "more"];
/** スマホの「その他」の下に置く画面 */
const MORE_ITEMS = [
  { value: "prefs", label: "希望提出", Icon: CalendarPlus },
  { value: "fix", label: "修正申請", Icon: ClipboardPenLine },
  { value: "slips", label: "給与明細", Icon: Banknote },
  { value: "private", label: "個人情報・振込口座", Icon: UserRound },
] as const;
const TITLES: Record<string, string> = {
  home: "ホーム", punch: "打刻", prefs: "希望提出", shifts: "シフト", fix: "修正申請", slips: "給与明細", private: "個人情報・振込口座", more: "その他",
};
/** PCの上部タブの並び(ホームを先頭に、従来の並びを維持) */
const DESKTOP_TABS = ["home", "punch", "prefs", "shifts", "fix", "slips", "private"];
/** スマホの下部ナビ */
const BOTTOM_NAV = [
  { value: "home", label: "ホーム", Icon: House },
  { value: "shifts", label: "シフト", Icon: CalendarDays },
  { value: "punch", label: "打刻", Icon: QrCode },
  { value: "more", label: "その他", Icon: Ellipsis },
] as const;

const MOBILE_QUERY = "(max-width: 767px)";
function subscribeMobile(cb: () => void) {
  const m = window.matchMedia(MOBILE_QUERY);
  m.addEventListener("change", cb);
  return () => m.removeEventListener("change", cb);
}
/** サーバー描画ではPC表示。ブラウザーで画面幅を見て切り替える */
function useIsMobile() {
  return useSyncExternalStore(subscribeMobile, () => window.matchMedia(MOBILE_QUERY).matches, () => false);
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
export function EmployeeApp() {
  const identity = useApi<{ companyName: string }>("me");
  const requestedTab = useSearchParams().get("tab");
  const tab = requestedTab && TAB_KEYS.includes(requestedTab) ? requestedTab : "home";
  const pendingFocus = useRef<string | null>(null);
  const mobile = useIsMobile();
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

  const contents: Record<string, React.ReactNode> = {
    home: <EmployeeHome go={go} />,
    punch: <PunchPanel go={go} />,
    prefs: <PreferencePanel />,
    shifts: <ShiftCalendar />,
    fix: <CorrectionPanel />,
    slips: <PayslipPanel />,
    private: <PrivateProfilePanel />,
    more: <MorePanel go={go} />,
  };
  const inMore = MORE_ITEMS.some((m) => m.value === current);
  const activeNav = inMore ? "more" : current;

  return (
    <Tabs.Root value={current} onValueChange={(v) => go(v)} className={cn("flex flex-col gap-4", mobile && "pb-[calc(var(--talmo-nav-height)+env(safe-area-inset-bottom)+1rem)]")}>
      {identity.s.status === "ok" && <p className="break-words text-sm font-medium text-muted-foreground" data-testid="employee-company">{identity.s.data.companyName}</p>}
      {!online && (
        <p role="status" className="rounded-md border border-warn-field-border bg-warn-field px-3 py-2 text-sm text-warn-text">
          オフラインです。打刻や保存はできません。電波の良い場所で開き直してください。
        </p>
      )}
      {!mobile && (
        <Tabs.List aria-label="機能の切り替え" className="flex gap-x-4 overflow-x-auto border-b border-talmo-divider sm:gap-x-6">
          {DESKTOP_TABS.map((v) => (
            <Tabs.Trigger
              key={v}
              value={v}
              className={tabTriggerClass}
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
          className="flex flex-col gap-3 focus-visible:outline-none"
        >
          {node}
        </Tabs.Content>
      ))}
      {mobile && (
        <nav
          aria-label="メインメニュー"
          className="fixed inset-x-0 bottom-0 z-40 border-t border-talmo-divider bg-card pb-[env(safe-area-inset-bottom)]"
        >
          <ul className="mx-auto grid max-w-md grid-cols-4">
            {BOTTOM_NAV.map(({ value, label, Icon }) => (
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

function PunchPanel({ go }: { go: (tab: string) => void }) {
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
          <Button type="button" variant="outline" className="min-h-11 self-start" onClick={() => go("fix")}>打刻の修正を申請</Button>
        </div>
      )}
    </Section>
  );
}

function CorrectionPanel() {
  const [stores, setStores] = useState<PunchStateRes["stores"]>([]);
  const [list, setList] = useState<Correction[]>([]);
  const [f, setF] = useState({ storeId: "", workDate: todayJst(), clockIn: "", clockOut: "", breakMinutes: "", reason: "" });
  const act = useAction();
  const load = useCallback(async () => {
    const [s, c] = await Promise.all([api<PunchStateRes>("employee/punch"), api<Correction[]>("employee/corrections")]);
    if (s.ok) {
      setStores(s.data.stores);
      setF((cur) => ({ ...cur, storeId: cur.storeId || s.data.stores[0]?.id || "" }));
    }
    if (c.ok) setList(c.data);
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);
  const set = (patch: Partial<typeof f>) => {
    setF((cur) => ({ ...cur, ...patch }));
    act.markUnsaved();
  };
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const r = await act.run(
      () => api("employee/corrections", { method: "POST", body: { storeId: f.storeId, workDate: f.workDate, reason: f.reason, clockIn: f.clockIn || null, clockOut: f.clockOut || null, breakMinutes: f.breakMinutes === "" ? null : Number(f.breakMinutes) } }),
      "申請しました(確認待ち)"
    );
    if (r.ok) {
      setF((cur) => ({ ...cur, reason: "", clockIn: "", clockOut: "", breakMinutes: "" }));
      await load();
    }
  }
  return (
    <>
      <Section title="打刻の修正申請">
        <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2">
          <Field label="店舗" htmlFor="fix-store">
            <select id="fix-store" className={selectCls} value={f.storeId} onChange={(e) => set({ storeId: e.target.value })}>
              {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </Field>
          <Field label="対象日(出勤した日)" htmlFor="fix-date"><Input id="fix-date" type="date" value={f.workDate} onChange={(e) => set({ workDate: e.target.value })} required /></Field>
          <Field label="正しい出勤日時" htmlFor="fix-in"><Input id="fix-in" type="datetime-local" value={f.clockIn} onChange={(e) => set({ clockIn: e.target.value })} /></Field>
          <Field label="正しい退勤日時(日またぎは翌日の日付)" htmlFor="fix-out"><Input id="fix-out" type="datetime-local" value={f.clockOut} onChange={(e) => set({ clockOut: e.target.value })} /></Field>
          <Field label="休憩(分)" htmlFor="fix-break"><Input id="fix-break" type="number" min={0} max={480} inputMode="numeric" value={f.breakMinutes} onChange={(e) => set({ breakMinutes: e.target.value })} /></Field>
          <Field label="理由(必須)" htmlFor="fix-reason" className="sm:col-span-2">
            <textarea id="fix-reason" className={textareaCls} maxLength={200} required value={f.reason} onChange={(e) => set({ reason: e.target.value })} />
          </Field>
          <div className="sm:col-span-2">
            <Button type="submit" className="h-12 w-full sm:w-auto" disabled={act.phase === "saving"}>申請する</Button>
            <StatusLine phase={act.phase} message={act.message} />
          </div>
        </form>
      </Section>
      <Section title="申請履歴">
        {list.length === 0 ? <p className="text-sm text-muted-foreground">申請はありません</p> : (
          <ul className="flex flex-col gap-2">
            {list.map((c) => (
              <li key={c.id} className="rounded-md border border-border p-3 text-sm">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold">{dayLabel(c.workDate)}</span>
                  <StateBadge kind={c.status === "approved" ? "ok" : c.status === "rejected" ? "error" : "warn"}>
                    {c.status === "approved" ? "承認" : c.status === "rejected" ? "却下" : "確認待ち"}
                  </StateBadge>
                </div>
                <p className="mt-1 break-words text-muted-foreground">理由: {c.reason}</p>
                {c.decisionNote && <p className="mt-1 break-words">店長コメント: {c.decisionNote}</p>}
              </li>
            ))}
          </ul>
        )}
      </Section>
    </>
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
