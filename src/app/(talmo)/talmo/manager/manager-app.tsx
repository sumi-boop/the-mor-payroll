"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ChevronDown, Plus, SlidersHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { fromMinutes, toMinutes } from "@/lib/talmo/staffing";
import type { StaffingSlot } from "@/lib/talmo/staffing";
import type { ShiftPattern } from "@/lib/talmo/shiftPatterns";
import type { PreferenceHours } from "@/lib/talmo/preference-hours";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { Field, Section, StateBadge, StatusLine, api, dayLabel, hhmm, jstDay, minutesLabel, selectCls, todayJst, useAction } from "../kit";
import { StaffingEditor } from "../staffing-editor";
import { ShiftVisibilityPanel } from "../shift-visibility-panel";
import { PunchDisplayPanel } from "../punch-display-panel";
import { ShiftViews, type BoardView } from "./shift-views";
import { withSavedStaffOrder } from "@/lib/talmo/staffOrder";
import { LegalHolidayPanel } from "./legal-holiday-panel";
import { useLegalHolidays } from "./use-legal-holidays";
import { addDays } from "@/lib/talmo/time";
import { PREF_MAX_DATE, PREF_MIN_DATE } from "@/lib/talmo/preferenceDraft";
import { ShiftEditor, type ProposedTimes, type ShiftTarget } from "./shift-editor";
import { AccountsPanel } from "../accounts-panel";
import { ManagerCoverPanel } from "../cover-panel";
import { SlotPunchDetails } from "../slot-punch-details";
import type { SlotEdit } from "@/lib/talmo/slotPunch";
import { ManagementMenu } from "../management-menu";
import { CommuteApprovals } from "../commute-panel";
import { PositionStaffingEditor } from "./position-staffing-editor";
import { ShiftPlanningSettings } from "./shift-planning-settings";
import { PreferenceHoursEditor } from "./preference-hours-editor";
import { PublishedArchive } from "./published-archive";

type ShiftDrag = ShiftTarget & { proposedTimes: ProposedTimes };
type StoreInfo = { id: string; name: string; preferenceHours: PreferenceHours | null; patterns: ShiftPattern[]; planningHourlyRate: number | null; planningDailyBudget: number | null; shiftTimeStepMinutes: number | null; positionStaffing: { name: string; slots: StaffingSlot[] }[] };
type Board = BoardView & {
  /** id が空なら、この日を含むシフト表はまだ作られていない(最初の保存・公開で作られる。範囲は作られるときの範囲) */
  period: { id: string; storeId: string; storeName: string; startDate: string; endDate: string; status: string; publishedVersion: number };
  /** 未公開の下書き一式の版。件数が同じでも差し替え・編集で変わる(公開前の期間は null) */
  draftRevision?: string | null;
  /** 旧データで期間が重なる日だけ: その日を含む表の一覧(通常は空) */
  overlapping?: { id: string; startDate: string; endDate: string }[];
};
type LoggedShift = { startAt: string; endAt: string; plannedBreakMinutes?: number | null };
type ChangeLog = { id: string; action: string; employeeName: string; date: string | null; before: LoggedShift | null; after: LoggedShift | null; version: number; reason: string | null; createdAt: string };
type Row = {
  employeeId: string; employeeName: string; workDate: string; shiftStart: string | null; shiftEnd: string | null;
  plannedBreakMinutes: number | null; plannedWorkMinutes: number | null; restShortageMinutes: number | null;
  plannedShifts: { start: string; end: string }[]; offDuty: { start: string; end: string }[];
  clockIn: string | null; clockOut: string | null; breakMinutes: number; workMinutes: number; nightMinutes: number;
  overnight: boolean; support: boolean; source: string; diffMinutes: number | null; issues: string[]; closed: boolean;
};
type AttBoard = {
  rows: Row[];
  pendingCorrections: { id: string; employeeName: string; workDate: string; reason: string; proposedClockIn: string | null; proposedClockOut: string | null; proposedBreakMinutes: number | null; slotEdit: SlotEdit | null }[];
  pendingPunchReviews: { id: string; employeeName: string; workDate: string; type: string; occurredAt: string; reason: string; deviationMinutes: number | null }[];
  closes: { id: string; periodStart: string; periodEnd: string; closedAt: string }[];
  summary: { needsReview: number; noPunch: number; total: number };
};

/** 暦月(YYYY-MM-DD の日付を含む月)の初日と末日。勤怠の確認・締めの既定の対象期間 */
function monthRange(date: string) {
  const last = new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)), 0)).getUTCDate();
  return { startDate: `${date.slice(0, 7)}-01`, endDate: `${date.slice(0, 7)}-${String(last).padStart(2, "0")}` };
}
const MAX_RANGE_DAYS = 62;
/** 勤怠の対象期間の入力の誤り(なければ空)。サーバーの上限(62日)と同じ */
function rangeProblem(range: { startDate: string; endDate: string }) {
  if (!range.startDate || !range.endDate) return "開始日と終了日を入力してください";
  if (range.startDate > range.endDate) return "開始日は終了日以前の日付にしてください";
  const days = Math.round((Date.parse(`${range.endDate}T00:00:00Z`) - Date.parse(`${range.startDate}T00:00:00Z`)) / 86_400_000);
  return days > MAX_RANGE_DAYS ? "対象期間は2か月以内にしてください" : "";
}

