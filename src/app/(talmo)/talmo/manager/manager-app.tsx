"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { isValidDate, isValidTime, shiftInstants } from "@/lib/talmo/time";
import { type PlannedBreak, plannedWork, statutoryBreakMinutes } from "@/lib/talmo/shiftWork";
import { Field, Section, StateBadge, StatusLine, TabShell, api, dayLabel, hhmm, jstDay, minutesLabel, selectCls, useAction } from "../kit";
import { StaffingEditor } from "../staffing-editor";
import { ShiftVisibilityPanel } from "../shift-visibility-panel";
import { PunchDisplayPanel } from "../punch-display-panel";
import { ShiftViews, type BoardDay } from "./shift-views";
import { AccountsPanel } from "../accounts-panel";

type StoreInfo = { id: string; name: string; requiredHeadcount: number; staffingSlotCount: number; periods: { id: string; startDate: string; endDate: string; status: string; publishedVersion: number; submitDeadline: string | null }[] };
type Board = {
  period: { id: string; storeId: string; storeName: string; startDate: string; endDate: string; status: string; publishedVersion: number };
  members: { employeeId: string; name: string; kind: string }[];
  preferences: { employeeId: string; date: string; kind: string; startTime: string | null; endTime: string | null; note: string | null }[];
  fixedShifts: { employeeId: string; weekday: number; startTime: string; endTime: string }[];
  assignments: (PlannedBreak & { id: string; employeeId: string; date: string; startAt: string; endAt: string })[];
  staffingBasis: "weekday_time" | "legacy_store" | "none";
  days: BoardDay[];
};
type LoggedShift = { startAt: string; endAt: string; plannedBreakMinutes?: number | null };
type ChangeLog = { id: string; action: string; employeeName: string; date: string | null; before: LoggedShift | null; after: LoggedShift | null; version: number; reason: string | null; createdAt: string };
type Row = {
  employeeId: string; employeeName: string; workDate: string; shiftStart: string | null; shiftEnd: string | null;
  plannedBreakMinutes: number | null; plannedWorkMinutes: number | null; restShortageMinutes: number | null;
  clockIn: string | null; clockOut: string | null; breakMinutes: number; workMinutes: number; nightMinutes: number;
  overnight: boolean; support: boolean; source: string; diffMinutes: number | null; issues: string[]; closed: boolean;
};
type AttBoard = {
  rows: Row[];
  pendingCorrections: { id: string; employeeName: string; workDate: string; reason: string; proposedClockIn: string | null; proposedClockOut: string | null; proposedBreakMinutes: number | null }[];
  pendingPunchReviews: { id: string; employeeName: string; workDate: string; type: string; occurredAt: string; reason: string; deviationMinutes: number | null }[];
  closes: { id: string; periodStart: string; periodEnd: string; closedAt: string }[];
  summary: { needsReview: number; noPunch: number; total: number };
};

export function ManagerApp() {
  const [stores, setStores] = useState<StoreInfo[] | null>(null);
  const [storeId, setStoreId] = useState("");
  const [periodId, setPeriodId] = useState("");
  const loadStores = useCallback(async () => {
    const r = await api<StoreInfo[]>("manager/stores");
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
  const period = store?.periods.find((p) => p.id === periodId) ?? store?.periods[0];
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPeriodId(store?.periods[0]?.id ?? "");
  }, [storeId, store?.periods]);

  if (!stores) return <p className="text-sm">読み込み中…</p>;
  if (stores.length === 0) return <p className="text-sm text-muted-foreground">担当店舗がありません</p>;
  return (
    <div className="flex flex-col gap-3">
      <Section title="店舗と期間(対象期間)">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="店舗" htmlFor="mgr-store">
            <select id="mgr-store" className={selectCls} value={storeId} onChange={(e) => setStoreId(e.target.value)}>
              {stores.map((s) => <option key={s.id} value={s.id}>{s.name}({s.staffingSlotCount > 0 ? `必要人数 設定${s.staffingSlotCount}件` : s.requiredHeadcount > 0 ? `必要${s.requiredHeadcount}人/日・従来設定` : "必要人数 未設定"})</option>)}
            </select>
          </Field>
          <Field label="シフト期間" htmlFor="mgr-period">
            <select id="mgr-period" className={selectCls} value={period?.id ?? ""} onChange={(e) => setPeriodId(e.target.value)} disabled={!store?.periods.length}>
              {store?.periods.length ? store.periods.map((p) => <option key={p.id} value={p.id}>{p.startDate}〜{p.endDate}({p.status === "published" ? `公開済み第${p.publishedVersion}版` : "作成中"}{p.submitDeadline ? ` / 提出締切 ${new Date(p.submitDeadline).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })}` : ""})</option>) : <option value="">期間がありません</option>}
            </select>
          </Field>
        </div>
        <NewPeriod storeId={storeId} onCreated={async () => { await loadStores(); }} />
      </Section>
      <TabShell
        key={period ? "with-period" : "no-period"}
        tabs={[
          ...(period
            ? [
                { value: "shift", label: "シフト作成", content: <ShiftBuilder key={period.id} periodId={period.id} onChanged={loadStores} /> },
                { value: "att", label: "勤怠確認", content: <Attendance key={`a${period.id}`} storeId={storeId} period={period} /> },
                { value: "fix", label: "修正申請", content: <Corrections key={`c${period.id}`} storeId={storeId} period={period} /> },
                { value: "close", label: "勤怠締め", content: <Closing key={`x${period.id}`} storeId={storeId} period={period} /> },
              ]
            : []),
          { value: "staffing", label: "必要人数", content: <StaffingEditor key={`st${storeId}`} onSaved={loadStores} /> },
          { value: "visibility", label: "シフト公開範囲", content: <ShiftVisibilityPanel /> },
          { value: "qr", label: "打刻QR表示", content: <PunchDisplayPanel /> },
          { value: "accounts", label: "メンバー招待", content: <AccountsPanel isPayroll={false} /> },
        ]}
      />
    </div>
  );
}

