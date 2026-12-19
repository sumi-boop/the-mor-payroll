"use client";

/**
 * シフトの月間・週間・日別の表示。各日の必要人数(曜日・時間帯別の設定)と現在の配置人数を比べ、不足を文字と色の両方で示す。
 * 不足の判定そのものはサーバー(getStoreBoard)が行い、ここは表示だけを担う。
 */
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { minutesRangeLabel, type CoverageSegment } from "@/lib/talmo/staffing";
import { type PlannedBreak, plannedWork, statutoryBreakMinutes } from "@/lib/talmo/shiftWork";
import { StateBadge, dayLabel, hhmm, jstDay, wd } from "../kit";

export type BoardDay = { date: string; weekday: number; assigned: number; required: number; shortage: number; gaps: CoverageSegment[]; segments: CoverageSegment[] };
export type BoardView = {
  period: { startDate: string; endDate: string; status: string };
  staffingBasis: "weekday_time" | "legacy_store" | "none";
  days: BoardDay[];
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
export function ShortageBadge({ day, basis }: { day: BoardDay; basis: BoardView["staffingBasis"] }) {
  if (basis === "none" || day.required === 0) return <span className="text-xs text-muted-foreground">必要人数なし</span>;
  return day.shortage > 0 ? <StateBadge kind="warn">▲ 不足{day.shortage}人</StateBadge> : <StateBadge kind="ok">✓ 充足</StateBadge>;
}

function GapText({ day, basis }: { day: BoardDay; basis: BoardView["staffingBasis"] }) {
  if (day.shortage === 0) return null;
  if (basis === "legacy_store") return <span className="text-xs text-warn-text">1日あたり{day.required}人に対し{day.assigned}人</span>;
  return (
    <span className="text-xs text-warn-text">
      {day.gaps.map((g) => `${minutesRangeLabel(g.start, g.end)} ${g.assigned}/${g.required}人`).join(" / ")}
    </span>
  );
}

export function ShiftViews({
  board,
  nameOf,
  onRemove,
  busy,
}: {
  board: BoardView;
  nameOf: Map<string, string>;
  onRemove: (employeeId: string, date: string) => void;
  busy: boolean;
}) {
  const { startDate, endDate } = board.period;
  const [view, setView] = useState<ViewKind>("month");
  const [anchor, setAnchor] = useState(startDate);
  const byDate = useMemo(() => new Map(board.days.map((d) => [d.date, d])), [board.days]);
  const inPeriod = (date: string) => date >= startDate && date <= endDate;
  const clamp = (date: string) => (date < startDate ? startDate : date > endDate ? endDate : date);

  const total = board.days.filter((d) => d.shortage > 0).length;
  const go = (n: number) => setAnchor((a) => clamp(addDays(a, n)));
  const goMonth = (n: number) => {
    const [y, m] = monthOf(anchor).split("-").map(Number);
    const next = new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 10);
    setAnchor(clamp(next));
  };

  const heading =
    view === "month" ? `${monthOf(anchor).replace("-", "年")}月` : view === "week" ? `${dayLabel(addDays(anchor, -weekdayNo(anchor)))}〜${dayLabel(addDays(anchor, 6 - weekdayNo(anchor)))}` : dayLabel(anchor);
  const prevDisabled = view === "month" ? monthOf(anchor) <= monthOf(startDate) : view === "week" ? addDays(anchor, -weekdayNo(anchor)) <= startDate : anchor <= startDate;
  const nextDisabled = view === "month" ? monthOf(anchor) >= monthOf(endDate) : view === "week" ? addDays(anchor, 6 - weekdayNo(anchor)) >= endDate : anchor >= endDate;
  const step = (n: number) => (view === "month" ? goMonth(n) : view === "week" ? go(7 * n) : go(n));

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="group" aria-label="表示の切り替え" className="flex gap-4 border-b border-border">
          {(Object.keys(VIEW_LABEL) as ViewKind[]).map((k) => (
            <button
              key={k}
              type="button"
              aria-pressed={view === k}
              onClick={() => setView(k)}
              className={`-mb-px border-b-2 px-1 py-1.5 text-sm font-medium ${view === k ? "border-primary font-bold text-primary" : "border-transparent hover:text-primary"}`}
            >
              {VIEW_LABEL[k]}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={prevDisabled} onClick={() => step(-1)} aria-label="前へ">前へ</Button>
          <span className="min-w-28 text-center text-sm font-bold" aria-live="polite" data-testid="shift-view-heading">{heading}</span>
          <Button type="button" size="sm" variant="outline" disabled={nextDisabled} onClick={() => step(1)} aria-label="次へ">次へ</Button>
        </div>
      </div>
      <p className="text-sm" data-testid="shift-shortage-total">
        {board.staffingBasis === "none" ? "必要人数が未設定です(「必要人数」タブで設定できます)" : total > 0 ? <span className="text-warn-text">▲ 期間内に不足のある日が{total}日あります</span> : "✓ 期間内に不足のある日はありません"}
        {board.staffingBasis === "legacy_store" && <span className="ml-2 text-xs text-muted-foreground">(従来の1日あたりの人数で判定中。曜日・時間帯を設定すると、時間帯ごとに判定します)</span>}
      </p>

      {view === "month" && <MonthGrid month={monthOf(anchor)} byDate={byDate} inPeriod={inPeriod} basis={board.staffingBasis} prefDates={new Set(board.preferences.map((p) => p.date))} onPick={(d) => { setAnchor(d); setView("day"); }} />}
      {view === "week" && (
        <ul className="flex flex-col gap-3" data-testid="shift-week">
          {Array.from({ length: 7 }, (_, i) => addDays(addDays(anchor, -weekdayNo(anchor)), i)).map((date) => (
            <li key={date} className={`border-b border-border pb-3 text-sm ${inPeriod(date) ? "" : "text-muted-foreground"}`}>
              {inPeriod(date) ? <DayBlock date={date} day={byDate.get(date)} board={board} nameOf={nameOf} onRemove={onRemove} busy={busy} compact /> : <span>{dayLabel(date)} 期間外</span>}
            </li>
          ))}
        </ul>
      )}
      {view === "day" && (
        <div data-testid="shift-day">
          <DayBlock date={anchor} day={byDate.get(anchor)} board={board} nameOf={nameOf} onRemove={onRemove} busy={busy} />
        </div>
      )}
    </div>
  );
}

function MonthGrid({ month, byDate, inPeriod, basis, prefDates, onPick }: { month: string; byDate: Map<string, BoardDay>; inPeriod: (d: string) => boolean; basis: BoardView["staffingBasis"]; prefDates: Set<string>; onPick: (d: string) => void }) {
  const days = monthDays(month);
  const lead = weekdayNo(days[0]);
  const cells: (string | null)[] = [...Array(lead).fill(null), ...days];
  while (cells.length % 7) cells.push(null);
  return (
    <div role="grid" aria-label={`${month}の月間シフト`} data-testid="shift-month" className="grid grid-cols-7 gap-px">
      {WEEK_HEADS.map((h) => <div key={h} role="columnheader" className="pb-1 text-center text-xs font-bold text-primary">{h}</div>)}
      {cells.map((date, i) => {
        if (!date) return <div key={`b${i}`} role="gridcell" aria-hidden="true" />;
        const d = byDate.get(date);
        const live = inPeriod(date) && d;
        const short = !!d && d.shortage > 0;
        return (
          <button
            key={date}
            type="button"
            role="gridcell"
            disabled={!live}
            onClick={() => onPick(date)}
            data-date={date}
            data-shortage={short ? "1" : "0"}
            aria-label={live ? `${dayLabel(date)} ${countText(d!, basis)} ${short ? `不足${d!.shortage}人` : d!.required > 0 ? "充足" : "必要人数なし"}` : `${dayLabel(date)} 期間外`}
            className={`flex min-h-16 flex-col items-start gap-0.5 border px-1 py-1 text-left text-xs ${live ? (short ? "border-warn-field-border" : "border-border") : "border-transparent text-muted-foreground"} ${live ? "hover:border-primary" : ""}`}
          >
            <span className="font-semibold">{Number(date.slice(8, 10))}</span>
            {live && d!.required > 0 && <span className="tabular-nums">{basis === "legacy_store" ? `配置${d!.assigned}/必要${d!.required}人` : `最大必要${d!.required}人`}</span>}
            {live && short && <span className="font-bold text-warn-text">▲不足{d!.shortage}</span>}
            {live && !short && d!.required > 0 && <span className="text-primary">✓</span>}
            {live && d!.required === 0 && basis !== "none" && <span className="text-muted-foreground">-</span>}
            {live && prefDates.has(date) && <span className="text-muted-foreground">希望あり</span>}
          </button>
        );
      })}
    </div>
  );
}

function DayBlock({ date, day, board, nameOf, onRemove, busy, compact }: { date: string; day: BoardDay | undefined; board: BoardView; nameOf: Map<string, string>; onRemove: (employeeId: string, date: string) => void; busy: boolean; compact?: boolean }) {
  if (!day) return <p className="text-sm text-muted-foreground">{dayLabel(date)} 期間外です</p>;
  const works = board.assignments.filter((a) => a.date === date);
  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold">{dayLabel(date)}</span>
        <span className="flex flex-wrap items-center gap-2">
          {day.required > 0 && <span className="tabular-nums text-sm">{countText(day, board.staffingBasis)}</span>}
          <ShortageBadge day={day} basis={board.staffingBasis} />
        </span>
      </div>
      <div className="mt-1"><GapText day={day} basis={board.staffingBasis} /></div>
      {!compact && day.segments.length > 0 && (
        <table className="mt-2 w-full max-w-lg text-sm" data-testid="day-segments">
          <caption className="sr-only">{dayLabel(date)}の時間帯別の必要人数と配置人数</caption>
          <thead>
            <tr className="border-b border-border text-left text-xs text-primary">
              <th className="py-1 pr-2 font-semibold">時間帯</th><th className="py-1 pr-2 font-semibold">必要</th><th className="py-1 pr-2 font-semibold">配置</th><th className="py-1 font-semibold">状態</th>
            </tr>
          </thead>
          <tbody>
            {day.segments.map((s) => (
              <tr key={s.start} className="border-b border-border">
                <td className="py-1 pr-2 tabular-nums">{minutesRangeLabel(s.start, s.end)}</td>
                <td className="py-1 pr-2 tabular-nums">{s.required}人</td>
                <td className="py-1 pr-2 tabular-nums">{s.assigned}人</td>
                <td className="py-1">{s.shortage > 0 ? <span className="font-bold text-warn-text">▲ 不足{s.shortage}人</span> : <span className="text-primary">✓ 充足</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {works.map((a) => {
        const work = plannedWork(new Date(a.startAt), new Date(a.endAt), a);
        const shortage = work ? Math.max(0, statutoryBreakMinutes(work.workMinutes) - (a.plannedBreakMinutes ?? 0)) : 0;
        return (
        <div key={a.id} className="mt-1 flex items-center justify-between gap-2 text-sm">
          <div>
            <span>{nameOf.get(a.employeeId)} {hhmm(a.startAt)}〜{jstDay(a.startAt) !== jstDay(a.endAt) && "翌"}{hhmm(a.endAt)}</span>
            <p className="text-xs text-muted-foreground">{a.plannedBreakMinutes === null ? "予定休憩 未設定" : `予定休憩 ${a.plannedBreakMinutes}分`}{shortage > 0 && <strong className="ml-2 text-warn-text">休憩が最低{shortage}分不足</strong>}</p>
          </div>
          <Button size="sm" variant="ghost" disabled={busy} aria-label={`${nameOf.get(a.employeeId)} ${dayLabel(date)}のシフトを削除`} onClick={() => onRemove(a.employeeId, date)}>削除</Button>
        </div>
        );
      })}
      {works.length === 0 && <p className="mt-1 text-xs text-muted-foreground">この日のシフトはありません({wd(date)}曜)</p>}
      {board.preferences.filter((p) => p.date === date).map((p) => (
        <p key={p.employeeId} className="mt-1 text-xs text-muted-foreground">
          希望: {nameOf.get(p.employeeId)} {p.kind === "off" ? "休み希望" : `${p.startTime}〜${p.endTime}`}
        </p>
      ))}
    </div>
  );
}
