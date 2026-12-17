import { describe, it, expect } from "vitest";
import {
  type StaffingSlot,
  StaffingValidationError,
  evaluateDay,
  findOverlap,
  isOvernight,
  normalizeSlots,
  requirementsForDay,
  slotSpan,
} from "./staffing";

const slot = (weekday: number, startTime: string, endTime: string, headcount: number): StaffingSlot => ({ weekday, startTime, endTime, headcount });
const MON = 1;
const TUE = 2;
const SUN = 0;
const SAT = 6;
const h = (hh: number, mm = 0) => hh * 60 + mm;

describe("時間帯の扱い", () => {
  it("終了が開始以前なら日またぎ。開始=終了は24時間", () => {
    expect(isOvernight("22:00", "02:00")).toBe(true);
    expect(isOvernight("22:00", "22:00")).toBe(true);
    expect(isOvernight("09:00", "18:00")).toBe(false);
    expect(slotSpan({ startTime: "22:00", endTime: "02:00" })).toEqual({ start: h(22), end: h(26) });
    expect(slotSpan({ startTime: "09:00", endTime: "09:00" })).toEqual({ start: h(9), end: h(33) });
    expect(slotSpan({ startTime: "18:00", endTime: "00:00" })).toEqual({ start: h(18), end: h(24) });
  });
});

describe("保存前の検証(normalizeSlots)", () => {
  it("人数0は取り除かれ、曜日→開始時刻の順に並ぶ", () => {
    const r = normalizeSlots([slot(TUE, "09:00", "12:00", 0), slot(TUE, "13:00", "18:00", 2), slot(MON, "17:00", "22:00", 3), slot(MON, "09:00", "12:00", 1)]);
    expect(r).toEqual([slot(MON, "09:00", "12:00", 1), slot(MON, "17:00", "22:00", 3), slot(TUE, "13:00", "18:00", 2)]);
  });

  it("人数0の行は、重なっていても重複として扱わない(無効な設定)", () => {
    expect(normalizeSlots([slot(MON, "09:00", "18:00", 2), slot(MON, "12:00", "15:00", 0)])).toEqual([slot(MON, "09:00", "18:00", 2)]);
  });

  it("同一曜日で時間帯が重なると拒否し、どの設定が重なるかを理由に出す", () => {
    const run = () => normalizeSlots([slot(MON, "09:00", "13:00", 2), slot(MON, "12:00", "18:00", 3)]);
    expect(run).toThrow(StaffingValidationError);
    expect(run).toThrow(/月曜 09:00〜13:00 と 月曜 12:00〜18:00/);
  });

  it("隣り合う(終了=次の開始)は重複ではない", () => {
    expect(normalizeSlots([slot(MON, "09:00", "13:00", 2), slot(MON, "13:00", "18:00", 3)])).toHaveLength(2);
  });

  it("日またぎが翌日の設定に食い込む場合は拒否する(月 22:00〜02:00 と 火 01:00〜05:00)", () => {
    expect(() => normalizeSlots([slot(MON, "22:00", "02:00", 2), slot(TUE, "01:00", "05:00", 1)])).toThrow(/重なっています/);
    // 翌日の分が終わった後なら重ならない
    expect(normalizeSlots([slot(MON, "22:00", "02:00", 2), slot(TUE, "02:00", "05:00", 1)])).toHaveLength(2);
  });

  it("土曜から日曜へのまたぎ、日曜から月曜へのまたぎ(曜日境界)、土→日→…の折り返しを正しく扱う", () => {
    expect(() => normalizeSlots([slot(SAT, "23:00", "03:00", 2), slot(SUN, "02:00", "06:00", 1)])).toThrow(/重なっています/);
    expect(normalizeSlots([slot(SAT, "23:00", "03:00", 2), slot(SUN, "03:00", "06:00", 1)])).toHaveLength(2);
    expect(() => normalizeSlots([slot(SUN, "20:00", "01:00", 2), slot(MON, "00:30", "04:00", 1)])).toThrow(/重なっています/);
  });

  it("同じ日の内側に収まる設定どうし、同じ開始時刻の設定も拒否する", () => {
    expect(() => normalizeSlots([slot(MON, "09:00", "18:00", 2), slot(MON, "10:00", "11:00", 1)])).toThrow(/重なっています/);
    expect(() => normalizeSlots([slot(MON, "09:00", "12:00", 2), slot(MON, "09:00", "12:00", 1)])).toThrow(/重なっています/);
  });

  it("24時間の設定(開始=終了)は翌日の同時刻まで占有し、同じ曜日の他の設定と重なる", () => {
    expect(() => normalizeSlots([slot(MON, "09:00", "09:00", 1), slot(MON, "20:00", "23:00", 1)])).toThrow(/重なっています/);
    expect(() => normalizeSlots([slot(MON, "09:00", "09:00", 1), slot(TUE, "08:00", "10:00", 1)])).toThrow(/重なっています/);
    expect(normalizeSlots([slot(MON, "09:00", "09:00", 1), slot(TUE, "09:00", "12:00", 1)])).toHaveLength(2);
  });

  it("異なる曜日の同じ時間帯は重複ではない", () => {
    expect(normalizeSlots([slot(MON, "09:00", "18:00", 2), slot(TUE, "09:00", "18:00", 2)])).toHaveLength(2);
  });

  it("形式の不正は行番号つきの理由で拒否する(曜日・時刻・人数)", () => {
    expect(() => normalizeSlots([slot(7, "09:00", "18:00", 1)])).toThrow(/1行目: 曜日/);
    expect(() => normalizeSlots([slot(MON, "9:00", "18:00", 1)])).toThrow(/1行目: 時刻/);
    expect(() => normalizeSlots([slot(MON, "09:00", "24:00", 1)])).toThrow(/時刻/);
    expect(() => normalizeSlots([slot(MON, "09:00", "18:00", 1), slot(TUE, "09:00", "18:00", -1)])).toThrow(/2行目: 必要人数/);
    expect(() => normalizeSlots([slot(MON, "09:00", "18:00", 1.5)])).toThrow(/必要人数/);
    expect(() => normalizeSlots([slot(MON, "09:00", "18:00", 100)])).toThrow(/必要人数/);
    expect(() => normalizeSlots([null])).toThrow(/形式/);
  });

  it("0件でも保存できる(必要人数なし)", () => {
    expect(normalizeSlots([])).toEqual([]);
    expect(findOverlap([])).toBeNull();
  });
});