function NewPeriod({ storeId, onCreated }: { storeId: string; onCreated: () => Promise<void> }) {
  const [f, setF] = useState({ startDate: "", endDate: "", submitDeadline: "" });
  const act = useAction();
  async function create(e: React.FormEvent) {
    e.preventDefault();
    const r = await act.run(() => api("manager/periods", { method: "POST", body: { storeId, startDate: f.startDate, endDate: f.endDate, submitDeadline: f.submitDeadline || null } }), "期間を作成しました(従業員へ募集開始を通知しました)");
    if (r.ok) await onCreated();
  }
  return (
    <form onSubmit={create} className="mt-3 grid items-end gap-2 sm:grid-cols-4">
      <Field label="新しい期間の開始日" htmlFor="np-start"><Input id="np-start" type="date" value={f.startDate} required onChange={(e) => { setF({ ...f, startDate: e.target.value }); act.markUnsaved(); }} /></Field>
      <Field label="終了日" htmlFor="np-end"><Input id="np-end" type="date" value={f.endDate} required onChange={(e) => { setF({ ...f, endDate: e.target.value }); act.markUnsaved(); }} /></Field>
      <Field label="希望の提出締切(任意・日本時間)" htmlFor="np-deadline"><Input id="np-deadline" type="datetime-local" value={f.submitDeadline} onChange={(e) => { setF({ ...f, submitDeadline: e.target.value }); act.markUnsaved(); }} /></Field>
      <Button type="submit" variant="outline" className="h-10" disabled={act.phase === "saving"}>期間を作成</Button>
      <div className="sm:col-span-4"><StatusLine phase={act.phase} message={act.message} /></div>
    </form>
  );
}

