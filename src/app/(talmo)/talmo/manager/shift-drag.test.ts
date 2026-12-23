import { describe, expect, it } from "vitest";
import { isIntervalOnGrid, shiftDragRange } from "./shift-drag";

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

  it("店舗の刻み(5・10・15・30分)でドラッグが丸まり、既定は従来の15分", () => {
    expect(shiftDragRange(shift, day, "move", 7, 5)).toEqual({ start: 545, end: 1085 });
    expect(shiftDragRange(shift, day, "move", 7, 10)).toEqual({ start: 550, end: 1090 });
    expect(shiftDragRange(shift, day, "start", 21, 30)).toEqual({ start: 570, end: 1080 });
    expect(shiftDragRange(shift, day, "end", -8, 15)).toEqual({ start: 540, end: 1065 });
    expect(shiftDragRange(shift, day, "end", -8)).toEqual(shiftDragRange(shift, day, "end", -8, 15));
  });

  it("刻みを指定すると、開始は23:55など刻みに合う最終時刻までで、日またぎの長さと開始日を維持する", () => {
    const late = { start: 1320, end: 1560 };
    const nextMorning = { start: 0, end: 1920 };
    expect(shiftDragRange(late, nextMorning, "move", 240, 5)).toEqual({ start: 1435, end: 1675 });
    expect(shiftDragRange(late, nextMorning, "move", 240, 30)).toEqual({ start: 1410, end: 1650 });
    expect(shiftDragRange(late, nextMorning, "end", -300, 30)).toEqual({ start: 1320, end: 1350 });
    expect(shiftDragRange({ start: 1435, end: 1500 }, nextMorning, "end", 1000, 5)).toEqual({ start: 1435, end: 1920 });
  });

  it("開始・終了が刻みに合う勤務だけが、刻みの単位でドラッグできる", () => {
    expect(isIntervalOnGrid({ start: 540, end: 1080 }, 30)).toBe(true);
    expect(isIntervalOnGrid({ start: 1435, end: 1500 }, 5)).toBe(true);
    expect(isIntervalOnGrid({ start: 1435, end: 1500 }, 15)).toBe(false);
    expect(isIntervalOnGrid({ start: 545, end: 1080 }, 10)).toBe(false);
  });
});
