"use client";

import type { CSSProperties, MouseEvent } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DAY_MINUTES, fromMinutes, minutesRangeLabel } from "@/lib/talmo/staffing";
import { parseJst, shiftInstants } from "@/lib/talmo/time";
import { plannedWork, statutoryBreakMinutes } from "@/lib/talmo/shiftWork";
import { dayLabel, minutesLabel } from "../kit";
import type { BoardDay, BoardView } from "./shift-views";

export type TimelineRow = {
  member: BoardView["members"][number];
  shift?: BoardView["assignments"][number];
  preference?: BoardView["preferences"][number];
};

type EditShift = (employeeId: string, date: string, suggestedStart?: string) => void;

const MINUTE_MS = 60_000;
const HOUR = 60;
const hourName = (min: number) => min >= DAY_MINUTES ? `翌${fromMinutes(min)}` : fromMinutes(min);

export function ShiftTimeline({ date, day, rows, onEdit }: {
  date: string;
  day: BoardDay | undefined;
  rows: TimelineRow[];
  onEdit: EditShift;
}) {
  const midnight = parseJst(date, "00:00").getTime();
  const minutes = (iso: string | Date) => (new Date(iso).getTime() - midnight) / MINUTE_MS;
  const entries = rows.map(({ member, shift, preference }) => {
    const scheduled = shift && { start: minutes(shift.startAt), end: minutes(shift.endAt) };
    const wish = preference?.kind === "work" && preference.startTime && preference.endTime
      ? shiftInstants(date, preference.startTime, preference.endTime) : null;
    return { member, shift, preference, scheduled, wish };
  });
  const intervals = [
    ...(day?.segments ?? []),
    ...entries.flatMap(({ scheduled, wish }) => [
      ...(scheduled ? [scheduled] : []),
      ...(wish ? [{ start: minutes(wish.startAt), end: minutes(wish.endAt) }] : []),
    ]),
  ];
  const start = Math.min(8 * HOUR, ...intervals.map((it) => Math.floor(it.start / HOUR) * HOUR));
  const end = Math.max(DAY_MINUTES, ...intervals.map((it) => Math.ceil(it.end / HOUR) * HOUR));
  const span = end - start;
  const columns = span / HOUR;
  const hourWidth = 100 / columns;
  const lineStyle: CSSProperties = {
    backgroundImage: "linear-gradient(to right, var(--talmo-divider) 1px, transparent 1px)",
    backgroundSize: `${hourWidth}% 100%`,
  };
  const position = (from: number, to: number): CSSProperties => ({
    insetInlineStart: `${((from - start) / span) * 100}%`,
    width: `${((to - from) / span) * 100}%`,
  });

  function pickTime(e: MouseEvent<HTMLButtonElement>, employeeId: string) {
    const rect = e.currentTarget.getBoundingClientRect();
    const pointerMinute = start + ((e.clientX - rect.left) / rect.width) * (DAY_MINUTES - start);
    const time = e.detail && pointerMinute >= 0 && pointerMinute < DAY_MINUTES
      ? fromMinutes(Math.floor(pointerMinute / 30) * 30) : undefined;
    onEdit(employeeId, date, time);
  }

  return (
    <div className="mt-3 hidden min-w-0 md:block" data-testid="shift-timeline">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>勤務バーを選んで編集。空欄を選ぶと、その時間から勤務を追加できます。</span>
        <span className="flex items-center gap-4">
          <span className="flex items-center gap-1.5"><span className="h-2 w-4 rounded-sm bg-primary" aria-hidden="true" />勤務</span>
          <span className="flex items-center gap-1.5"><span className="h-2 w-4 rounded-sm border border-dashed border-primary" aria-hidden="true" />希望</span>
        </span>
      </div>
      <div role="region" aria-label={`${dayLabel(date)}の時間別シフト表`} tabIndex={0} className="overflow-x-auto rounded-md border border-talmo-divider">
        <div className="w-full" style={{ minWidth: 176 + columns * 52 }}>
          <div className="grid grid-cols-[11rem_minmax(0,1fr)] border-b border-talmo-divider bg-talmo-paper">
            <p className="sticky left-0 z-10 bg-talmo-paper px-3 py-2 text-xs font-semibold">スタッフ</p>
            <div className="grid" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }} aria-hidden="true">
              {Array.from({ length: columns }, (_, i) => start + i * HOUR).map((min) => <span key={min} className="border-l border-talmo-divider px-1.5 py-2 text-xs tabular-nums">{hourName(min)}</span>)}
            </div>
          </div>
          {!!day?.segments.length && (
            <div className="grid grid-cols-[11rem_minmax(0,1fr)] border-b border-talmo-divider">
              <p className="sticky left-0 z-10 bg-card px-3 py-2 text-xs">
                <strong className="block font-semibold">時間帯別の配置</strong>
                <span className="text-muted-foreground">配置 / 必要</span>
              </p>
              <div className="relative min-h-12" style={lineStyle}>
                {day.segments.map((segment) => (
                  <span key={segment.start} style={position(segment.start, segment.end)}
                    className={`absolute top-2 h-7 overflow-hidden border-l px-1 py-1 text-center text-[11px] font-semibold whitespace-nowrap ${segment.shortage ? "border-warn-field-border bg-talmo-paper text-warn-text" : "border-primary bg-talmo-leaf text-primary"}`}
                    aria-label={`${minutesRangeLabel(segment.start, segment.end)} 配置${segment.assigned}人、必要${segment.required}人${segment.shortage ? `、不足${segment.shortage}人` : ""}`}
                    title={`${minutesRangeLabel(segment.start, segment.end)}　配置 ${segment.assigned}人 / 必要 ${segment.required}人${segment.shortage ? `　不足 ${segment.shortage}人` : ""}`}>
                    {segment.assigned}/{segment.required}{segment.shortage > 0 && segment.end - segment.start >= HOUR ? " 不足" : ""}
                  </span>
                ))}
              </div>
            </div>
          )}
          <ul className="divide-y divide-talmo-divider">
            {entries.map(({ member, shift, preference, scheduled, wish }) => {
              const work = shift ? plannedWork(new Date(shift.startAt), new Date(shift.endAt), shift) : null;
              const shortage = shift && work ? Math.max(0, statutoryBreakMinutes(work.workMinutes) - (shift.plannedBreakMinutes ?? 0)) : 0;
              const shiftTime = scheduled ? `${hourName(scheduled.start)}〜${hourName(scheduled.end)}` : "";
              return (
                <li key={member.employeeId} className="grid min-h-[4.5rem] grid-cols-[11rem_minmax(0,1fr)]">
                  <div className="sticky left-0 z-10 flex min-w-0 flex-col justify-center bg-card px-3 py-2">
                    <p className="break-words text-sm font-semibold">{member.name}{member.kind === "support" && <span className="ml-1 text-xs font-normal text-muted-foreground">応援</span>}</p>
                    {shift && <p className="text-xs text-muted-foreground">{work ? `予定実働 ${minutesLabel(work.workMinutes)}` : "休憩未設定"}</p>}
                    {shortage > 0 && <p className="text-xs font-medium text-warn-text">休憩が最低{shortage}分不足</p>}
                    {preference?.kind === "off" && <p className="text-xs text-muted-foreground">休み希望</p>}
                    {wish && <p className="text-xs text-muted-foreground">希望 {hourName(minutes(wish.startAt))}〜{hourName(minutes(wish.endAt))}</p>}
                  </div>
                  <div className="relative" style={lineStyle}>
                    {scheduled ? (
                      <button type="button" style={position(scheduled.start, scheduled.end)}
                        className="absolute top-2.5 grid h-9 min-w-2 place-items-center overflow-hidden rounded-md bg-primary px-px text-xs font-semibold whitespace-nowrap text-primary-foreground hover:brightness-110 focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                        aria-label={`${member.name} ${dayLabel(date)}の勤務を編集 ${shiftTime}`}
                        title={shiftTime} data-testid="shift-edit" onClick={() => onEdit(member.employeeId, date)}>
                        <span aria-hidden="true">{shiftTime}</span>
                      </button>
                    ) : (
                      <button type="button" aria-label={`${member.name} ${dayLabel(date)}の勤務を追加`}
                        onClick={(e) => pickTime(e, member.employeeId)}
                        style={position(start, DAY_MINUTES)}
                        className="absolute inset-y-0 h-full hover:bg-talmo-leaf/30 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary"
                        data-testid="shift-timeline-slot" />
                    )}
                    {wish && (
                      <span aria-hidden="true" style={position(minutes(wish.startAt), minutes(wish.endAt))}
                        className="pointer-events-none absolute bottom-1.5 h-4 rounded-sm border border-dashed border-primary bg-talmo-leaf/25" />
                    )}
                    {!scheduled && (
                      <Button type="button" size="sm" variant="outline" className="absolute top-2.5 left-2 min-h-9 bg-card"
                        aria-label={`${member.name} ${dayLabel(date)}の勤務を追加`} data-testid="shift-add"
                        onClick={() => onEdit(member.employeeId, date)}>
                        <Plus aria-hidden="true" />追加
                      </Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </div>
  );
}
