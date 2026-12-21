/**
 * 日付・時刻・労働時間の純粋関数(DB非依存)。
 * 暦日は "YYYY-MM-DD"(JST)、時刻は UTC の Date で保持する。日本にサマータイムは無いためJSTは常にUTC+9。
 */

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const MIN = 60 * 1000;
const DAY_MIN = 24 * 60;

/** 法定労働時間(1日)。これを超えた分を時間外とする。 */
export const DAILY_REGULAR_MINUTES = 8 * 60;
/** 深夜帯: 22:00〜翌05:00(JST) */
const NIGHT_START_MIN = 22 * 60;
const NIGHT_END_MIN = 5 * 60;

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
export const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const LOCAL_DT_RE = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d)$/;

export function isValidDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function isValidTime(value: string): boolean {
  return TIME_RE.test(value);
}

/** Date → JST暦日 */
export function jstDateOf(d: Date): string {
  return new Date(d.getTime() + JST_OFFSET_MS).toISOString().slice(0, 10);
}

/** JST暦日+時刻("HH:MM") → Date */
export function parseJst(date: string, time: string): Date {
  return new Date(`${date}T${time}:00+09:00`);
}

/** "YYYY-MM-DDTHH:MM"(JSTのローカル日時) → Date。不正なら null */
export function parseJstLocal(value: string): Date | null {
  const m = LOCAL_DT_RE.exec(value);
  if (!m || !isValidDate(m[1])) return null;
  return parseJst(m[1], `${m[2]}:${m[3]}`);
}

export function formatJstLocal(d: Date): string {
  return new Date(d.getTime() + JST_OFFSET_MS).toISOString().slice(0, 16);
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round(
    (new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) / (DAY_MIN * MIN)
  );
}

export function eachDate(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/** 0=日 ... 6=土 */
export function weekdayOf(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}

export function monthRange(targetMonth: string): { first: string; last: string } {
  const first = `${targetMonth}-01`;
  const [y, m] = targetMonth.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  return { first, last };
}

/** 終了時刻が開始時刻以下なら翌日として扱う(日またぎ) */
export function shiftInstants(date: string, startTime: string, endTime: string): { startAt: Date; endAt: Date } {
  const startAt = parseJst(date, startTime);
  let endAt = parseJst(date, endTime);
  if (endAt.getTime() <= startAt.getTime()) endAt = parseJst(addDays(date, 1), endTime);
  return { startAt, endAt };
}

export type BreakInterval = { start: Date; end: Date };
export type WorkSegment = {
  startAt: Date;
  endAt: Date;
  breakMinutes: number;
  /** 休憩の時間帯(打刻から得た実際の区間)。省略/nullは「時間帯が不明」(分数だけ分かる) */
  breaks?: BreakInterval[] | null;
  offDuty?: BreakInterval[];
};
export type WorkBreakdown = {
  grossMinutes: number;
  workMinutes: number;
  nightMinutes: number;
  /** 休憩の時間帯が分からず、規則で深夜/通常に割り振った(深夜割増に影響し得る)場合 true */
  breakPositionAssumed: boolean;
};

function nightWindows(startDay: string, endDay: string): [number, number][] {
  const out: [number, number][] = [];
  for (const day of eachDate(addDays(startDay, -1), endDay)) {
    const base = parseJst(day, "00:00").getTime();
    out.push([base, base + NIGHT_END_MIN * MIN], [base + NIGHT_START_MIN * MIN, base + DAY_MIN * MIN]);
  }
  return out;
}

function overlapMs(aS: number, aE: number, bS: number, bE: number): number {
  return Math.max(0, Math.min(aE, bE) - Math.max(aS, bS));
}

/** 休憩区間を勤務区間に切り詰めて重なりを統合する */
function mergeBreaks(breaks: BreakInterval[], startMs: number, endMs: number): [number, number][] {
  const clipped = breaks
    .map((b) => [Math.max(b.start.getTime(), startMs), Math.min(b.end.getTime(), endMs)] as [number, number])
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [s, e] of clipped) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  return merged;
}