describe("その日の時間軸への切り出し", () => {
  it("日またぎの設定は、当日分と翌日の早朝分に分かれる", () => {
    const slots = [slot(MON, "22:00", "02:00", 2)];
    expect(requirementsForDay(slots, MON)).toEqual([{ start: h(22), end: h(24), headcount: 2 }]);
    expect(requirementsForDay(slots, TUE)).toEqual([{ start: 0, end: h(2), headcount: 2 }]);
    expect(requirementsForDay(slots, 3)).toEqual([]);
  });
  it("土曜の日またぎは日曜へ、日曜の日またぎは月曜へつながる", () => {
    expect(requirementsForDay([slot(SAT, "23:00", "03:00", 1)], SUN)).toEqual([{ start: 0, end: h(3), headcount: 1 }]);
    expect(requirementsForDay([slot(SUN, "23:00", "03:00", 1)], MON)).toEqual([{ start: 0, end: h(3), headcount: 1 }]);
  });
});

describe("不足判定(evaluateDay)", () => {
  const date = "2026-12-14"; // 月曜
  const slots = [slot(MON, "09:00", "13:00", 2), slot(MON, "17:00", "22:00", 3)];

  it("複数の時間帯を別々に判定する。昼は足りていて夜だけ不足", () => {
    const works = [
      { key: "a", start: h(9), end: h(18) },
      { key: "b", start: h(9), end: h(13) },
      { key: "c", start: h(17), end: h(22) },
    ];
    const r = evaluateDay(date, slots, MON, works);
    expect(r.required).toBe(3);
    expect(r.shortage).toBe(2); // 17:00〜18:00 は a,c の2人(不足1) / 18:00〜22:00 は c の1人(不足2)。日の不足は区間の最大
    expect(r.gaps).toEqual([
      { start: h(17), end: h(18), required: 3, assigned: 2, shortage: 1 },
      { start: h(18), end: h(22), required: 3, assigned: 1, shortage: 2 },
    ]);
  });

  it("日の不足は区間ごとの不足の最大", () => {
    const works = [{ key: "c", start: h(17), end: h(22) }];
    const r = evaluateDay(date, slots, MON, works);
    expect(r.shortage).toBe(2); // 夜は3人必要で1人
    expect(r.gaps.find((g) => g.start === h(9))).toMatchObject({ required: 2, assigned: 0, shortage: 2 });
  });

  it("勤務が時間帯の一部しか重ならない場合は、重ならない区間が不足になる", () => {
    const r = evaluateDay(date, [slot(MON, "09:00", "18:00", 1)], MON, [{ start: h(9), end: h(14) }]);
    expect(r.gaps).toEqual([{ start: h(14), end: h(18), required: 1, assigned: 0, shortage: 1 }]);
    expect(r.segments).toEqual([
      { start: h(9), end: h(14), required: 1, assigned: 1, shortage: 0 },
      { start: h(14), end: h(18), required: 1, assigned: 0, shortage: 1 },
    ]);
  });

  it("充足していれば不足は0。必要人数のない時間帯の勤務は不足にも過剰にも影響しない", () => {
    const works = [
      { key: "a", start: h(8), end: h(14) },
      { key: "b", start: h(8), end: h(14) },
      { key: "c", start: h(16), end: h(23) },
      { key: "d", start: h(16), end: h(23) },
      { key: "e", start: h(16), end: h(23) },
    ];
    const r = evaluateDay(date, slots, MON, works);
    expect(r.shortage).toBe(0);
    expect(r.gaps).toEqual([]);
    expect(r.required).toBe(3);
  });

  it("設定が無い曜日は必要人数0(不足なし)", () => {
    const r = evaluateDay("2026-12-15", slots, TUE, []);
    expect(r).toMatchObject({ required: 0, shortage: 0, gaps: [], segments: [] });
  });

  it("前日から続く日またぎの勤務を、翌日の早朝の区間として数える", () => {
    // 月 22:00〜02:00 に2人必要。月曜の勤務(日またぎ)は火曜0:00〜2:00に残っている
    const s = [slot(MON, "22:00", "02:00", 2)];
    const monday = evaluateDay(date, s, MON, [
      { key: "a", start: h(22), end: h(26) },
      { key: "b", start: h(22), end: h(24) },
    ]);
    expect(monday.shortage).toBe(0);
    const tuesday = evaluateDay("2026-12-15", s, TUE, [
      { key: "a", start: h(22) - h(24), end: h(26) - h(24) }, // 前日 22:00〜今日 02:00
      { key: "b", start: h(22) - h(24), end: 0 }, // 前日 22:00〜今日 0:00(早朝には残らない)
    ]);
    expect(tuesday.segments).toEqual([{ start: 0, end: h(2), required: 2, assigned: 1, shortage: 1 }]);
    expect(tuesday.gaps).toEqual(tuesday.segments);
  });

  it("同じ人の勤務が重なっていても1人と数える", () => {
    const r = evaluateDay(date, [slot(MON, "09:00", "12:00", 2)], MON, [
      { key: "a", start: h(9), end: h(12) },
      { key: "a", start: h(9), end: h(12) },
    ]);
    expect(r.shortage).toBe(1);
  });

  it("時間帯の途中で人数が変わる設定(隣接する2設定)を区間ごとに判定する", () => {
    const r = evaluateDay(date, [slot(MON, "09:00", "12:00", 1), slot(MON, "12:00", "15:00", 3)], MON, [
      { key: "a", start: h(9), end: h(15) },
      { key: "b", start: h(12), end: h(15) },
    ]);
    expect(r.gaps).toEqual([{ start: h(12), end: h(15), required: 3, assigned: 2, shortage: 1 }]);
  });
});
