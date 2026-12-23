import { DAY_MINUTES } from "@/lib/talmo/staffing";
import { DEFAULT_SHIFT_TIME_STEP, isMinuteOnGrid } from "@/lib/talmo/shiftTimeStep";

export type DragMode = "move" | "start" | "end";
export type ShiftInterval = { start: number; end: number };

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** 開始も終了も刻みに合う勤務だけをドラッグで動かせる。刻み外の勤務は、編集画面で時刻を選び直す。 */
export const isIntervalOnGrid = (interval: ShiftInterval, stepMinutes: number) =>
  isMinuteOnGrid(interval.start, stepMinutes) && isMinuteOnGrid(interval.end, stepMinutes);

/**
 * シフトの開始日は維持し、終了は開始から1刻み以上24時間以内に収める。
 * stepMinutes を省略すると従来どおり(15分刻み、開始は23:59まで)。指定すると開始も刻みに合う最終時刻までに収める。
 */
export function shiftDragRange(
  original: ShiftInterval,
  limits: ShiftInterval,
  mode: DragMode,
  deltaMinutes: number,
  stepMinutes?: number
): ShiftInterval {
  const step = stepMinutes ?? DEFAULT_SHIFT_TIME_STEP;
  const delta = Math.round(deltaMinutes / step) * step;
  const minDuration = Math.min(step, original.end - original.start);
  const lastStart = stepMinutes === undefined ? DAY_MINUTES - 1 : Math.floor((DAY_MINUTES - 1) / step) * step;
  if (mode === "start") {
    return {
      start: clamp(original.start + delta, Math.max(limits.start, original.end - DAY_MINUTES), Math.min(lastStart, original.end - minDuration)),
      end: original.end,
    };
  }
  if (mode === "end") {
    return { start: original.start, end: clamp(original.end + delta, original.start + minDuration, Math.min(limits.end, original.start + DAY_MINUTES)) };
  }
  const offset = clamp(delta, limits.start - original.start, Math.min(lastStart - original.start, limits.end - original.end));
  return { start: original.start + offset, end: original.end + offset };
}
