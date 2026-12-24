"use client";

/**
 * シフトの月間・週間・日別の表示。各日の必要人数(曜日・時間帯別の設定)と現在の配置人数を比べ、不足を文字と色の両方で示す。
 * 不足の判定そのものはサーバー(getStoreBoard)が行い、ここは表示だけを担う。
 */
import { useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ShiftPattern } from "@/lib/talmo/shiftPatterns";
import { minutesRangeLabel, type CoverageSegment } from "@/lib/talmo/staffing";
import { DEFAULT_SHIFT_TIME_STEP, allOnShiftTimeGrid } from "@/lib/talmo/shiftTimeStep";
import { type PlannedBreak, sumPlannedShifts, statutoryBreakMinutes } from "@/lib/talmo/shiftWork";
import { StatusLine, dayLabel, hhmm, jstDay, yen } from "../kit";
import { ShiftTimeline } from "./shift-timeline";
import { ShiftGrid } from "./shift-grid";
import { HolidayRowAction } from "./holiday-row-action";
import type { LegalHolidays } from "./use-legal-holidays";
import type { ShiftTarget } from "./shift-editor";

export type BoardDay = { date: string; weekday: number; assigned: number; required: number; shortage: number; unplacedBreaks?: number; gaps: CoverageSegment[]; segments: CoverageSegment[] };
export type BoardView = {
  period: { startDate: string; endDate: string; status: string };
  staffingBasis: "weekday_time" | "legacy_store" | "none";
  days: BoardDay[];
  patterns: ShiftPattern[];
  /** 店舗の勤務時間の刻み(分)。未設定の店舗は15 */
  shiftTimeStepMinutes?: number;
  positions: string[];
  positionsByDay: { name: string; days: BoardDay[] }[];
  conflicts: { shiftId: string; startAt: string; endAt: string }[];
  planningCost: { hourlyRate: number; dailyBudget: number | null; days: { date: string; amount: number; minutes: number; unknownBreaks: number }[] } | null;
  members: { employeeId: string; name: string; kind: string }[];
  assignments: (PlannedBreak & { id: string; employeeId: string; date: string; slot: number; startAt: string; endAt: string; fromPreference?: boolean; /** 公開済みの期間で、まだ公開していない下書き */ isDraft?: boolean; position: string | null })[];
  preferences: { employeeId: string; date: string; kind: string; startTime: string | null; endTime: string | null }[];
};

type ViewKind = "month" | "week" | "day";
const VIEW_LABEL: Record<ViewKind, string> = { month: "月間", week: "週間", day: "日別" };
const WEEK_HEADS = ["日", "月", "火", "水", "木", "金", "土"];

