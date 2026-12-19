"use client";

/**
 * シフトの月間・週間・日別の表示。各日の必要人数(曜日・時間帯別の設定)と現在の配置人数を比べ、不足を文字と色の両方で示す。
 * 不足の判定そのものはサーバー(getStoreBoard)が行い、ここは表示だけを担う。
 */
import { useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { minutesRangeLabel, type CoverageSegment } from "@/lib/talmo/staffing";
import { type PlannedBreak, plannedWork, statutoryBreakMinutes } from "@/lib/talmo/shiftWork";
import { dayLabel, hhmm, jstDay } from "../kit";
import { ShiftTimeline } from "./shift-timeline";
import type { ShiftTarget } from "./shift-editor";

export type BoardDay = { date: string; weekday: number; assigned: number; required: number; shortage: number; gaps: CoverageSegment[]; segments: CoverageSegment[] };
export type BoardView = {
  period: { startDate: string; endDate: string; status: string };
  staffingBasis: "weekday_time" | "legacy_store" | "none";
  days: BoardDay[];
  members: { employeeId: string; name: string; kind: string }[];
  assignments: (PlannedBreak & { id: string; employeeId: string; date: string; startAt: string; endAt: string })[];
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
  return day.shortage > 0 ? <span className="font-semibold text-warn-text">不足{day.shortage}人</span> : <span className="text-primary">充足</span>;
}

export function ShiftViews({
  board,
  date: anchor,
  onDateChange,
  onEdit,
  drag,
  dragNotice,
}: {
  board: BoardView;
  date: string;
  onDateChange: (date: string) => void;
  onEdit: (target: ShiftTarget) => void;
  drag: ShiftTarget | null;
  dragNotice: React.ReactNode;
}) {
  const { startDate, endDate } = board.period;
  const [view, setView] = useState<ViewKind>("month");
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
        <div role="group" aria-label="表示の切り替え" className="flex gap-4 border-b border-talmo-divider">
          {(Object.keys(VIEW_LABEL) as ViewKind[]).map((k) => (
            <button
              key={k}
              type="button"
              aria-pressed={view === k}
              onClick={() => setView(k)}
              className={`-mb-px min-h-11 border-b-2 px-1 text-sm font-medium ${view === k ? "border-primary font-bold text-primary" : "border-transparent hover:text-primary"}`}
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
      {board.staffingBasis !== "none" && total > 0 && <p className="text-sm text-warn-text" data-testid="shift-shortage-total">期間内の人員不足　{total}日</p>}

      {view === "month" && <MonthGrid month={monthOf(anchor)} selected={anchor} byDate={byDate} inPeriod={inPeriod} basis={board.staffingBasis} assignmentsByDate={assignmentsByDate} prefDates={new Set(board.preferences.map((p) => p.date))} onPick={openDay} />}
      {view === "week" && (
        <ul className="divide-y divide-talmo-divider" data-testid="shift-week">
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
                        <span className="tabular-nums">{shiftHours(shift)}</span>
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
          <DayBlock date={anchor} day={byDate.get(anchor)} board={board} onEdit={onEdit} headingRef={dayHeading} drag={drag} />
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

function DayBlock({ date, day, board, onEdit, headingRef, drag }: {
  date: string;
  day: BoardDay | undefined;
  board: BoardView;
  onEdit: (target: ShiftTarget) => void;
  headingRef: React.Ref<HTMLHeadingElement>;
  drag: ShiftTarget | null;
}) {
  const assignments = new Map(board.assignments.filter((a) => a.date === date).map((a) => [a.employeeId, a]));
  const preferences = new Map(board.preferences.filter((p) => p.date === date).map((p) => [p.employeeId, p]));
  const members = [...board.members];
  for (const employeeId of assignments.keys()) {
    if (!members.some((m) => m.employeeId === employeeId)) members.push({ employeeId, name: "担当店舗から外れたスタッフ", kind: "" });
  }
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
      {members.length === 0 && <p className="py-4 text-sm text-muted-foreground">この店舗にスタッフが登録されていません。</p>}
      {members.length > 0 && <ShiftTimeline date={date} day={day} onEdit={onEdit} drag={drag} published={board.period.status === "published"}
        rows={members.map((member) => ({ member, shift: assignments.get(member.employeeId), preference: preferences.get(member.employeeId) }))} />}
      <ul className="divide-y divide-talmo-divider md:hidden" aria-label={`${dayLabel(date)}のスタッフ`}>
        {members.map((m) => {
          const shift = assignments.get(m.employeeId);
          const preference = preferences.get(m.employeeId);
          const work = shift ? plannedWork(new Date(shift.startAt), new Date(shift.endAt), shift) : null;
          const shortage = work && shift ? Math.max(0, statutoryBreakMinutes(work.workMinutes) - (shift.plannedBreakMinutes ?? 0)) : 0;
          return (
            <li key={m.employeeId} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 py-3">
              <div className="min-w-0 break-words">
                <p className="text-sm font-semibold">{m.name}{m.kind === "support" && <span className="ml-1 text-xs font-normal text-muted-foreground">応援</span>}</p>
                {preference && <p className="text-xs text-muted-foreground">{preference.kind === "off" ? "休み希望" : `希望 ${preference.startTime} 〜 ${preference.endTime}`}</p>}
                {board.period.status !== "published" && preference?.kind === "work" && preference.startTime && preference.endTime && (
                  <Button type="button" variant="ghost" className="min-h-11 justify-start px-1.5 text-xs text-primary"
                    disabled={drag !== null} data-testid="shift-apply-preference"
                    onClick={() => onEdit({ employeeId: m.employeeId, date, proposedTimes: {
                      startTime: preference.startTime!, endTime: preference.endTime!, breakOffsetMinutes: 0, source: "preference",
                    } })}>希望を下書きに反映</Button>
                )}
              </div>
              <div className="text-right">
                <Button type="button" variant={shift ? "ghost" : "outline"} className={`min-h-11 tabular-nums ${shift ? "px-2 text-primary" : ""}`}
                  aria-label={`${m.name} ${dayLabel(date)}の勤務を${shift ? "編集" : "追加"}`}
                  data-testid={shift ? "shift-edit" : "shift-add"}
                  onClick={() => onEdit({ employeeId: m.employeeId, date })}>
                  {shift ? shiftHours(shift) : <><Plus aria-hidden="true" />追加</>}
                </Button>
                {shift && <p className="text-xs text-muted-foreground">{shift.plannedBreakMinutes === null ? "休憩未設定" : `休憩 ${shift.plannedBreakMinutes}分`}</p>}
                {shortage > 0 && <p className="text-xs font-medium text-warn-text">休憩が最低{shortage}分不足</p>}
              </div>
            </li>
          );
        })}
      </ul>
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