export function onDutySpans(seg: Pick<WorkSegment, "startAt" | "endAt" | "offDuty">): [number, number][] {
  const end = seg.endAt.getTime();
  let start = seg.startAt.getTime();
  const spans: [number, number][] = [];
  for (const [offStart, offEnd] of mergeBreaks(seg.offDuty ?? [], start, end)) {
    if (offStart > start) spans.push([start, offStart]);
    start = offEnd;
  }
  if (end > start) spans.push([start, end]);
  return spans;
}

/** 秒を丸めずに休憩と勤務の長さを集計する。 */
export function workDuration(seg: WorkSegment) {
  const duty = onDutySpans(seg);
  const duration = duty.reduce((sum, [a, b]) => sum + b - a, 0);
  const breakMs = seg.breaks
    ? duty.flatMap(([a, b]) => mergeBreaks(seg.breaks!, a, b)).reduce((sum, [a, b]) => sum + b - a, 0)
    : Math.min(duration, Math.max(0, seg.breakMinutes) * MIN);
  return { workMinutes: (duration - breakMs) / MIN, breakMinutes: breakMs / MIN };
}

/** 実際の出勤区間と休憩から勤務分・深夜分を集計する。分数だけの休憩は通常時間帯から差し引く。 */
export function workBreakdown(seg: WorkSegment): WorkBreakdown {
  const duty = onDutySpans(seg);
  const grossMinutes = Math.round(duty.reduce((sum, [a, b]) => sum + b - a, 0) / MIN);
  const windows = nightWindows(jstDateOf(seg.startAt), jstDateOf(seg.endAt));
  let nightGross = 0;
  for (const [start, end] of duty) {
    for (const [ws, we] of windows) {
      const o = overlapMs(start, end, ws, we);
      if (o > 0) nightGross += Math.round(o / MIN);
    }
  }
  nightGross = Math.min(nightGross, grossMinutes);

  if (seg.breaks) {
    const merged = duty.flatMap(([a, b]) => mergeBreaks(seg.breaks!, a, b));
    const breakMs = merged.reduce((sum, [a, b]) => sum + (b - a), 0);
    let nightBreakMs = 0;
    for (const [a, b] of merged) for (const [ws, we] of windows) nightBreakMs += overlapMs(a, b, ws, we);
    const workMinutes = grossMinutes - Math.min(Math.round(breakMs / MIN), grossMinutes);
    const nightMinutes = Math.min(workMinutes, Math.max(0, nightGross - Math.round(nightBreakMs / MIN)));
    return { grossMinutes, workMinutes, nightMinutes, breakPositionAssumed: false };
  }

  const breakMinutes = Math.min(Math.max(0, Math.trunc(seg.breakMinutes)), grossMinutes);
  const dayGross = grossMinutes - nightGross;
  const breakFromDay = Math.min(breakMinutes, dayGross);
  const nightMinutes = Math.max(0, nightGross - (breakMinutes - breakFromDay));
  const assumed = breakMinutes > 0 && nightGross > 0 && dayGross > 0;
  return { grossMinutes, workMinutes: grossMinutes - breakMinutes, nightMinutes, breakPositionAssumed: assumed };
}

export type DayTotal = { workDate: string; workMinutes: number; nightMinutes: number };

/** 同じ暦日の勤務(店舗応援を含む)を本人単位で合算する。時間外の判定は payEngine が行う */
export function sumByDate(entries: DayTotal[]): DayTotal[] {
  const byDate = new Map<string, { work: number; night: number }>();
  for (const e of entries) {
    const cur = byDate.get(e.workDate) ?? { work: 0, night: 0 };
    cur.work += e.workMinutes;
    cur.night += e.nightMinutes;
    byDate.set(e.workDate, cur);
  }
  return [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([workDate, v]) => ({ workDate, workMinutes: v.work, nightMinutes: v.night }));
}

/** date を含む週の起算日(startDay: 0=日 ... 6=土) */
export function weekStartOf(date: string, startDay: number): string {
  return addDays(date, -((weekdayOf(date) - startDay + 7) % 7));
}
