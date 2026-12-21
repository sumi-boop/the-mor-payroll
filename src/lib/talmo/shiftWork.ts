import { addDays, isValidTime, jstDateOf, parseJst, workBreakdown } from "./time";

const MINUTE_MS = 60_000;

export type PlannedBreak = {
  plannedBreakMinutes: number | null;
  plannedBreakStartTime: string | null;
};

/** 労基法第34条。休憩を除いたその日の労働時間で判定する。 */
export function statutoryBreakMinutes(workMinutes: number) {
  if (workMinutes > 8 * 60) return 60;
  return workMinutes > 6 * 60 ? 45 : 0;
}

export function plannedBreakInterval(startAt: Date, endAt: Date, plan: PlannedBreak) {
  const { plannedBreakMinutes: minutes, plannedBreakStartTime: time } = plan;
  if (minutes === null || !Number.isInteger(minutes) || minutes <= 0 || !time || !isValidTime(time)) return null;
  const day = jstDateOf(startAt);
  const first = parseJst(day, time);
  const start = first < startAt ? parseJst(addDays(day, 1), time) : first;
  const end = new Date(start.getTime() + minutes * MINUTE_MS);
  return start > startAt && end < endAt ? { start, end } : null;
}

export function plannedWork(startAt: Date, endAt: Date, plan: PlannedBreak) {
  const { plannedBreakMinutes: minutes, plannedBreakStartTime: time } = plan;
  if (minutes === null || !Number.isInteger(minutes) || minutes < 0 || minutes * MINUTE_MS >= endAt.getTime() - startAt.getTime()) return null;
  if (time === null) return workBreakdown({ startAt, endAt, breakMinutes: minutes });
  const interval = plannedBreakInterval(startAt, endAt, plan);
  return interval ? workBreakdown({ startAt, endAt, breakMinutes: minutes, breaks: [interval] }) : null;
}

export function sumPlannedShifts(shifts: (PlannedBreak & { date: string; startAt: Date; endAt: Date })[]) {
  let minutes = 0;
  let unspecified = 0;
  const days = new Set<string>();
  for (const shift of shifts) {
    days.add(shift.date);
    const work = plannedWork(shift.startAt, shift.endAt, shift);
    if (work === null) unspecified++;
    else minutes += work.workMinutes;
  }
  return { minutes, days: days.size, unspecified };
}
