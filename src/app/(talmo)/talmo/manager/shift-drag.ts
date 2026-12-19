import { DAY_MINUTES } from "@/lib/talmo/staffing";

export type DragMode = "move" | "start" | "end";
export type ShiftInterval = { start: number; end: number };

const STEP_MINUTES = 15;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** シフトの開始日は維持し、終了は開始から1分以上24時間以内に収める。 */
export function shiftDragRange(original: ShiftInterval, limits: ShiftInterval, mode: DragMode, deltaMinutes: number): ShiftInterval {
  const delta = Math.round(deltaMinutes / STEP_MINUTES) * STEP_MINUTES;
  const minDuration = Math.min(STEP_MINUTES, original.end - original.start);
  const lastStart = DAY_MINUTES - 1;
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
