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

export type WorkSegment = { startAt: Date; endAt: Date; breakMinutes: number };
export type WorkBreakdown = { grossMinutes: number; workMinutes: number; nightMinutes: number };

/**
 * 1勤務の労働分・深夜分を求める。
 * - 休憩は「通常時間帯→深夜帯」の順に差し引く(深夜割増の過大計上を避ける取り決め)
 * - 日またぎ勤務は開始日の勤務として1件にまとめ、時間を分断しない
 */
export function workBreakdown(seg: WorkSegment): WorkBreakdown {
  const startMs = seg.startAt.getTime();
  const endMs = seg.endAt.getTime();
  const grossMinutes = Math.max(0, Math.round((endMs - startMs) / MIN));
  const breakMinutes = Math.min(Math.max(0, Math.trunc(seg.breakMinutes)), grossMinutes);

  let nightGross = 0;
  const startDay = jstDateOf(seg.startAt);
  const endDay = jstDateOf(seg.endAt);
  for (const day of eachDate(addDays(startDay, -1), endDay)) {
    const base = parseJst(day, "00:00").getTime();
    const windows: [number, number][] = [
      [base, base + NIGHT_END_MIN * MIN],
      [base + NIGHT_START_MIN * MIN, base + DAY_MIN * MIN],
    ];
    for (const [ws, we] of windows) {
      const overlap = Math.min(endMs, we) - Math.max(startMs, ws);
      if (overlap > 0) nightGross += Math.round(overlap / MIN);
    }
  }

  const dayGross = grossMinutes - nightGross;
  const breakFromDay = Math.min(breakMinutes, dayGross);
  const nightMinutes = Math.max(0, nightGross - (breakMinutes - breakFromDay));
  return { grossMinutes, workMinutes: grossMinutes - breakMinutes, nightMinutes };
}

export type DayWork = { workDate: string; workMinutes: number; nightMinutes: number; overtimeMinutes: number };

/** 同じ暦日の勤務(店舗応援を含む)を本人単位で合算し、1日8時間超を時間外とする */
export function summarizeDays(
  entries: { workDate: string; workMinutes: number; nightMinutes: number }[]
): DayWork[] {
  const byDate = new Map<string, { work: number; night: number }>();
  for (const e of entries) {
    const cur = byDate.get(e.workDate) ?? { work: 0, night: 0 };
    cur.work += e.workMinutes;
    cur.night += e.nightMinutes;
    byDate.set(e.workDate, cur);
  }
  return [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([workDate, v]) => ({
      workDate,
      workMinutes: v.work,
      nightMinutes: v.night,
      overtimeMinutes: Math.max(0, v.work - DAILY_REGULAR_MINUTES),
    }));
}
