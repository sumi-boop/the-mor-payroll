import { plannedBreakInterval, plannedWork, type PlannedBreak } from "./shiftWork";
import { type WorkSegment, holidayWork, onDutySpans, workBreakdown } from "./time";

export type PayPreview =
  | { status: "unavailable"; month: string; reason: string }
  | { status: "finalized"; month: string; net: number; payable: number; payDate: string; version: number }
  | { status: "estimate"; month: string; gross: number; net: number | null; method: "transfer" | "cash" | null; actualMinutes: number; futureMinutes: number };

type ShiftTime = { storeId: string; startAt: Date; endAt: Date };
type ActualShift = WorkSegment & ShiftTime & { workDate: string };
type PublishedShift = PlannedBreak & ShiftTime & { date: string };

export function hasOverlappingWork(segments: Pick<WorkSegment, "startAt" | "endAt" | "offDuty">[]) {
  const ordered = segments.flatMap(onDutySpans).sort((a, b) => a[0] - b[0]);
  return ordered.some(([start], i) => i > 0 && start < ordered[i - 1][1]);
}

/** legalHolidays: 本人に指定された法定休日の暦日(従業員ごとの指定のとき)。その暦日にある分を holidayMinutes に入れる */
export function previewWork(actual: ActualShift[], shifts: PublishedShift[], now: Date, legalHolidays: ReadonlySet<string> = new Set()) {
  const planned = shifts.filter((shift) => {
    const rows = actual.filter((row) => row.storeId === shift.storeId && row.workDate === shift.date);
    const multiple = shifts.some((other) => other !== shift && other.storeId === shift.storeId && other.date === shift.date);
    return multiple
      ? !rows.some((row) => onDutySpans(row).some(([start, end]) => start < shift.endAt.getTime() && end > shift.startAt.getTime()))
      : rows.length === 0;
  });
  if (planned.some((s) => s.endAt <= now)) return { ok: false as const, reason: "確定シフトに打刻を確認できていない勤務があります。" };
  if (hasOverlappingWork([...actual, ...planned])) return { ok: false as const, reason: "勤務時間に重複があります。" };

  const holiday = (seg: WorkSegment, minutes: number) => {
    const h = holidayWork(seg, legalHolidays);
    return { holidayMinutes: Math.min(h.minutes, minutes), holidayAmbiguous: h.ambiguous };
  };
  const work = actual.map((s) => {
    const w = workBreakdown(s);
    return { workDate: s.workDate, ...w, ...holiday(s, w.workMinutes), scheduled: false };
  });
  if (work.some((s) => s.breakPositionAssumed)) return { ok: false as const, reason: "深夜にかかる実績の休憩時間帯を確認中です。" };
  for (const shift of planned) {
    const duration = plannedWork(shift.startAt, shift.endAt, shift);
    if (!duration) return { ok: false as const, reason: "確定シフトに予定休憩が未設定の勤務があります。" };
    if (duration.breakPositionAssumed) return { ok: false as const, reason: "深夜にかかる確定シフトの休憩開始時刻を確認中です。" };
    const interval = plannedBreakInterval(shift.startAt, shift.endAt, shift);
    const seg = { startAt: shift.startAt, endAt: shift.endAt, breakMinutes: shift.plannedBreakMinutes ?? 0, breaks: interval ? [interval] : null };
    work.push({ workDate: shift.date, ...duration, ...holiday(seg, duration.workMinutes), scheduled: true });
  }
  if (work.some((s) => s.holidayAmbiguous)) return { ok: false as const, reason: "法定休日をまたぐ勤務の休憩時間帯を確認中です。" };
  return { ok: true as const, work };
}