const addDays = (date: string, n: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const weekdayNo = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();
const monthOf = (date: string) => date.slice(0, 7);
const monthDays = (month: string) => {
  const last = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
  return Array.from({ length: last }, (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`);
};

/**
 * 人数の文言。時間帯別の判定では、日の「必要」は時間帯ごとの必要人数の最大、「配置」は必要人数のある時間帯ごとの配置人数の最小
 * (時間帯ごとの内訳は日別表示の表にある)。従来の1日あたりの判定では、その日の配置人数と必要人数。
 */
function countText(day: BoardDay, basis: BoardView["staffingBasis"]) {
  return basis === "legacy_store" ? `必要${day.required}人 / 配置${day.assigned}人` : `最大必要${day.required}人 / 最少配置${day.assigned}人`;
}

/** 不足の表示(色だけに頼らず「不足」の文字と記号を付ける) */
function StaffingStatus({ day }: { day: BoardDay }) {
  if (day.required === 0) return null;
  return day.shortage > 0 ? <span className="rounded-sm bg-[#c0392b] px-1.5 py-0.5 font-bold text-white">不足{day.shortage}人</span> : <span className="font-medium text-primary">充足</span>;
}

export function ShiftViews({
  board,
  date: anchor,
  onDateChange,
  onEdit,
  drag,
  dragNotice,
  holidays,
}: {
  holidays?: LegalHolidays;
  board: BoardView;
  date: string;
  onDateChange: (date: string) => void;
  onEdit: (target: ShiftTarget) => void;
  drag: ShiftTarget | null;
  dragNotice: React.ReactNode;
}) {
  const { startDate, endDate } = board.period;
  // スマホは日別の確認が主。この画面は店長の取得後にだけ描画されるので、初回描画で画面幅(CSSと同じ768px)を読んでよい
  const [view, setView] = useState<ViewKind>(() => (typeof window !== "undefined" && window.matchMedia("(max-width: 767px)").matches ? "day" : "month"));
  const dayHeading = useRef<HTMLHeadingElement>(null);
  const byDate = useMemo(() => new Map(board.days.map((d) => [d.date, d])), [board.days]);
  const assignmentsByDate = useMemo(() => {
    const days = new Map<string, BoardView["assignments"]>();
    for (const shift of board.assignments) {
      const assignments = days.get(shift.date);
      if (assignments) assignments.push(shift);
      else days.set(shift.date, [shift]);
    }
    return days;
  }, [board.assignments]);
  const staffNames = useMemo(() => new Map(board.members.map((m) => [m.employeeId, m.name])), [board.members]);
  const inPeriod = (date: string) => date >= startDate && date <= endDate;
  const clamp = (date: string) => (date < startDate ? startDate : date > endDate ? endDate : date);

  const total = board.days.filter((d) => d.shortage > 0).length;
  const go = (n: number) => onDateChange(clamp(addDays(anchor, n)));
  const goMonth = (n: number) => {
    const [y, m] = monthOf(anchor).split("-").map(Number);
    const next = new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 10);
    onDateChange(clamp(next));
  };

  const heading =
    view === "month" ? `${monthOf(anchor).replace("-", "年")}月` : view === "week" ? `${dayLabel(addDays(anchor, -weekdayNo(anchor)))}〜${dayLabel(addDays(anchor, 6 - weekdayNo(anchor)))}` : dayLabel(anchor);
  const prevDisabled = view === "month" ? monthOf(anchor) <= monthOf(startDate) : view === "week" ? addDays(anchor, -weekdayNo(anchor)) <= startDate : anchor <= startDate;
  const nextDisabled = view === "month" ? monthOf(anchor) >= monthOf(endDate) : view === "week" ? addDays(anchor, 6 - weekdayNo(anchor)) >= endDate : anchor >= endDate;
  const step = (n: number) => (view === "month" ? goMonth(n) : view === "week" ? go(7 * n) : go(n));
  function openDay(date: string) {
    onDateChange(date);
    setView("day");
    requestAnimationFrame(() => dayHeading.current?.focus());
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="group" aria-label="表示の切り替え" className="inline-flex rounded-lg bg-talmo-paper p-1">
          {(Object.keys(VIEW_LABEL) as ViewKind[]).map((k) => (
            <button
              key={k}
              type="button"
              aria-pressed={view === k}
              onClick={() => setView(k)}
              className={`min-h-9 min-w-16 rounded-md px-3 text-sm font-bold focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none ${view === k ? "bg-primary text-white shadow-sm" : "text-muted-foreground hover:text-primary"}`}
            >
              {VIEW_LABEL[k]}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <Button type="button" size="icon" variant="ghost" className="size-11" disabled={prevDisabled} onClick={() => step(-1)} aria-label="前へ"><ChevronLeft aria-hidden="true" /></Button>
          <span className="min-w-28 text-center text-sm font-bold" aria-live="polite" data-testid="shift-view-heading">{heading}</span>
          <Button type="button" size="icon" variant="ghost" className="size-11" disabled={nextDisabled} onClick={() => step(1)} aria-label="次へ"><ChevronRight aria-hidden="true" /></Button>
        </div>
      </div>
      {dragNotice}
      {board.conflicts.length > 0 && <p className="text-sm text-warn-text">他店舗との勤務時間の重複 {new Set(board.conflicts.map((c) => c.shiftId)).size}件</p>}
      {board.staffingBasis !== "none" && total > 0 && <p className="text-sm text-warn-text" data-testid="shift-shortage-total">期間内の人員不足　{total}日</p>}

      {view !== "day" && (
        <div className="hidden md:block">
          <ShiftGrid board={board} label={heading} selected={anchor} byDate={byDate} inPeriod={inPeriod} holidays={holidays} drag={drag} onEdit={onEdit} onOpenDay={openDay}
            dates={view === "month" ? monthDays(monthOf(anchor)) : Array.from({ length: 7 }, (_, i) => addDays(addDays(anchor, -weekdayNo(anchor)), i))} />
        </div>
      )}
      {view === "month" && <div className="md:hidden"><MonthGrid month={monthOf(anchor)} selected={anchor} byDate={byDate} inPeriod={inPeriod} basis={board.staffingBasis} assignmentsByDate={assignmentsByDate} prefDates={new Set(board.preferences.map((p) => p.date))} onPick={openDay} /></div>}
      {view === "week" && (
        <ul className="divide-y divide-talmo-divider md:hidden" data-testid="shift-week">
          {Array.from({ length: 7 }, (_, i) => addDays(addDays(anchor, -weekdayNo(anchor)), i)).map((date) => {
            const day = byDate.get(date);
            const shifts = assignmentsByDate.get(date) ?? [];
            return <li key={date}>
              {day ? (
                <button type="button" className="grid min-h-14 w-full gap-2 py-3 text-left text-sm hover:text-primary" onClick={() => openDay(date)}>
                  <span className="flex items-center justify-between gap-2">
                    <span className="font-semibold">{dayLabel(date)}</span>
                    <span className="flex items-center gap-3">{shifts.length}件 <StaffingStatus day={day} /><ChevronRight className="size-4" aria-hidden="true" /></span>
                  </span>
                  {shifts.length > 0 && <span className="grid gap-x-6 gap-y-1 text-xs text-muted-foreground sm:grid-cols-2 lg:grid-cols-3">
                    {shifts.map((shift) => (
                      <span key={shift.id} className="flex flex-wrap items-baseline gap-x-2">
                        <span className="font-medium">{staffNames.get(shift.employeeId) ?? "担当店舗から外れたスタッフ"}</span>
                        <span className={`rounded px-1.5 font-bold tabular-nums ${board.period.status === "published" && !shift.isDraft ? "bg-[#1b3f8f] text-white" : "border border-dashed border-[#2f5fc4] bg-[#eaf0fc] text-[#15337a]"}`}>{shiftHours(shift)}</span>
                        {shift.isDraft && <span className="rounded border border-warn-field-border bg-warn-field px-1 text-[10px] font-semibold text-warn-text">未公開</span>}
                      </span>
                    ))}
                  </span>}
                </button>
              ) : <p className="py-3 text-sm text-muted-foreground">{dayLabel(date)}　期間外</p>}
            </li>;
          })}
        </ul>
      )}
      {view === "day" && (
        <div data-testid="shift-day">
          <DayBlock date={anchor} day={byDate.get(anchor)} board={board} onEdit={onEdit} headingRef={dayHeading} drag={drag} holidays={holidays} />
        </div>
      )}
    </div>
  );
}

function MonthGrid({ month, selected, byDate, inPeriod, basis, assignmentsByDate, prefDates, onPick }: { month: string; selected: string; byDate: Map<string, BoardDay>; inPeriod: (d: string) => boolean; basis: BoardView["staffingBasis"]; assignmentsByDate: Map<string, BoardView["assignments"]>; prefDates: Set<string>; onPick: (d: string) => void }) {
  const days = monthDays(month);
  const lead = weekdayNo(days[0]);
  const cells: (string | null)[] = [...Array(lead).fill(null), ...days];
  while (cells.length % 7) cells.push(null);
  return (
    <div role="group" aria-label={`${month}の月間シフト`} data-testid="shift-month" className="grid grid-cols-7">
      {WEEK_HEADS.map((h) => <div key={h} aria-hidden="true" className="pb-2 text-center text-xs text-muted-foreground">{h}</div>)}
      {cells.map((date, i) => {
        if (!date) return <div key={`b${i}`} aria-hidden="true" className="border-t border-talmo-divider" />;
        const d = byDate.get(date);
        const live = inPeriod(date) ? d : undefined;
        const count = assignmentsByDate.get(date)?.length ?? 0;
        const hasWish = prefDates.has(date);
        const short = !!d && d.shortage > 0;
        return (
          <button
            key={date}
            type="button"
            disabled={!live}
            onClick={() => onPick(date)}
            data-date={date}
            data-shortage={short ? "1" : "0"}
            aria-label={live ? `${dayLabel(date)} ${count}件${hasWish ? " 希望あり" : ""}${live.required > 0 ? ` ${countText(live, basis)} ${short ? `不足${live.shortage}人` : "充足"}` : ""}` : `${dayLabel(date)} 期間外`}
            aria-pressed={date === selected}
            className={`flex min-h-14 min-w-0 flex-col items-center gap-0.5 border-t border-talmo-divider px-0.5 py-1 text-xs ${live ? "hover:bg-talmo-paper" : "text-muted-foreground opacity-45"} ${date === selected ? "bg-talmo-leaf text-primary" : ""}`}
          >
            <span className="font-semibold">{Number(date.slice(8, 10))}</span>
            {live && short && <span className="text-[10px] font-semibold text-warn-text">不足{live.shortage}</span>}
            {live && (count > 0 || hasWish) && <span className="flex flex-wrap justify-center gap-x-1 text-[10px] text-muted-foreground">{count > 0 && <span>{count}件</span>}{hasWish && <span className="text-primary">希望</span>}</span>}
          </button>
        );
      })}
    </div>
  );
}

function shiftHours(shift: BoardView["assignments"][number]) {
  return `${hhmm(shift.startAt)} 〜 ${jstDay(shift.endAt) > shift.date ? "翌" : ""}${hhmm(shift.endAt)}`;
}

function DayBlock({ date, day, board, onEdit, headingRef, drag, holidays }: {
  holidays?: LegalHolidays;
  date: string;
  day: BoardDay | undefined;
  board: BoardView;
  onEdit: (target: ShiftTarget) => void;
  headingRef: React.Ref<HTMLHeadingElement>;
  drag: ShiftTarget | null;
}) {
  const assignments = new Map<string, BoardView["assignments"]>();
  for (const shift of board.assignments.filter((a) => a.date === date)) {
    const rows = assignments.get(shift.employeeId) ?? [];
    rows.push(shift);
    assignments.set(shift.employeeId, rows);
  }
  const step = board.shiftTimeStepMinutes ?? DEFAULT_SHIFT_TIME_STEP;
  const preferences = new Map(board.preferences.filter((p) => p.date === date).map((p) => [p.employeeId, p]));
  const conflicts = new Set(board.conflicts.map((conflict) => conflict.shiftId));
  const positionSlots = board.positionsByDay.flatMap((position) => {
    const coverage = position.days.find((d) => d.date === date);
    return coverage ? [{ name: position.name, coverage }] : [];
  });
  const unplacedBreaks = day?.unplacedBreaks ?? 0;
  const members = [...board.members];
  for (const employeeId of assignments.keys()) {
    if (!members.some((m) => m.employeeId === employeeId)) members.push({ employeeId, name: "担当店舗から外れたスタッフ", kind: "" });
  }
  const published = board.period.status === "published";
  const renderRow = (m: (typeof members)[number]) => {
    const shifts = assignments.get(m.employeeId) ?? [];
    const shift = shifts[0];
    const preference = preferences.get(m.employeeId);
    const planned = sumPlannedShifts(shifts.map((row) => ({ ...row, startAt: new Date(row.startAt), endAt: new Date(row.endAt) })));
    const plannedBreak = shifts.reduce((sum, row) => sum + (row.plannedBreakMinutes ?? 0), 0);
    const shortage = planned.unspecified ? 0 : Math.max(0, statutoryBreakMinutes(planned.minutes) - plannedBreak);
    return (
      <li key={m.employeeId} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 py-2.5">
        <div className="min-w-0 break-words">
          <p className={`text-sm ${shifts.length ? "font-bold" : "font-medium"}`}>{m.name}{m.kind === "support" && <span className="ml-1 text-xs font-normal text-muted-foreground">応援</span>}</p>
          {shift && conflicts.has(shift.id) && <p className="text-xs font-medium text-warn-text">他店舗と時間が重複</p>}
          {shift?.position && <p className="text-xs text-muted-foreground">{shift.position}</p>}
          {shift?.fromPreference && <p className="text-xs text-primary">希望から自動反映</p>}
          {shifts.some((row) => row.isDraft) && <p className="text-xs font-semibold text-warn-text" data-testid="shift-pending-label">未公開の下書き(従業員には見えません)</p>}
          <HolidayRowAction holidays={holidays} employeeId={m.employeeId} name={m.name} date={date} hasShift={shifts.length > 0} className="my-0.5" />
          {preference && <p className="text-xs text-muted-foreground">{preference.kind === "off" ? "休み希望" : `${preference.kind === "standby" ? "応援可能" : "希望"} ${preference.startTime} 〜 ${preference.endTime}`}</p>}
          {!published && preference?.kind === "work" && preference.startTime && preference.endTime && !allOnShiftTimeGrid(step, preference.startTime, preference.endTime) && (
            // 希望は丸めずそのまま見せ、反映はしない。刻みに合う時刻を選んで勤務を追加してもらう
            <p className="text-xs text-warn-text" data-testid="shift-preference-off-grid">希望の時刻は{step}分刻みではないため、自動では反映できません。勤務を追加して時刻を選んでください。</p>
          )}
          {!published && preference?.kind === "work" && preference.startTime && preference.endTime && allOnShiftTimeGrid(step, preference.startTime, preference.endTime) && !(holidays?.data?.payrollApplies && holidays.isMarked(m.employeeId, date)) && (
            <Button type="button" variant="ghost" className="min-h-11 justify-start px-1.5 text-xs text-primary"
              disabled={drag !== null} data-testid="shift-apply-preference"
              onClick={() => onEdit({ employeeId: m.employeeId, date, proposedTimes: {
                startTime: preference.startTime!, endTime: preference.endTime!, breakOffsetMinutes: 0, source: "preference",
              } })}>希望を下書きに反映</Button>
          )}
        </div>
        <div className="grid justify-items-end gap-1 text-right">
          {(shifts.length ? shifts : [undefined]).map((row) => <Button key={row?.id ?? "add"} type="button" variant={row ? "ghost" : "outline"}
            className={`min-h-11 tabular-nums ${row ? `px-3 text-base font-bold ${published && !row.isDraft ? "bg-[#1b3f8f] text-white hover:bg-[#15337a] hover:text-white" : "border-2 border-dashed border-[#2f5fc4] bg-[#eaf0fc] text-[#15337a] hover:bg-[#dbe6fb]"}` : ""}`}
            disabled={drag !== null}
            aria-label={`${m.name} ${dayLabel(date)}の${row?.isDraft ? "未公開の" : ""}勤務を${row ? "編集" : "追加"}`}
            data-testid={row ? "shift-edit" : "shift-add"}
            onClick={() => onEdit({ employeeId: m.employeeId, date, slot: row?.slot })}>
            {row ? <>{shiftHours(row)}{row.isDraft && <span className="ml-1 text-xs font-semibold">未公開</span>}</> : <><Plus aria-hidden="true" />追加</>}
          </Button>)}
          {shifts.length > 0 && <Button type="button" variant="ghost" className="min-h-10 text-xs" disabled={drag !== null}
            onClick={() => onEdit({ employeeId: m.employeeId, date, addSlot: true })}>勤務枠を追加</Button>}
          {shifts.length === 1 && shift && shift.plannedBreakMinutes === null && <p className="text-xs text-muted-foreground">休憩未設定</p>}
          {shifts.length > 1 && planned.unspecified && <p className="text-xs text-muted-foreground">休憩未設定</p>}
          {shortage > 0 && <p className="text-xs font-medium text-warn-text">休憩が最低{shortage}分不足</p>}
        </div>
      </li>
    );
  };
  // 勤務(または希望)のある人を上に。勤務のない人は閉じた一覧にまとめ、追加と法定休日はそこから押せる
  const working = members.filter((m) => assignments.has(m.employeeId));
  // 勤務のない人は、希望や法定休日の印がある人を先に(並びは元の順のまま)
  const hasNote = (m: (typeof members)[number]) => preferences.has(m.employeeId) || (!!holidays?.ready && holidays.isMarked(m.employeeId, date));
  const rest = members.filter((m) => !assignments.has(m.employeeId));
  const idle = [...rest.filter(hasNote), ...rest.filter((m) => !hasNote(m))];
  return (
    <section aria-labelledby="shift-day-title">
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-talmo-divider pb-2">
        <h3 ref={headingRef} tabIndex={-1} id="shift-day-title" className="text-base font-semibold">スタッフ別の勤務</h3>
        {day && day.required > 0 && (
          <span className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
            {countText(day, board.staffingBasis)}
            <StaffingStatus day={day} />
          </span>
        )}
      </div>
      {holidays?.ready && !holidays.data?.payrollApplies && <p className="mt-2 hidden text-xs text-muted-foreground md:block">従業員の法定休日は無効のため、印は給与計算に使われません。</p>}
      {holidays && holidays.source === "row" && <StatusLine phase={holidays.act.phase} message={holidays.act.message} />}
      {unplacedBreaks > 0 && <p className="mt-2 text-xs text-warn-text">休憩開始が未設定の勤務が{unplacedBreaks}件あり、その休憩は配置人数に反映されていません。</p>}
      {board.planningCost && <PlanningCost cost={board.planningCost} date={date} />}
      {positionSlots.length > 0 && (
        <details className="mt-2 rounded-md border border-talmo-divider px-3 py-2">
          <summary className="cursor-pointer text-sm font-semibold">
            持ち場別の配置
            {positionSlots.some(({ coverage }) => coverage.shortage > 0) && <span className="ml-2 text-xs text-warn-text">人員不足あり</span>}
          </summary>
          <ul className="mt-2 divide-y divide-talmo-divider text-sm">
            {positionSlots.map(({ name, coverage }) => (
              <li key={name} className="py-2">
                <strong className="font-medium">{name}</strong>
                {unplacedBreaks === 0 && !!coverage.unplacedBreaks && (
                  <p className="mt-1 text-xs text-warn-text">休憩開始が未設定の勤務が{coverage.unplacedBreaks}件あります。</p>
                )}
                <ul className="mt-1 space-y-1 text-xs">
                  {coverage.segments.map((segment) => (
                    <li key={segment.start} className={segment.shortage > 0 ? "text-warn-text" : "text-muted-foreground"}>
                      {minutesRangeLabel(segment.start, segment.end)}　配置 {segment.assigned}人 / 必要 {segment.required}人
                      {segment.shortage > 0 && `　不足 ${segment.shortage}人`}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </details>
      )}
      {members.length === 0 && <p className="py-4 text-sm text-muted-foreground">この店舗にスタッフが登録されていません。</p>}
      {members.length > 0 && <ShiftTimeline date={date} day={day} onEdit={onEdit} drag={drag} holidays={holidays} step={step} published={board.period.status === "published"}
        rows={members.map((member) => {
          const shifts = assignments.get(member.employeeId) ?? [];
          return { member, shifts, preference: preferences.get(member.employeeId), conflicting: shifts.some((shift) => conflicts.has(shift.id)) };
        })} />}
      <div className="md:hidden" role="group" aria-label={`${dayLabel(date)}のスタッフ`}>
        <ul className="divide-y divide-talmo-divider">{working.map(renderRow)}</ul>
        {idle.length > 0 && (
          <details className="group mt-2 border-t border-talmo-divider" data-testid="shift-idle-staff">
            <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between text-sm font-semibold [&::-webkit-details-marker]:hidden">
              <span>勤務のないスタッフ <span className="ml-1 rounded-full bg-talmo-paper px-2 text-xs tabular-nums">{idle.length}</span></span>
              <ChevronDown className="size-4 text-muted-foreground group-open:rotate-180" aria-hidden="true" />
            </summary>
            <ul className="divide-y divide-talmo-divider">{idle.map(renderRow)}</ul>
          </details>
        )}
      </div>
      {day && day.segments.length > 0 && (
        <details className="group mt-2 border-t border-talmo-divider">
          <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 text-sm font-semibold [&::-webkit-details-marker]:hidden">
            時間帯別の配置
            <ChevronDown className="size-4 text-muted-foreground group-open:rotate-180" aria-hidden="true" />
          </summary>
          <table className="w-full max-w-lg text-sm" data-testid="day-segments">
            <caption className="sr-only">{dayLabel(date)}の時間帯別の必要人数と配置人数</caption>
            <thead>
              <tr className="border-b border-talmo-divider text-left text-xs text-muted-foreground">
                <th className="py-2 pr-2 font-medium">時間帯</th><th className="py-2 pr-2 font-medium">必要</th><th className="py-2 pr-2 font-medium">配置</th><th className="py-2 font-medium">状態</th>
              </tr>
            </thead>
            <tbody>
              {day.segments.map((segment) => (
                <tr key={segment.start} className="border-b border-talmo-divider">
                  <td className="py-2 pr-2 tabular-nums">{minutesRangeLabel(segment.start, segment.end)}</td>
                  <td className="py-2 pr-2 tabular-nums">{segment.required}人</td>
                  <td className="py-2 pr-2 tabular-nums">{segment.assigned}人</td>
                  <td className="py-2">{segment.shortage > 0 ? <span className="font-semibold text-warn-text">不足{segment.shortage}人</span> : <span className="text-primary">充足</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </section>
  );
}

function PlanningCost({ cost, date }: { cost: NonNullable<BoardView["planningCost"]>; date: string }) {
  const day = cost.days.find((d) => d.date === date);
  const amount = day?.amount ?? 0;
  return (
    <div className="mt-2 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs">
      <p>概算人件費 <strong className="text-sm tabular-nums">{yen(amount)}</strong><span className="ml-1 text-muted-foreground">（店舗単価 {yen(cost.hourlyRate)}/時）</span></p>
      {cost.dailyBudget !== null && <p className={amount > cost.dailyBudget ? "font-medium text-warn-text" : "text-muted-foreground"}>
        予算 {yen(cost.dailyBudget)}{amount > cost.dailyBudget && ` / ${yen(amount - cost.dailyBudget)}超過`}
      </p>}
      {!!day?.unknownBreaks && <p className="text-muted-foreground">休憩未入力 {day.unknownBreaks}件は勤務枠の長さで試算</p>}
    </div>
  );
}
