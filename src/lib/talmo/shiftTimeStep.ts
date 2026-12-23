import { z } from "zod";

/** 店長が勤務を入力・ドラッグするときの時刻の刻み(分)。DBのCHECK制約(stores_shift_time_step_check)と同じ4値。 */
export const SHIFT_TIME_STEPS = [5, 10, 15, 30] as const;
export type ShiftTimeStep = (typeof SHIFT_TIME_STEPS)[number];
/** 未設定の店舗で画面が使う刻み。時間軸のドラッグは従来から15分。 */
export const DEFAULT_SHIFT_TIME_STEP: ShiftTimeStep = 15;

export const shiftTimeStepSchema = z.union([z.literal(5), z.literal(10), z.literal(15), z.literal(30)]);

export const shiftTimeStepLabel = (step: number) => `${step}分`;

/** DBの値(null=未設定)から画面で使う刻みを決める。想定外の値は既定に戻す。 */
export function effectiveShiftTimeStep(value: number | null | undefined): ShiftTimeStep {
  return SHIFT_TIME_STEPS.find((step) => step === value) ?? DEFAULT_SHIFT_TIME_STEP;
}

/** DBの値(null=未設定)をそのまま返す。想定外の値は未設定として扱う。 */
export function readShiftTimeStep(value: number | null | undefined): ShiftTimeStep | null {
  return SHIFT_TIME_STEPS.find((step) => step === value) ?? null;
}

const clockMinutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

/** "HH:MM" が刻みに合っているか。形式が不正な値は合っていない扱い。 */
export function isOnShiftTimeGrid(time: string, step: number): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(time) && clockMinutes(time) % step === 0;
}

/** 希望・パターンなど、渡された時刻がすべて刻みに合うか。空(未設定)は無視する。 */
export const allOnShiftTimeGrid = (step: number, ...times: (string | null | undefined)[]) =>
  times.every((time) => !time || isOnShiftTimeGrid(time, step));

/** 分(0〜)が刻みに合っているか。翌日(1440以上)も同じ規則。 */
export const isMinuteOnGrid = (minutes: number, step: number) => Number.isInteger(minutes) && minutes % step === 0;

/**
 * 保存しようとする開始・終了のうち、刻みに合わず、しかも既存の値のままでもないものを返す。
 * 開始と終了は別々に判定する(終了だけ直す編集で、刻み外の既存の開始は書き換えない)。
 * step が null(店舗が刻みを設定していない)なら従来どおり何も拒否しない。
 */
export function offGridShiftBoundary(
  step: number | null | undefined,
  next: { startTime: string; endTime: string },
  existing?: { startTime: string; endTime: string } | null
): "start" | "end" | null {
  if (step == null) return null;
  if (next.startTime !== existing?.startTime && !isOnShiftTimeGrid(next.startTime, step)) return "start";
  if (next.endTime !== existing?.endTime && !isOnShiftTimeGrid(next.endTime, step)) return "end";
  return null;
}

/** 00:00 から 23:xx までの、刻みに合う "HH:MM" の一覧。 */
export function shiftTimeGrid(step: number): string[] {
  const times: string[] = [];
  for (let minute = 0; minute < 24 * 60; minute += step) {
    times.push(`${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`);
  }
  return times;
}