function ShiftBuilder({ periodId, onChanged }: { periodId: string; onChanged: () => Promise<void> }) {
  const [board, setBoard] = useState<Board | null>(null);
  const [logs, setLogs] = useState<ChangeLog[]>([]);
  const [f, setF] = useState({ employeeId: "", date: "", startTime: "10:00", endTime: "19:00", breakMinutes: "", breakStart: "", reason: "" });
  const act = useAction();
  const load = useCallback(async () => {
    const [b, l] = await Promise.all([api<Board>(`manager/board?periodId=${periodId}`), api<ChangeLog[]>(`manager/changes?periodId=${periodId}`)]);
    if (b.ok) {
      setBoard(b.data);
      setF((cur) => {
        if (cur.employeeId && cur.date) return cur;
        const employeeId = cur.employeeId || b.data.members[0]?.employeeId || "";
        const date = cur.date || b.data.period.startDate;
        const shift = b.data.assignments.find((a) => a.employeeId === employeeId && a.date === date);
        return {
          ...cur, employeeId, date,
          startTime: shift ? hhmm(shift.startAt) : cur.startTime,
          endTime: shift ? hhmm(shift.endAt) : cur.endTime,
          breakMinutes: shift?.plannedBreakMinutes?.toString() ?? "",
          breakStart: shift?.plannedBreakStartTime ?? "",
        };
      });
    }
    if (l.ok) setLogs(l.data);
  }, [periodId]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);
  const nameOf = useMemo(() => new Map(board?.members.map((m) => [m.employeeId, m.name])), [board]);
  if (!board) return <p className="text-sm">読み込み中…</p>;
  const published = board.period.status === "published";

  const plan = { plannedBreakMinutes: f.breakMinutes === "" ? null : Number(f.breakMinutes), plannedBreakStartTime: f.breakStart || null };
  const interval = isValidDate(f.date) && isValidTime(f.startTime) && isValidTime(f.endTime) ? shiftInstants(f.date, f.startTime, f.endTime) : null;
  const work = interval ? plannedWork(interval.startAt, interval.endAt, plan) : null;
  const shortage = work ? Math.max(0, statutoryBreakMinutes(work.workMinutes) - (plan.plannedBreakMinutes ?? 0)) : 0;
  const assignments = board.assignments;
  function selectShift(employeeId: string, date: string) {
    const shift = assignments.find((a) => a.employeeId === employeeId && a.date === date);
    setF((cur) => ({
      ...cur, employeeId, date,
      startTime: shift ? hhmm(shift.startAt) : cur.startTime,
      endTime: shift ? hhmm(shift.endAt) : cur.endTime,
      breakMinutes: shift?.plannedBreakMinutes?.toString() ?? "",
      breakStart: shift?.plannedBreakStartTime ?? "",
    }));
    act.markUnsaved();
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const { employeeId, date, startTime, endTime, reason } = f;
    const r = await act.run(() => api("manager/assignments", { method: "POST", body: { periodId, employeeId, date, startTime, endTime, ...plan, reason: reason || undefined } }), published ? "変更しました(新しい版を公開・履歴に保存)" : "シフトを保存しました(未公開)");
    if (r.ok) { setF((c) => ({ ...c, reason: "" })); await load(); await onChanged(); }
  }
  async function remove(employeeId: string, date: string) {
    const reason = published ? window.prompt("公開後の削除の理由を入力してください") : undefined;
    if (published && !reason) return;
    const r = await act.run(() => api("manager/assignments/delete", { method: "POST", body: { periodId, employeeId, date, reason } }), "削除しました");
    if (r.ok) { await load(); await onChanged(); }
  }
  async function simple(path: string, ok: string) {
    const r = await act.run(() => api(path, { method: "POST", body: { periodId } }), ok);
    if (r.ok) { await load(); await onChanged(); }
  }

  return (
    <>
      <Section title="シフトの作成と公開">
        <p className="mb-2 flex flex-wrap items-center gap-2 text-sm">
          状態: {published ? <StateBadge kind="done">公開済み 第{board.period.publishedVersion}版</StateBadge> : <StateBadge kind="warn">作成中(未公開)</StateBadge>}
        </p>
        <form onSubmit={save} className="grid gap-2 sm:grid-cols-5">
          <Field label="従業員" htmlFor="sh-emp" className="sm:col-span-2">
            <select id="sh-emp" className={selectCls} value={f.employeeId} onChange={(e) => selectShift(e.target.value, f.date)}>
              {board.members.map((m) => <option key={m.employeeId} value={m.employeeId}>{m.name}{m.kind === "support" ? "(応援)" : ""}</option>)}
            </select>
          </Field>
          <Field label="日付" htmlFor="sh-date"><Input id="sh-date" type="date" min={board.period.startDate} max={board.period.endDate} value={f.date} onChange={(e) => selectShift(f.employeeId, e.target.value)} required /></Field>
          <Field label="開始" htmlFor="sh-start"><Input id="sh-start" type="time" value={f.startTime} onChange={(e) => { setF({ ...f, startTime: e.target.value }); act.markUnsaved(); }} required /></Field>
          <Field label="終了(開始以前は翌日)" htmlFor="sh-end"><Input id="sh-end" type="time" value={f.endTime} onChange={(e) => { setF({ ...f, endTime: e.target.value }); act.markUnsaved(); }} required /></Field>
          <Field label="予定休憩（分・任意）" htmlFor="sh-break"><Input id="sh-break" type="number" inputMode="numeric" min={0} max={1439} placeholder="未設定" value={f.breakMinutes} onChange={(e) => { const breakMinutes = e.target.value; setF({ ...f, breakMinutes, breakStart: Number(breakMinutes) > 0 ? f.breakStart : "" }); act.markUnsaved(); }} /></Field>
          <Field label="休憩開始（任意）" htmlFor="sh-break-start"><Input id="sh-break-start" type="time" value={f.breakStart} disabled={Number(f.breakMinutes) <= 0} onChange={(e) => { setF({ ...f, breakStart: e.target.value }); act.markUnsaved(); }} /></Field>
          <p className="self-center text-sm text-muted-foreground sm:col-span-3" aria-live="polite">
            {work ? <>予定実働 {minutesLabel(work.workMinutes)}{shortage > 0 && <strong className="ml-2 text-warn-text">休憩が最低{shortage}分不足</strong>}</>
              : f.breakMinutes === "" ? "空欄は未設定、休憩がない勤務は0分を入力" : "休憩が勤務の途中に収まるか確認してください"}
          </p>
          {published && (
            <Field label="変更理由(公開後は必須)" htmlFor="sh-reason" className="sm:col-span-5"><Input id="sh-reason" value={f.reason} maxLength={200} onChange={(e) => { setF({ ...f, reason: e.target.value }); act.markUnsaved(); }} /></Field>
          )}
          <div className="flex flex-wrap gap-2 sm:col-span-5">
            <Button type="submit" disabled={act.phase === "saving"}>シフトを保存</Button>
            {!published && <Button type="button" variant="outline" disabled={act.phase === "saving"} onClick={() => simple("manager/apply-fixed", "固定勤務を反映しました")}>固定勤務を反映</Button>}
            <Button type="button" variant="secondary" disabled={act.phase === "saving"} onClick={() => simple("manager/publish", published ? "新しい版を公開しました" : "公開しました")}>{published ? "再公開" : "公開する"}</Button>
          </div>
        </form>
        <StatusLine phase={act.phase} message={act.message} />
      </Section>

      <Section title="必要人数との比較(月間・週間・日別)">
        <ShiftViews board={board} nameOf={nameOf} onRemove={remove} busy={act.phase === "saving"} />
      </Section>

      <Section title="公開後の変更履歴">
        {logs.length === 0 ? <p className="text-sm text-muted-foreground">履歴はありません</p> : (
          <ul className="flex flex-col gap-2 text-sm">
            {[...logs].reverse().map((l) => (
              <li key={l.id} className="border-b border-border pb-3">
                <div className="flex flex-wrap justify-between gap-1">
                  <span className="font-semibold">{{ create: "追加", update: "変更", delete: "削除", publish: "公開" }[l.action] ?? l.action}{l.employeeName && `: ${l.employeeName}`}{l.date && ` ${dayLabel(l.date)}`}</span>
                  <span className="text-muted-foreground">第{l.version}版</span>
                </div>
                {l.before && <p className="text-xs">変更前 {hhmm(l.before.startAt)}〜{hhmm(l.before.endAt)} ／ 休憩 {l.before.plannedBreakMinutes == null ? "未設定" : `${l.before.plannedBreakMinutes}分`}</p>}
                {l.after && <p className="text-xs">変更後 {hhmm(l.after.startAt)}〜{hhmm(l.after.endAt)} ／ 休憩 {l.after.plannedBreakMinutes == null ? "未設定" : `${l.after.plannedBreakMinutes}分`}</p>}
                {l.reason && <p className="break-words text-xs">理由: {l.reason}</p>}
              </li>
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}

const ISSUE_LABEL: Record<string, string> = { clock_out_missing: "退勤の打刻漏れ", break_open: "休憩終了の打刻漏れ", no_punch: "打刻なし", pending_correction: "修正申請の確認待ち", punch_review: "打刻の確認待ち" };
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
                  <dt className="text-muted-foreground">シフト</dt><dd className="tabular-nums">{r.shiftStart ? `${hhmm(r.shiftStart)}〜${hhmm(r.shiftEnd)}` : "なし"}</dd>
                  {r.shiftStart && <dd className="text-muted-foreground">{r.plannedWorkMinutes === null ? "予定休憩 未設定" : `休憩${r.plannedBreakMinutes}分 ／ 実働予定 ${minutesLabel(r.plannedWorkMinutes)}`}</dd>}
                </div>
                <div><dt className="text-muted-foreground">実績</dt><dd className="tabular-nums">{hhmm(r.clockIn)}〜{hhmm(r.clockOut)}</dd></div>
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
              <p className="mt-1 text-xs">申請: 出勤 {c.proposedClockIn ? `${jstDay(c.proposedClockIn)} ${hhmm(c.proposedClockIn)}` : "変更なし"} / 退勤 {c.proposedClockOut ? `${jstDay(c.proposedClockOut)} ${hhmm(c.proposedClockOut)}` : "変更なし"}{c.proposedBreakMinutes != null && ` / 休憩${c.proposedBreakMinutes}分`}</p>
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
