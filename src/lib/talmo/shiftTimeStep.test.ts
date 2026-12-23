import { describe, expect, it } from "vitest";
import {
  allOnShiftTimeGrid, effectiveShiftTimeStep, isOnShiftTimeGrid, offGridShiftBoundary, readShiftTimeStep, shiftTimeGrid, shiftTimeStepSchema,
} from "./shiftTimeStep";

describe("勤務時間の刻み", () => {
  it("設定できるのは5・10・15・30分だけ。未設定の画面は15分、DBの値は未設定のままnull", () => {
    for (const ok of [5, 10, 15, 30]) expect(shiftTimeStepSchema.safeParse(ok).success).toBe(true);
    for (const bad of [0, 1, 20, 60, "15", null, 7.5]) expect(shiftTimeStepSchema.safeParse(bad).success).toBe(false);
    expect(effectiveShiftTimeStep(null)).toBe(15);
    expect(effectiveShiftTimeStep(undefined)).toBe(15);
    expect(effectiveShiftTimeStep(99)).toBe(15);
    expect(effectiveShiftTimeStep(5)).toBe(5);
    expect(readShiftTimeStep(null)).toBeNull();
    expect(readShiftTimeStep(30)).toBe(30);
  });

  it("選択肢は刻みごとに00:00から23:xxまで。23:55は5分だけにある", () => {
    expect(shiftTimeGrid(30)).toHaveLength(48);
    expect(shiftTimeGrid(15)).toHaveLength(96);
    expect(shiftTimeGrid(10)).toHaveLength(144);
    expect(shiftTimeGrid(5)).toHaveLength(288);
    expect(shiftTimeGrid(5).at(-1)).toBe("23:55");
    expect(shiftTimeGrid(15).at(-1)).toBe("23:45");
    expect(isOnShiftTimeGrid("23:55", 5)).toBe(true);
    expect(isOnShiftTimeGrid("23:55", 15)).toBe(false);
    expect(isOnShiftTimeGrid("9:00", 5)).toBe(false);
    expect(allOnShiftTimeGrid(15, "09:00", null, undefined, "17:45")).toBe(true);
    expect(allOnShiftTimeGrid(15, "09:00", "17:50")).toBe(false);
  });

  it("開始と終了は別々に判定し、変更していない既存の値は刻み外でも許す。刻み未設定なら何も拒否しない", () => {
    const old = { startTime: "09:07", endTime: "17:43" };
    expect(offGridShiftBoundary(null, { startTime: "09:01", endTime: "17:02" })).toBeNull();
    expect(offGridShiftBoundary(15, old, old)).toBeNull();
    expect(offGridShiftBoundary(15, { startTime: "09:07", endTime: "17:45" }, old)).toBeNull();
    expect(offGridShiftBoundary(15, { startTime: "09:15", endTime: "17:43" }, old)).toBeNull();
    expect(offGridShiftBoundary(15, { startTime: "09:10", endTime: "17:43" }, old)).toBe("start");
    expect(offGridShiftBoundary(15, { startTime: "09:07", endTime: "17:40" }, old)).toBe("end");
    expect(offGridShiftBoundary(15, { startTime: "09:07", endTime: "17:43" })).toBe("start"); // 新規の勤務
    expect(offGridShiftBoundary(5, { startTime: "23:55", endTime: "00:05" })).toBeNull();
  });
});
