"use client";

import { useState, type CSSProperties, type MouseEvent } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DAY_MINUTES, fromMinutes, minutesRangeLabel } from "@/lib/talmo/staffing";
import { parseJst, shiftInstants } from "@/lib/talmo/time";
import { sumPlannedShifts, statutoryBreakMinutes } from "@/lib/talmo/shiftWork";
import { dayLabel, minutesLabel } from "../kit";
import type { BoardDay, BoardView } from "./shift-views";
import type { ShiftTarget } from "./shift-editor";
import { DEFAULT_SHIFT_TIME_STEP, allOnShiftTimeGrid } from "@/lib/talmo/shiftTimeStep";
import { DraggableShift, timelineTime } from "./draggable-shift";
import { HolidayRowAction } from "./holiday-row-action";
import type { LegalHolidays } from "./use-legal-holidays";
import { isIntervalOnGrid } from "./shift-drag";

export type TimelineRow = {
  member: BoardView["members"][number];
  shifts: BoardView["assignments"];
  conflicting: boolean;
  preference?: BoardView["preferences"][number];
};

const MINUTE_MS = 60_000;
const HOUR = 60;

export function ShiftTimeline({ date, day, rows, onEdit, drag, published, holidays, step = DEFAULT_SHIFT_TIME_STEP }: {
  holidays?: LegalHolidays;
  date: string;
  day: BoardDay | undefined;
  rows: TimelineRow[];
  onEdit: (target: ShiftTarget) => void;
  drag: ShiftTarget | null;
  published: boolean;
  /** 勤務時間の刻み(分)。ドラッグと空き枠の開始時刻の候補に使う */
  step?: number;
}) {
  const [fullDay, setFullDay] = useState(false);
  const midnight = parseJst(date, "00:00").getTime();
  const minutes = (iso: string | Date) => (new Date(iso).getTime() - midnight) / MINUTE_MS;
  const entries = rows.map(({ member, shifts, preference, conflicting }) => {
    const scheduled = shifts.map((shift) => {
      const proposed = drag?.employeeId === member.employeeId && drag.date === date && shift.slot === (drag.slot ?? 1) ? drag.proposedTimes : undefined;
      const interval = proposed ? shiftInstants(date, proposed.startTime, proposed.endTime) : shift;
      return { shift, range: { start: minutes(interval.startAt), end: minutes(interval.endAt) } };
    });
    const wish = preference?.kind === "work" && preference.startTime && preference.endTime
      ? shiftInstants(date, preference.startTime, preference.endTime) : null;
    return { member, shift: shifts[0], preference, conflicting, scheduled, wish };
  });
  const intervals = [
    ...(day?.segments ?? []),
    ...entries.flatMap(({ scheduled, wish }) => [
      ...scheduled.map(({ range }) => range),
      ...(wish ? [{ start: minutes(wish.startAt), end: minutes(wish.endAt) }] : []),
    ]),
  ];
  const start = Math.min(fullDay ? 0 : 8 * HOUR, ...intervals.map((it) => Math.floor(it.start / HOUR) * HOUR));
  const end = Math.max(fullDay ? DAY_MINUTES + 8 * HOUR : DAY_MINUTES, ...intervals.map((it) => Math.ceil(it.end / HOUR) * HOUR));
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
      ? fromMinutes(Math.floor(pointerMinute / step) * step) : undefined;
    onEdit({ employeeId, date, suggestedStart: time });
  }

  return (
    <div className="mt-3 hidden min-w-0 md:block" data-testid="shift-timeline">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          {published ? `バーをドラッグして${step}分刻みで時刻を変更できます。` : `バーをドラッグして${step}分刻みで時刻を変更。点線の希望バーを押すと下書きに反映します。`}
          {entries.some(({ scheduled }) => scheduled.some(({ range }) => !isIntervalOnGrid(range, step))) &&
            <span className="block text-warn-text" data-testid="shift-off-grid-note">{step}分刻み外の勤務は点線で表示します。ドラッグできないため、クリックして編集画面で時刻を選び直してください。</span>}
        </span>
        <span className="flex flex-wrap items-center gap-x-4">
          <button type="button" className="min-h-9 text-xs text-primary underline-offset-4 hover:underline" aria-pressed={fullDay} onClick={() => setFullDay((cur) => !cur)}>
            {fullDay ? "表示時間を戻す" : "深夜・早朝を表示"}
          </button>
          <span className="flex items-center gap-1.5"><span className="h-2 w-4 rounded-sm bg-primary" aria-hidden="true" />勤務</span>
          {published && <span className="flex items-center gap-1.5"><span className="h-2 w-4 rounded-sm border border-dashed border-[#2f5fc4] bg-[#eaf0fc]" aria-hidden="true" />未公開の下書き</span>}
          <span className="flex items-center gap-1.5"><span className="h-2 w-4 rounded-sm border border-dashed border-primary" aria-hidden="true" />希望</span>
        </span>
      </div>
      <div role="region" aria-label={`${dayLabel(date)}の時間別シフト表`} tabIndex={0} className="overflow-x-auto rounded-md border border-talmo-divider">
        <div className="w-full" style={{ minWidth: 176 + columns * 52 }}>
          <div className="grid grid-cols-[11rem_minmax(0,1fr)] border-b border-talmo-divider bg-talmo-paper">
            <p className="sticky left-0 z-10 bg-talmo-paper px-3 py-2 text-xs font-semibold">スタッフ</p>
            <div className="grid" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }} aria-hidden="true">
              {Array.from({ length: columns }, (_, i) => start + i * HOUR).map((min) => <span key={min} className="border-l border-talmo-divider px-1.5 py-2 text-xs tabular-nums">{timelineTime(min)}</span>)}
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
            {entries.map(({ member, shift, preference, conflicting, scheduled, wish }) => {
              const planned = sumPlannedShifts(scheduled.map(({ shift: row }) => ({
                ...row, startAt: new Date(row.startAt), endAt: new Date(row.endAt),
              })));
              const plannedBreak = scheduled.reduce((sum, { shift: row }) => sum + (row.plannedBreakMinutes ?? 0), 0);
              const shortage = planned.unspecified ? 0 : Math.max(0, statutoryBreakMinutes(planned.minutes) - plannedBreak);
              return (
                <li key={member.employeeId} className="grid min-h-[4.5rem] grid-cols-[11rem_minmax(0,1fr)]">
                  <div className="sticky left-0 z-10 flex min-w-0 flex-col justify-center bg-card px-3 py-2">
                    <p className="break-words text-sm font-semibold">{member.name}{member.kind === "support" && <span className="ml-1 text-xs font-normal text-muted-foreground">応援</span>}</p>
                    {conflicting && <p className="text-xs font-medium text-warn-text">他店舗と時間が重複</p>}
                    {shift?.position && <p className="text-xs text-muted-foreground">{shift.position}</p>}
                    {shift?.fromPreference && <p className="text-xs text-primary">希望から自動反映</p>}
                    {scheduled.some(({ shift: row }) => row.isDraft) && <p className="text-xs font-semibold text-warn-text" data-testid="shift-pending-label">未公開の下書き</p>}
                    {shift && <p className="text-xs text-muted-foreground">{planned.unspecified ? "休憩未設定" : `予定実働 ${minutesLabel(planned.minutes)}`}</p>}
                    {shortage > 0 && <p className="text-xs font-medium text-warn-text">休憩が最低{shortage}分不足</p>}
                    {preference?.kind === "standby" && <p className="text-xs text-muted-foreground">応援可能 {preference.startTime}〜{preference.endTime}</p>}
                    {preference?.kind === "off" && <p className="text-xs text-muted-foreground">休み希望</p>}
                    {scheduled.length > 0 && <button type="button" disabled={drag !== null} className="mt-1 self-start text-xs text-primary hover:underline" onClick={() => onEdit({ employeeId: member.employeeId, date, addSlot: true })}>勤務枠を追加</button>}
                    {wish && <p className="text-xs text-muted-foreground">希望 {timelineTime(minutes(wish.startAt))}〜{timelineTime(minutes(wish.endAt))}</p>}
                    <HolidayRowAction holidays={holidays} employeeId={member.employeeId} name={member.name} date={date} hasShift={scheduled.length > 0} className="mt-1" />
                    {wish && !allOnShiftTimeGrid(step, preference?.startTime, preference?.endTime) && <p className="text-xs text-warn-text" data-testid="shift-preference-off-grid">{step}分刻み外の希望のため反映不可。勤務を追加して時刻を選んでください</p>}
                  </div>
                  <div className="relative" style={lineStyle}>
                    {scheduled.length ? scheduled.map(({ shift: row, range }) => (
                      <DraggableShift key={row.id}
                        range={range}
                        disabled={drag !== null}
                        axis={{ start, end }}
                        step={step}
                        pending={!!row.isDraft}
                        label={`${member.name} ${dayLabel(date)}の${row.isDraft ? "未公開の下書きの" : ""}勤務を編集`}
                        onEdit={(times, mode) => onEdit({
                          employeeId: member.employeeId,
                          date,
                          slot: row.slot,
                          proposedTimes: times && {
                            startTime: fromMinutes(times.start),
                            endTime: fromMinutes(times.end),
                            breakOffsetMinutes: mode === "move" ? times.start - range.start : 0,
                            source: "drag",
                          },
                        })}
                      />
                    )) : (
                      <button type="button" aria-label={`${member.name} ${dayLabel(date)}の勤務を追加`}
                        onClick={(e) => pickTime(e, member.employeeId)}
                        style={position(start, DAY_MINUTES)}
                        className="absolute inset-y-0 h-full hover:bg-talmo-leaf/30 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary"
                        data-testid="shift-timeline-slot" />
                    )}
                    {wish && (published || !allOnShiftTimeGrid(step, preference?.startTime, preference?.endTime) || (!!holidays?.data?.payrollApplies && holidays.isMarked(member.employeeId, date)) ? (
                      <span aria-hidden="true" style={position(minutes(wish.startAt), minutes(wish.endAt))}
                        className="pointer-events-none absolute bottom-1.5 h-4 rounded-sm border border-dashed border-primary bg-talmo-leaf/25" />
                    ) : (
                      <button type="button" style={position(minutes(wish.startAt), minutes(wish.endAt))}
                        className="absolute bottom-0 h-6 min-w-2 rounded-sm px-0.5 focus-visible:outline-2 focus-visible:outline-primary"
                        disabled={drag !== null} data-testid="shift-apply-preference"
                        aria-label={`${member.name}の希望 ${timelineTime(minutes(wish.startAt))}〜${timelineTime(minutes(wish.endAt))} を下書きに反映`}
                        onClick={() => onEdit({
                          employeeId: member.employeeId, date,
                          proposedTimes: {
                            startTime: fromMinutes(minutes(wish.startAt)), endTime: fromMinutes(minutes(wish.endAt)),
                            breakOffsetMinutes: 0, source: "preference",
                          },
                        })}>
                        <span aria-hidden="true" className="block h-4 w-full rounded-sm border border-dashed border-primary bg-talmo-leaf/35 hover:bg-talmo-leaf" />
                      </button>
                    ))}
                    {scheduled.length === 0 && (
                      <Button type="button" size="sm" variant="outline" className="absolute top-2.5 left-2 min-h-9 bg-card"
                        aria-label={`${member.name} ${dayLabel(date)}の勤務を追加`} data-testid="shift-add"
                        onClick={() => onEdit({ employeeId: member.employeeId, date })}>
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