export function ManagerApp() {
  const [stores, setStores] = useState<StoreInfo[] | null>(null);
  const [storeError, setStoreError] = useState("");
  const [storeId, setStoreId] = useState("");
  // 勤怠の確認・修正申請・締めの対象期間(シフト期間とは無関係。既定は今月)
  const [range, setRange] = useState(() => monthRange(todayJst()));
  const loadStores = useCallback(async () => {
    const r = await api<StoreInfo[]>("manager/stores");
    setStoreError(r.ok ? "" : r.error);
    if (r.ok) {
      setStores(r.data);
      setStoreId((cur) => cur || r.data[0]?.id || "");
    }
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadStores();
  }, [loadStores]);

  const store = stores?.find((s) => s.id === storeId);

  if (!stores) return storeError ? (
    <div className="flex flex-wrap items-center gap-3 lg:col-start-2" role="alert">
      <span>{storeError}</span>
      <Button variant="outline" onClick={loadStores}>再読み込み</Button>
    </div>
  ) : <p className="text-sm lg:col-start-2">読み込み中…</p>;
  if (stores.length === 0) return <p className="text-sm text-muted-foreground lg:col-start-2">担当店舗がありません</p>;
  // 機能ごとに必要な絞り込みだけを出す。range: 店舗+対象期間(勤怠) / store: 店舗のみ / それ以外(店舗に依存しない機能)は何も出さない。シフト作成は日付を画面内で選ぶ
  const SCOPE: Record<string, "range" | "store"> = { shift: "store", att: "range", fix: "range", close: "range", archive: "store", cover: "store", commute: "store", planning: "store", positions: "store", hours: "store" };
  const problem = rangeProblem(range);
  const withRange = (node: React.ReactNode) => (problem ? <p role="alert" className="text-sm text-error-text">{problem}</p> : node);
  const archiveTab = { value: "archive", label: "公開シフト", content: <PublishedArchive key={storeId} storeId={storeId} /> };
  const filters = (active: string) => {
    const scope = SCOPE[active];
    if (!scope) return null;
    return <ManagerContext key={active} scope={scope} stores={stores} store={store} range={range} problem={problem} onStore={setStoreId} onRange={setRange} />;
  };
  return (
    <ManagementMenu
      key={store ? "with-store" : "no-store"}
      filters={filters}
      tabs={[
        ...(store ? [
          { value: "shift", label: "シフト作成", content: <ShiftBuilder key={store.id} storeId={store.id} onChanged={loadStores} /> },
          archiveTab,
          { value: "att", label: "勤怠確認", content: withRange(<Attendance key={`a${storeId}${range.startDate}${range.endDate}`} storeId={storeId} period={range} />) },
          { value: "fix", label: "修正申請", content: withRange(<Corrections key={`c${storeId}${range.startDate}${range.endDate}`} storeId={storeId} period={range} />) },
          { value: "cover", label: "代打の承認", content: <ManagerCoverPanel key={storeId} storeId={storeId} onChanged={loadStores} /> },
          { value: "close", label: "勤怠締め", content: withRange(<Closing key={`x${storeId}${range.startDate}${range.endDate}`} storeId={storeId} period={range} />) },
        ] : []),
        ...(store ? [{ value: "hours", label: "営業時間と提出ルール", content: <PreferenceHoursEditor key={store.id} storeId={store.id} hours={store.preferenceHours} onChanged={loadStores} /> }] : []),
        ...(store ? [{ value: "planning", label: "勤務パターン・予算", content: <ShiftPlanningSettings key={store.id} storeId={store.id} current={store} onSaved={loadStores} /> }] : []),
        ...(store ? [{ value: "positions", label: "持ち場別の必要人数", content: <PositionStaffingEditor key={store.id} storeId={store.id} positions={store.positionStaffing} onSaved={loadStores} /> }] : []),
        { value: "staffing", label: "必要人数", content: <StaffingEditor key={`st${storeId}`} onSaved={loadStores} /> },
        { value: "visibility", label: "シフト公開範囲", content: <ShiftVisibilityPanel /> },
        { value: "qr", label: "打刻QR表示", content: <PunchDisplayPanel /> },
        { value: "commute", label: "通勤手当申請", content: <CommuteApprovals key={storeId} storeId={storeId} /> },
        { value: "accounts", label: "メンバー招待", content: <AccountsPanel isPayroll={false} /> },
      ]}
    />
  );
}

const md = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;

/**
 * 店舗(と、勤怠の機能では対象期間)の文脈。スマホは「店舗名 ・ 対象期間」の1行と「変更」ボタンだけ。押すと同じ入力欄がその場で開く(入力欄は1組だけで、CSSで出し分けるだけ)。
 * PCは同じ入力欄を1行に並べて常に出す。シフト期間の選択・追加はない。
 */
