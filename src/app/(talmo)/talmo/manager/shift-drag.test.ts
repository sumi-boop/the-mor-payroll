import { describe, expect, it } from "vitest";
import { shiftDragRange } from "./shift-drag";

describe("時間軸での勤務変更", () => {
  const day = { start: 480, end: 1440 };
  const shift = { start: 540, end: 1080 };

  it("ドラッグは15分単位で、勤務全体か指定された端だけを動かす", () => {
    expect(shiftDragRange(shift, day, "move", 21)).toEqual({ start: 555, end: 1095 });
    expect(shiftDragRange(shift, day, "start", 29)).toEqual({ start: 570, end: 1080 });
    expect(shiftDragRange(shift, day, "end", -29)).toEqual({ start: 540, end: 1050 });
  });

  it("勤務の開始日と有効な長さを維持して日またぎを扱う", () => {
    const late = { start: 1320, end: 1560 };
    const nextMorning = { start: 0, end: 1920 };
    expect(shiftDragRange(late, nextMorning, "end", 30)).toEqual({ start: 1320, end: 1590 });
    expect(shiftDragRange(late, nextMorning, "move", 240)).toEqual({ start: 1439, end: 1679 });
    expect(shiftDragRange(late, nextMorning, "end", -300)).toEqual({ start: 1320, end: 1335 });
  });
});