function ManagerContext({ scope, stores, store, range, problem, onStore, onRange }: {
  scope: "range" | "store";
  stores: StoreInfo[];
  store: StoreInfo | undefined;
  range: { startDate: string; endDate: string };
  problem: string;
  onStore: (id: string) => void;
  onRange: (range: { startDate: string; endDate: string }) => void;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const summary = [store?.name, scope === "range" && !problem ? `${md(range.startDate)}〜${md(range.endDate)}` : null].filter(Boolean).join(" ・ ");
  return (
    <section aria-label={scope === "range" ? "店舗と対象期間" : "店舗"} onKeyDown={(e) => { if (open && e.key === "Escape") { setOpen(false); toggle.current?.focus(); } }}>
      <div className="flex min-h-11 items-center justify-between gap-2 rounded-lg bg-talmo-leaf px-3 md:hidden">
        <p className="min-w-0 truncate text-sm font-bold text-primary" data-testid="manager-context-summary">{summary}</p>
        <button ref={toggle} type="button" aria-expanded={open} aria-controls={panelId} data-testid="manager-context-toggle"
          aria-label={scope === "range" ? "店舗と対象期間を変更する" : "店舗を変更する"}
          onClick={() => setOpen((cur) => !cur)}
          className="flex min-h-11 shrink-0 items-center gap-1 px-2 text-sm font-bold text-primary focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none">
          <SlidersHorizontal className="size-4" aria-hidden="true" />変更
        </button>
      </div>
      <div id={panelId} className={open ? "mt-3 grid gap-3" : "hidden md:flex md:flex-wrap md:items-end md:gap-3"}>
        <Field label="店舗" htmlFor="mgr-store" className="md:w-56">
          <select id="mgr-store" className={selectCls} value={store?.id ?? ""} onChange={(e) => onStore(e.target.value)}>
            {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </Field>
        {scope === "range" && (
          <>
            <Field label="対象期間の開始日" htmlFor="mgr-range-start" className="md:w-44">
              <Input id="mgr-range-start" type="date" value={range.startDate} onChange={(e) => onRange({ ...range, startDate: e.target.value })} />
            </Field>
            <Field label="終了日" htmlFor="mgr-range-end" className="md:w-44">
              <Input id="mgr-range-end" type="date" value={range.endDate} onChange={(e) => onRange({ ...range, endDate: e.target.value })} />
            </Field>
            <Button variant="outline" className="min-h-11 justify-self-start" onClick={() => onRange(monthRange(todayJst()))}>今月にする</Button>
          </>
        )}
      </div>
    </section>
  );
}

/** シフト期間は意識させない: 店舗と日付でシフト表を開く。日付が表の範囲の外へ動いたら、その日を含む表を読み込み直す */
function ShiftBuilder({ storeId, onChanged }: { storeId: string; onChanged: () => Promise<void> }) {
  const [board, setBoard] = useState<Board | null>(null);
  const [logs, setLogs] = useState<ChangeLog[]>([]);
  const [loadError, setLoadError] = useState("");
  const [target, setTarget] = useState<ShiftTarget | null>(null);
  const [publishOpen, setPublishOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  /** 確定ダイアログを開いた時点で確認した下書きの件数と版。開いている間に画面が更新されても固定する */
  const [confirmSnap, setConfirmSnap] = useState<{ count: number; revision: string | null } | null>(null);
  const [selectedDate, setSelectedDate] = useState<string>();
  const [navTo, setNavTo] = useState<string | null>(null);
  const boardPeriod = useRef<string | undefined>(undefined); // 旧データの重なりで、別の表を選んで開いているときだけ
  const boardDate = useRef(todayJst()); // いま表示しているシフト表を引いた日付(保存・公開のあとの読み直しにも使う)
  const loadSeq = useRef(0);
  const savedOrder = useRef<{ ids: string[]; version: number } | null>(null); // この画面で保存できたスタッフの順番
  const returnFocus = useRef<HTMLElement | null>(null);
  const act = useAction();
  const dragAct = useAction();
  const dragWrite = useRef(false);
  const [drag, setDrag] = useState<ShiftDrag | null>(null);
  const [dragReason, setDragReason] = useState("");
  const fetchBoard = useCallback(async (date: string, pickId?: string) => {
    const seq = ++loadSeq.current;
    const query = `storeId=${encodeURIComponent(storeId)}&date=${date}${pickId ? `&periodId=${encodeURIComponent(pickId)}` : ""}`;
    const [b, l] = await Promise.all([api<Board>(`manager/board?${query}`), api<ChangeLog[]>(pickId ? `manager/changes?periodId=${encodeURIComponent(pickId)}` : `manager/changes?${query}`)]);
    if (seq !== loadSeq.current) return false; // 新しい読み込みが始まっている
    if (b.ok) {
      boardDate.current = date;
      boardPeriod.current = pickId;
      setBoard(withSavedStaffOrder(b.data, savedOrder.current));
      setLogs(l.ok ? l.data : []);
    }
    setLoadError(b.ok ? "" : b.error);
    return b.ok;
  }, [storeId]);
  const load = useCallback(() => fetchBoard(boardDate.current, boardPeriod.current), [fetchBoard]);
  useEffect(() => {
    void load();
  }, [load]);
  // 法定休日の一覧は、シフト表の行と下の指定欄で1回の取得・同じ更新を共有する(日付の移動では読み直さない)
  const holidays = useLegalHolidays(board ? { storeId: board.period.storeId, min: addDays(board.period.startDate, -6), max: addDays(board.period.endDate, 6) } : null, () => void load());

  if (!board) return loadError ? (
    <div className="flex flex-wrap items-center gap-3" role="alert">
      <span>{loadError}</span>
      <Button variant="outline" onClick={load}>再読み込み</Button>
    </div>
  ) : <p role="status" className="text-sm text-muted-foreground">シフトを読み込み中…</p>;

  const published = board.period.status === "published";
  // 公開済みの期間の、まだ公開していない下書き。公開中の勤務とは別に数える
  const draftCount = published ? board.assignments.filter((a) => a.isDraft).length : 0;
  const publicCount = board.assignments.length - draftCount;
  // ダイアログを開いた後に下書きが変わった(件数が同じでも差し替え・編集を含む)
  const confirmStale = confirmOpen && !!confirmSnap && confirmSnap.revision !== (board.draftRevision ?? null);
  const { startDate, endDate } = board.period;
  const today = todayJst();
  const initialDate = today >= startDate && today <= endDate ? today : startDate;
  const periodId = board.period.id;
  // 保存・公開などの宛先: 作成済みの表なら期間ID、まだなら 店舗+日付(サーバーが、その日を含む表を作る)。従来の期間IDだけの呼び出しも変わらず使える
  const bucketTarget = periodId ? { periodId, storeId } : { storeId, date: startDate };

  // 日付を動かす。表の範囲内ならそのまま、範囲の外ならその日を含む表を読み込んでから切り替える
  // force: 日付の直接指定は、表の範囲内でも必ずサーバーで引き直す(旧データで期間が重なる日の曖昧さをサーバーが決める)
  // 書き込み中は日付を動かさない(書き込みの結果が、別の日の表に反映されないように)
  async function navigate(next: string, force = false, pickId?: string) {
    if (act.phase === "saving" || dragAct.phase === "saving" || dragWrite.current) return;
    if (!force && !pickId && next >= startDate && next <= endDate) {
      setSelectedDate(next);
      return;
    }
    setNavTo(next);
    const ok = await fetchBoard(next, pickId);
    if (ok) setSelectedDate(next);
    setNavTo((cur) => (cur === next ? null : cur));
  }

  function openEditor(shift: ShiftTarget) {
    if (drag || dragWrite.current) return;
    if (shift.proposedTimes) {
      act.setPhase("idle");
      const proposal = { ...shift, proposedTimes: shift.proposedTimes };
      setDrag(proposal);
      setDragReason("");
      dragAct.setPhase("idle");
      if (published && proposal.proposedTimes.source === "preference") {
        setDrag(null);
        return;
      }
      // 未公開の下書きの時刻変更は、公開・通知をしないので理由の入力なしでそのまま保存する
      const draftTarget = board?.assignments.find((a) => a.employeeId === shift.employeeId && a.date === shift.date && a.slot === (shift.slot ?? 1))?.isDraft;
      if (published && !draftTarget) requestAnimationFrame(() => document.getElementById("sh-drag-reason")?.focus());
      else void saveDrag(proposal);
      return;
    }
    dragAct.setPhase("idle");
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setTarget(shift);
  }

  async function saveDrag(change: ShiftDrag, reason?: string) {
    if (dragWrite.current || !board) return;
    const { employeeId, date, proposedTimes } = change;
    const original = board.assignments.find((shift) => shift.employeeId === employeeId && shift.date === date && shift.slot === (change.slot ?? 1));
    if (!original && proposedTimes.source === "drag") {
      setDrag(null);
      return;
    }
    const { startTime, endTime, breakOffsetMinutes } = proposedTimes;
    const breakStart = original?.plannedBreakStartTime;
    const plannedBreakStartTime = breakStart ? fromMinutes(toMinutes(breakStart) + breakOffsetMinutes) : null;

    dragWrite.current = true;
    try {
      const result = await dragAct.run(() => api("manager/assignments", {
        method: "POST",
        body: {
          ...(periodId ? { periodId } : {}), storeId, employeeId, date, startTime, endTime, reason, slot: change.slot,
          plannedBreakMinutes: original?.plannedBreakMinutes ?? null, plannedBreakStartTime,
          // 下書きだけを動かすつもりの操作は、同時に確定されていたら公開中の勤務を書き換えず失敗させる
          ...(published && original?.isDraft ? { expectedDraft: true } : {}),
        },
      }), original?.isDraft ? "未公開の下書きを保存しました(従業員には通知していません)"
        : published ? "変更を保存し、従業員に通知しました"
        : proposedTimes.source === "preference" ? "希望を下書きに反映しました" : "勤務時間を保存しました");
      if (result.ok) await load();
      if (result.ok || !published || original?.isDraft) setDrag(null);
    } finally {
      dragWrite.current = false;
    }
  }

  // 保存できた順番は、読み直しを待たずに表へ反映する
  function applySavedOrder(ids: string[], version: number) {
    const saved = { ids, version };
    savedOrder.current = saved;
    setBoard((current) => current && withSavedStaffOrder(current, saved));
  }

  async function refreshAfterChange() {
    await Promise.all([load(), onChanged()]);
  }

  function openPublish() {
    dragAct.setPhase("idle");
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    act.setPhase("idle");
    setPublishOpen(true);
  }

  async function publish() {
    const result = await act.run(() => api("manager/publish", { method: "POST", body: bucketTarget }), published ? "シフトを再公開しました" : "シフトを公開しました");
    if (result.ok) {
      setPublishOpen(false);
      await refreshAfterChange();
    }
  }

  function openConfirmDrafts() {
    dragAct.setPhase("idle");
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    act.setPhase("idle");
    setConfirmSnap({ count: draftCount, revision: board?.draftRevision ?? null });
    setConfirmOpen(true);
  }

  // 未公開の下書きだけを、明示的にまとめて確定・公開する(確認した件数と版が今と一致するときだけ。サーバーでも期間のロック内で確認する)
  async function confirmDrafts() {
    if (!confirmSnap?.revision) return;
    const { count, revision } = confirmSnap;
    const result = await act.run(() => api<{ confirmed: number }>("manager/confirm-drafts", { method: "POST", body: { ...bucketTarget, expectedCount: count, expectedRevision: revision } }), `下書き${count}件を確定して公開しました`);
    if (result.ok) {
      setConfirmOpen(false);
      await refreshAfterChange();
    }
  }

  async function reloadAfterDraftChange() {
    setConfirmOpen(false);
    act.setPhase("idle");
    await refreshAfterChange();
  }

  async function applyFixed() {
    dragAct.setPhase("idle");
    const result = await act.run(() => api("manager/apply-fixed", { method: "POST", body: bucketTarget }), "固定勤務を反映しました");
    if (result.ok) await refreshAfterChange();
  }

  async function bulkDraft(path: "reflect-preferences" | "copy-previous-week" | "fill-staffing-gaps") {
    dragAct.setPhase("idle");
    const result = await act.run(() => api<{ saved?: number; created?: number }>(`manager/${path}`, {
      method: "POST",
      body: { ...(periodId ? { periodId } : { storeId }), date: selectedDate ?? initialDate },
    }));
    if (result.ok) {
      const count = result.data.saved ?? result.data.created ?? 0;
      act.setMessage(count ? `${count}件を下書きに追加・反映しました` : path === "fill-staffing-gaps" ? "現在の不足時間に割り当てられる応援希望はありませんでした" : "追加できる勤務はありませんでした");
      await load();
    }
  }

  return (
    <>
      <section aria-labelledby="shift-board-title">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <h2 id="shift-board-title" className="text-lg font-semibold tracking-tight">シフト表</h2>
            <span className="text-sm text-muted-foreground">{published ? `公開済み 第${board.period.publishedVersion}版` : "下書き"}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" id="shift-add-button" variant="outline" className="min-h-11" disabled={board.members.length === 0 || act.phase === "saving"} onClick={() => openEditor({ employeeId: board.members[0].employeeId, date: selectedDate ?? initialDate })}><Plus aria-hidden="true" />勤務を追加</Button>
            {!published && <Button type="button" className="min-h-11" disabled={act.phase === "saving" || !periodId} onClick={openPublish}>公開する</Button>}
          </div>
        </div>
        {!published && (
          <details className="mb-3 rounded-md border border-talmo-divider px-3 py-2">
            <summary className="cursor-pointer text-sm font-medium">一括操作</summary>
            <div className="mt-2 flex flex-wrap gap-2">
              <Button type="button" variant="outline" disabled={act.phase === "saving"} onClick={applyFixed}>固定勤務を反映</Button>
              <Button type="button" variant="outline" disabled={act.phase === "saving"} onClick={() => void bulkDraft("reflect-preferences")}>既存の希望を反映</Button>
              <Button type="button" variant="outline" disabled={act.phase === "saving"} onClick={() => void bulkDraft("copy-previous-week")}>前週をコピー</Button>
              <Button type="button" variant="outline" disabled={act.phase === "saving"} onClick={() => void bulkDraft("fill-staffing-gaps")}>選択日の不足枠を埋める</Button>
            </div>
            <p className="mt-2 text-xs text-muted-foreground">前週の勤務は、表示中の日付を含む週の下書きにコピーします。入力済みの勤務・休み希望は維持します。</p>
            <p className="mt-1 text-xs text-muted-foreground">「不足時のみ勤務可能」を提出したスタッフから、30分〜6時間の不足枠を下書きに追加します。</p>
          </details>
        )}
        {draftCount > 0 && (
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-warn-field-border bg-warn-field px-3 py-2 text-sm text-warn-text" role="status" data-testid="shift-draft-banner">
            <span>未公開の下書きが<strong className="mx-1 tabular-nums" data-testid="shift-draft-count">{draftCount}</strong>件あります。従業員には見えず、通知もされていません。</span>
            <Button type="button" variant="outline" className="min-h-11 bg-card" disabled={act.phase === "saving"} onClick={openConfirmDrafts} data-testid="shift-confirm-drafts">下書き{draftCount}件を確定して公開</Button>
          </div>
        )}
        <div className="mb-3 grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2 sm:flex sm:flex-wrap">
          <Field label="日付を指定して開く" htmlFor="shift-jump-date" className="min-w-0 sm:w-44">
            <Input id="shift-jump-date" type="date" className="min-h-11 w-full min-w-0 max-w-full" min={PREF_MIN_DATE} max={PREF_MAX_DATE} value={selectedDate ?? initialDate} disabled={act.phase === "saving" || dragAct.phase === "saving"}
              onChange={(e) => { if (/^\d{4}-\d{2}-\d{2}$/.test(e.target.value) && e.target.value >= PREF_MIN_DATE && e.target.value <= PREF_MAX_DATE) void navigate(e.target.value, true); }} />
          </Field>
          <Button type="button" variant="outline" className="min-h-11 shrink-0 whitespace-nowrap" disabled={(selectedDate ?? initialDate) === today || act.phase === "saving" || dragAct.phase === "saving"} onClick={() => void navigate(today, true)}>今日へ</Button>
          {(board.overlapping?.length ?? 0) > 1 && (
            <Field label="この日を含むシフト表(旧データ)" htmlFor="shift-overlap-pick" className="col-span-2 min-w-0 sm:w-60">
              <select id="shift-overlap-pick" className={selectCls} value={periodId} disabled={act.phase === "saving"}
                onChange={(e) => void navigate(selectedDate ?? initialDate, true, e.target.value)}>
                {board.overlapping!.map((o) => <option key={o.id} value={o.id}>{md(o.startDate)}〜{md(o.endDate)}</option>)}
              </select>
            </Field>
          )}
          {navTo && <span role="status" className="col-span-2 text-sm text-muted-foreground sm:pb-3">{dayLabel(navTo)}のシフト表を読み込み中…</span>}
        </div>
        {!periodId && <p className="mb-3 text-sm text-muted-foreground" data-testid="shift-board-new">{md(startDate)}〜{md(endDate)}のシフト表はまだ作成されていません。勤務の追加や公開をすると、自動で作成されます。</p>}
        {loadError && <p role="alert" className="mb-3 text-sm text-error-text">{loadError}</p>}
        {!publishOpen && !confirmOpen && <StatusLine phase={act.phase} message={act.message} />}
        <ShiftViews storeId={storeId} board={board} onReload={load} onOrderSaved={applySavedOrder} date={selectedDate ?? initialDate} onDateChange={(date) => void navigate(date)} onEdit={openEditor} drag={drag} holidays={holidays}
          dragNotice={(
            <>
              {published && drag && (
                <form className="flex flex-wrap items-end gap-2 rounded-md border border-talmo-divider bg-talmo-paper p-3"
                  onSubmit={(e) => { e.preventDefault(); void saveDrag(drag, dragReason.trim() || undefined); }}>
                  <Field label={`公開済みの勤務を変更 ${drag.proposedTimes.startTime}〜${drag.proposedTimes.endTime < drag.proposedTimes.startTime ? "翌" : ""}${drag.proposedTimes.endTime}`} htmlFor="sh-drag-reason" className="min-w-48 flex-1">
                    <Input id="sh-drag-reason" placeholder="変更理由(任意)" aria-label="変更理由(任意)" value={dragReason} onChange={(e) => setDragReason(e.target.value)}
                      maxLength={200} disabled={dragAct.phase === "saving"} />
                  </Field>
                  <Button type="submit" disabled={dragAct.phase === "saving"}>保存して通知</Button>
                  <Button type="button" variant="outline" disabled={dragAct.phase === "saving"} onClick={() => { setDrag(null); dragAct.setPhase("idle"); }}>取り消す</Button>
                </form>
              )}
              <StatusLine phase={dragAct.phase} message={dragAct.message} />
            </>
          )} />
        <details className="mt-4 border-t border-talmo-divider">
          <summary className="flex min-h-11 cursor-pointer items-center text-sm font-semibold">法定休日をまとめて指定</summary>
          <LegalHolidayPanel key={selectedDate ?? initialDate} holidays={holidays} defaultDate={selectedDate ?? initialDate} min={addDays(startDate, -6)} max={addDays(endDate, 6)} members={board.members.map((m) => ({ employeeId: m.employeeId, name: m.name }))} />
        </details>
      </section>
      <details className="group border-t border-talmo-divider">
        <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between text-sm font-semibold [&::-webkit-details-marker]:hidden">
          変更履歴
          <ChevronDown className="size-4 text-muted-foreground group-open:rotate-180" aria-hidden="true" />
        </summary>
        {published && <Button type="button" variant="outline" className="mb-3 min-h-11" disabled={act.phase === "saving"} onClick={openPublish}>期間を再公開</Button>}
        {logs.length === 0 ? <p className="pb-3 text-sm text-muted-foreground">履歴はありません</p> : (
          <ul className="divide-y divide-talmo-divider text-sm">
            {[...logs].reverse().map((l) => (
              <li key={l.id} className="py-3">
                <div className="flex flex-wrap justify-between gap-1">
                  <span className="font-semibold">{{ create: "追加", update: "変更", delete: "削除", publish: "公開" }[l.action] ?? l.action}{l.employeeName && `　${l.employeeName}`}{l.date && ` ${dayLabel(l.date)}`}</span>
                  <span className="text-muted-foreground">第{l.version}版</span>
                </div>
                {l.before && <p className="text-xs">変更前 {hhmm(l.before.startAt)}〜{hhmm(l.before.endAt)} ／ 休憩 {l.before.plannedBreakMinutes == null ? "未設定" : `${l.before.plannedBreakMinutes}分`}</p>}
                {l.after && <p className="text-xs">変更後 {hhmm(l.after.startAt)}〜{hhmm(l.after.endAt)} ／ 休憩 {l.after.plannedBreakMinutes == null ? "未設定" : `${l.after.plannedBreakMinutes}分`}</p>}
                {l.reason && <p className="break-words text-xs">変更理由　{l.reason}</p>}
              </li>
            ))}
          </ul>
        )}
      </details>
      {target && <ShiftEditor
        board={board}
        holidays={holidays}
        onHolidaySaved={(date) => setSelectedDate(date)}
        periodId={periodId}
        storeId={storeId}
        target={target}
        onClose={() => { setTarget(null); requestAnimationFrame(() => returnFocus.current?.focus()); }}
        onSaved={async (message) => { act.setMessage(message); act.setPhase("saved"); await refreshAfterChange(); }}
      />}
      <Dialog open={publishOpen} onOpenChange={(open) => { if (act.phase !== "saving") setPublishOpen(open); }}>
        <DialogContent className="w-[calc(100%-2rem)] max-w-sm" onCloseAutoFocus={(e) => { e.preventDefault(); if (returnFocus.current?.isConnected) returnFocus.current.focus(); else document.getElementById("shift-add-button")?.focus(); }}>
          <DialogTitle className="text-foreground">{published ? "シフトを再公開" : "シフトを公開"}</DialogTitle>
          <DialogDescription>{board.period.storeName}の{dayLabel(startDate)}〜{dayLabel(endDate)}、{publicCount}件の勤務を公開し、従業員にお知らせします。</DialogDescription>
          {draftCount > 0 && <p className="text-sm text-warn-text" data-testid="publish-excludes-drafts">未公開の下書き{draftCount}件は含まれません。公開するには「下書きを確定して公開」を使ってください。</p>}
          <StatusLine phase={act.phase} message={act.message} />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={act.phase === "saving"} onClick={() => setPublishOpen(false)}>戻る</Button>
            <Button type="button" disabled={act.phase === "saving"} onClick={publish}>公開して通知</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={confirmOpen} onOpenChange={(open) => { if (act.phase !== "saving") setConfirmOpen(open); }}>
        <DialogContent className="w-[calc(100%-2rem)] max-w-sm" onCloseAutoFocus={(e) => { e.preventDefault(); if (returnFocus.current?.isConnected) returnFocus.current.focus(); else document.getElementById("shift-add-button")?.focus(); }}>
          <DialogTitle className="text-foreground">下書きを確定して公開</DialogTitle>
          <DialogDescription>未公開の下書き{confirmSnap?.count ?? draftCount}件を新しい版として公開し、対象の従業員にお知らせします。公開中の勤務は変わりません。</DialogDescription>
          {confirmStale && <p className="text-sm font-medium text-warn-text" role="alert" data-testid="shift-confirm-drafts-stale">確認後に下書きが変更されました。読み直して内容を確認してください。</p>}
          <StatusLine phase={act.phase} message={act.message} />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={act.phase === "saving"} onClick={() => setConfirmOpen(false)}>戻る</Button>
            {(confirmStale || act.phase === "error") && <Button type="button" variant="outline" disabled={act.phase === "saving"} onClick={() => void reloadAfterDraftChange()} data-testid="shift-confirm-drafts-reload">読み直す</Button>}
            <Button type="button" disabled={act.phase === "saving" || confirmStale || !confirmSnap?.revision || confirmSnap.count === 0} onClick={confirmDrafts} data-testid="shift-confirm-drafts-submit">確定して通知</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

const ISSUE_LABEL: Record<string, string> = { clock_out_missing: "退勤の打刻漏れ", break_open: "休憩終了の打刻漏れ", no_punch: "打刻なし", split_punch_missing: "打刻がない勤務枠あり", slot_punch_order: "勤務枠の打刻順序を確認", pending_correction: "修正申請の確認待ち", punch_review: "打刻の確認待ち" };
const PUNCH_TYPE_LABEL: Record<string, string> = { clock_in: "出勤", break_start: "休憩開始", break_end: "休憩終了", clock_out: "退勤" };

function useAttendance(storeId: string, period: { startDate: string; endDate: string }) {
  const [data, setData] = useState<AttBoard | null>(null);
  const load = useCallback(async () => {
    const r = await api<AttBoard>(`manager/attendance?storeId=${storeId}&from=${period.startDate}&to=${period.endDate}`);
    if (r.ok) setData(r.data);
  }, [storeId, period.startDate, period.endDate]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);
  return { data, load };
}

function Attendance({ storeId, period }: { storeId: string; period: { startDate: string; endDate: string } }) {
  const { data } = useAttendance(storeId, period);
  if (!data) return <p className="text-sm">読み込み中…</p>;
  return (
    <Section title="シフトと実績の差・漏れ・日またぎ・応援">
      <p className="mb-2 text-sm">確認待ち <b data-testid="needs-review">{data.summary.needsReview}</b>件 / 打刻なし {data.summary.noPunch}件 / 全{data.summary.total}件</p>
      {data.rows.length === 0 ? <p className="text-sm text-muted-foreground">この期間の勤怠はありません</p> : (
        <ul className="flex flex-col gap-2">
          {data.rows.map((r) => (
            <li key={`${r.employeeId}${r.workDate}`} className="border-b border-border pb-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="font-semibold">{r.employeeName} {dayLabel(r.workDate)}</span>
                <span className="flex flex-wrap gap-1">
                  {r.overnight && <StateBadge kind="info">日またぎ</StateBadge>}
                  {r.support && <StateBadge kind="info">応援</StateBadge>}
                  {r.source === "correction" && <StateBadge kind="info">修正反映</StateBadge>}
                  {r.closed && <StateBadge kind="done">締め済み</StateBadge>}
                  {(r.restShortageMinutes ?? 0) > 0 && <StateBadge kind="warn">打刻上の休憩が最低{r.restShortageMinutes}分不足</StateBadge>}
                  {r.issues.map((i) => <StateBadge key={i} kind={i === "no_punch" ? "warn" : "error"}>{ISSUE_LABEL[i]}</StateBadge>)}
                </span>
              </div>
              <dl className="mt-1 grid grid-cols-2 gap-x-2 text-xs sm:grid-cols-4">
                <div>
                  <dt className="text-muted-foreground">シフト</dt><dd className="tabular-nums">{r.plannedShifts.length ? r.plannedShifts.map((shift) => `${hhmm(shift.start)}〜${hhmm(shift.end)}`).join(" / ") : "なし"}</dd>
                  {r.shiftStart && <dd className="text-muted-foreground">{r.plannedWorkMinutes === null ? "予定休憩 未設定" : `休憩${r.plannedBreakMinutes}分 ／ 実働予定 ${minutesLabel(r.plannedWorkMinutes)}`}</dd>}
                </div>
                <div><dt className="text-muted-foreground">実績</dt><dd className="tabular-nums">{hhmm(r.clockIn)}〜{hhmm(r.clockOut)}</dd>{r.offDuty.length > 0 && <dd className="text-muted-foreground">勤務の間 {r.offDuty.map((gap) => `${hhmm(gap.start)}〜${hhmm(gap.end)}`).join(" / ")}</dd>}</div>
                <div><dt className="text-muted-foreground">休憩/労働</dt><dd className="tabular-nums">{r.breakMinutes}分 / {minutesLabel(r.workMinutes)}</dd></div>
                <div><dt className="text-muted-foreground">差(実績−シフト)</dt><dd className="tabular-nums">{r.diffMinutes == null ? "-" : `${r.diffMinutes > 0 ? "+" : ""}${r.diffMinutes}分`}</dd></div>
              </dl>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function Corrections({ storeId, period }: { storeId: string; period: { startDate: string; endDate: string } }) {
  const { data, load } = useAttendance(storeId, period);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const act = useAction();
  async function decide(id: string, decision: "approve" | "reject") {
    const r = await act.run(() => api("manager/corrections/decide", { method: "POST", body: { id, decision, note: notes[id] || undefined } }), decision === "approve" ? "承認しました" : "却下しました");
    if (r.ok) await load();
  }
  async function confirmReview(id: string) {
    const r = await act.run(() => api("manager/punch-reviews/confirm", { method: "POST", body: { id } }), "打刻を確認しました");
    if (r.ok) await load();
  }
  if (!data) return <p className="text-sm">読み込み中…</p>;
  return (
    <Section title="打刻の確認・修正申請の承認・却下">
      <h3 className="text-sm font-semibold">打刻の確認(シフトから60分を超える・シフトがない打刻)</h3>
      {data.pendingPunchReviews.length === 0 ? <p className="mb-3 text-sm text-muted-foreground">確認待ちの打刻はありません</p> : (
        <ul className="mb-4 flex flex-col gap-3">
          {data.pendingPunchReviews.map((p) => (
            <li key={p.id} className="border-l-4 border-warn-field-border pl-3 text-sm" data-testid="punch-review">
              <div className="flex justify-between gap-2"><span className="font-semibold">{p.employeeName} {dayLabel(p.workDate)} {PUNCH_TYPE_LABEL[p.type] ?? p.type} {hhmm(p.occurredAt)}</span><StateBadge kind="warn">確認待ち</StateBadge></div>
              <p className="mt-1 text-xs">{p.reason === "no_shift" ? "公開シフトがない日の打刻です" : `公開シフトの時刻から${p.deviationMinutes ?? "?"}分ずれています`}。実際の時刻と違う場合は、本人に修正申請を依頼してください。</p>
              <div className="mt-2"><Button size="sm" disabled={act.phase === "saving"} onClick={() => confirmReview(p.id)} aria-label={`${p.employeeName}の打刻を確認済みにする`}>この打刻でよい(確認済みにする)</Button></div>
            </li>
          ))}
        </ul>
      )}
      <h3 className="text-sm font-semibold">修正申請</h3>
      {data.pendingCorrections.length === 0 ? <p className="text-sm text-muted-foreground">確認待ちの申請はありません</p> : (
        <ul className="flex flex-col gap-3">
          {data.pendingCorrections.map((c) => (
            <li key={c.id} className="border-l-4 border-warn-field-border pl-3 text-sm">
              <div className="flex justify-between gap-2"><span className="font-semibold">{c.employeeName} {dayLabel(c.workDate)}</span><StateBadge kind="warn">確認待ち</StateBadge></div>
              {c.slotEdit ? <SlotPunchDetails edit={c.slotEdit} /> : (
                <p className="mt-1 text-xs">出勤 {c.proposedClockIn ? `${jstDay(c.proposedClockIn)} ${hhmm(c.proposedClockIn)}` : "変更なし"} / 退勤 {c.proposedClockOut ? `${jstDay(c.proposedClockOut)} ${hhmm(c.proposedClockOut)}` : "変更なし"}{c.proposedBreakMinutes != null && ` / 休憩${c.proposedBreakMinutes}分`}</p>
              )}
              <p className="mt-1 break-words">理由: {c.reason}</p>
              <Field label="コメント(却下は必須)" htmlFor={`note-${c.id}`} className="mt-2">
                <Input id={`note-${c.id}`} maxLength={200} value={notes[c.id] ?? ""} onChange={(e) => setNotes({ ...notes, [c.id]: e.target.value })} />
              </Field>
              <div className="mt-2 flex gap-2">
                <Button size="sm" disabled={act.phase === "saving"} onClick={() => decide(c.id, "approve")}>承認</Button>
                <Button size="sm" variant="destructive" disabled={act.phase === "saving"} onClick={() => decide(c.id, "reject")}>却下</Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <StatusLine phase={act.phase} message={act.message} />
    </Section>
  );
}

function Closing({ storeId, period }: { storeId: string; period: { startDate: string; endDate: string } }) {
  const { data, load } = useAttendance(storeId, period);
  const act = useAction();
  async function close() {
    const r = await act.run(() => api<{ alreadyClosed: boolean; recordCount: number }>("manager/close", { method: "POST", body: { storeId, periodStart: period.startDate, periodEnd: period.endDate } }), "勤怠を締めました(確定)");
    if (r.ok) await load();
  }
  if (!data) return <p className="text-sm">読み込み中…</p>;
  const closed = data.closes.some((c) => c.periodStart === period.startDate && c.periodEnd === period.endDate);
  return (
    <Section title="対象期間の勤怠を締める">
      <p className="text-sm">対象期間: {period.startDate}〜{period.endDate}</p>
      <p className="mt-1 flex flex-wrap items-center gap-2 text-sm">
        状態: {closed ? <StateBadge kind="done">締め済み</StateBadge> : data.summary.needsReview > 0 ? <StateBadge kind="error">要確認 {data.summary.needsReview}件</StateBadge> : <StateBadge kind="ok">締められます</StateBadge>}
      </p>
      {!closed && data.summary.needsReview > 0 && <p className="mt-1 text-sm text-error-text">打刻漏れ・修正申請の確認待ちを解消すると締められます。</p>}
      <Button className="mt-3 h-12 w-full sm:w-auto" disabled={closed || data.summary.needsReview > 0 || act.phase === "saving"} onClick={close}>この期間の勤怠を締める</Button>
      <StatusLine phase={act.phase} message={act.message} />
      {data.closes.length > 0 && (
        <div className="mt-3">
          <h3 className="text-sm font-semibold">締め履歴</h3>
          <ul className="mt-1 text-sm">{data.closes.map((c) => <li key={c.id}>{c.periodStart}〜{c.periodEnd}</li>)}</ul>
        </div>
      )}
    </Section>
  );
}
