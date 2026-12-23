/** 月給者の法定休日労働(従業員ごとの指定)・休日時間の正確な合算・円/1/100円の変換(DB非依存) */
import { describe, expect, it } from "vitest";
import { calcMonthlyHolidayPay, MAX_HOLIDAY_BASIS_CENTS } from "@/lib/talmo/payEngine";
import { holidayWork, parseJst } from "@/lib/talmo/time";
import { centsToYenText, parseYenToCents } from "@/lib/talmo/yenCents";

const at = (date: string, time: string) => parseJst(date, time);
const plus = (d: Date, sec: number) => new Date(d.getTime() + sec * 1000);
const HOLIDAY_7 = new Set(["2026-12-07"]);
const day = (workDate: string, holidayMinutes: number, holidayNightMinutes: number, basisCents: number | null) => ({ workDate, holidayMinutes, holidayNightMinutes, basisCents });
const round = { roundingMode: "round" as const, roundingScope: "month_item" as const };

describe("calcMonthlyHolidayPay: 基準時給×135% + 深夜の重なり25%", () => {
  it("1,000円の基準で休日労働60分は1,350円(月給とは別に加える)。深夜と重なる30分には別に25%", () => {
    expect(calcMonthlyHolidayPay([day("2026-12-07", 60, 0, 100_000)], round)).toMatchObject({ holidayAllowance: 1350, nightAllowance: 0, holidayMinutes: 60, missingBasis: false });
    expect(calcMonthlyHolidayPay([day("2026-12-07", 60, 30, 100_000)], round)).toMatchObject({ holidayAllowance: 1350, nightAllowance: 125, nightMinutes: 30 });
  });

  it("小数の基準(1,234.56円)を誤差なく計算し、丸めの方式と単位に従う", () => {
    const one = [day("2026-12-07", 60, 0, 123_456)];
    // 123456 × 60 × 135 / 600000 = 1666.656
    expect(calcMonthlyHolidayPay(one, round).holidayAllowance).toBe(1667);
    expect(calcMonthlyHolidayPay(one, { ...round, roundingMode: "floor" }).holidayAllowance).toBe(1666);
    expect(calcMonthlyHolidayPay(one, { ...round, roundingMode: "ceil" }).holidayAllowance).toBe(1667);
    // 30分ずつ2日: 月内合算後に1回丸めると1667、日ごとに丸めると833+833
    const two = [day("2026-12-07", 30, 0, 123_456), day("2026-12-14", 30, 0, 123_456)];
    expect(calcMonthlyHolidayPay(two, round).holidayAllowance).toBe(1667);
    expect(calcMonthlyHolidayPay(two, { ...round, roundingScope: "day_item" }).holidayAllowance).toBe(1666);
  });

  it("勤務日ごとに適用される基準が違えばそれぞれで計算する。基準が未設定の休日労働があれば missingBasis(金額に入れず、呼び出し側が止める)", () => {
    const r = calcMonthlyHolidayPay([day("2026-12-07", 60, 0, 100_000), day("2026-12-14", 60, 0, 200_000)], round);
    expect(r.holidayAllowance).toBe(1350 + 2700);
    const missing = calcMonthlyHolidayPay([day("2026-12-07", 60, 0, 100_000), day("2026-12-14", 60, 0, null)], round);
    expect(missing).toMatchObject({ missingBasis: true, holidayAllowance: 1350 });
    // 休日労働のない日は基準がなくても問題ない
    expect(calcMonthlyHolidayPay([day("2026-12-07", 0, 0, null)], round)).toMatchObject({ missingBasis: false, holidayAllowance: 0 });
  });

  it("上限の基準でも安全な整数の範囲で計算できる", () => {
    const r = calcMonthlyHolidayPay([day("2026-12-07", 44_640, 44_640, MAX_HOLIDAY_BASIS_CENTS)], round);
    expect(Number.isSafeInteger(MAX_HOLIDAY_BASIS_CENTS * 44_640 * 135)).toBe(true);
    expect(r.holidayAllowance).toBe((1_000_000 * 744 * 135) / 100); // 744時間×100万円×135%
  });
});

describe("holidayWork: 休日・深夜の重なりは合計してから1回だけ丸める", () => {
  it("休憩の間に分かれた勤務(30秒ずつ2か所)は、境ごとに丸めず合計60秒=1分", () => {
    const start = at("2026-12-06", "23:00");
    // 勤務 23:00〜(翌0:00:30)と(翌0:59:30)〜翌1:00:00。休日(12/7)にある分は30秒+30秒
    const seg = {
      startAt: start, endAt: at("2026-12-07", "01:00"), breakMinutes: 0, breaks: [],
      offDuty: [{ start: plus(at("2026-12-07", "00:00"), 30), end: plus(at("2026-12-07", "00:59"), 30) }],
    };
    expect(holidayWork(seg, HOLIDAY_7)).toMatchObject({ minutes: 1, nightMinutes: 1, ambiguous: false });
  });

  it("休憩の時間帯が分かれば、休日かつ深夜の分から休憩を引く(月給者の深夜25%用)", () => {
    // 12/6 22:00〜12/7 03:00。休日(0:00〜3:00)は全部深夜。休憩 1:00〜1:30 が休日側
    const seg = { startAt: at("2026-12-06", "22:00"), endAt: at("2026-12-07", "03:00"), breakMinutes: 30 };
    expect(holidayWork({ ...seg, breaks: [{ start: at("2026-12-07", "01:00"), end: at("2026-12-07", "01:30") }] }, HOLIDAY_7)).toEqual({ minutes: 150, ambiguous: false, nightMinutes: 150, nightAmbiguous: false });
    expect(holidayWork({ ...seg, breaks: [{ start: at("2026-12-06", "23:00"), end: at("2026-12-06", "23:30") }] }, HOLIDAY_7)).toEqual({ minutes: 180, ambiguous: false, nightMinutes: 180, nightAmbiguous: false });
  });

  it("日またぎ: 休日の暦日に入る分だけ。12/7 22:00〜12/8 02:00 は休日の120分(深夜も120分)で、翌日の分は休日ではない", () => {
    const seg = { startAt: at("2026-12-07", "22:00"), endAt: at("2026-12-08", "02:00"), breakMinutes: 0 };
    expect(holidayWork(seg, HOLIDAY_7)).toEqual({ minutes: 120, ambiguous: false, nightMinutes: 120, nightAmbiguous: false });
  });

  it("休憩の位置が不明: 休日の分が決まっても、深夜の分が休憩の置き方で変わるなら nightAmbiguous", () => {
    // 12/7 20:00〜23:30(すべて休日)。休憩30分の位置が不明: 休日の分は180分で確定だが、深夜(22:00〜)の分は 60〜90分のどちらにもなり得る
    const seg = { startAt: at("2026-12-07", "20:00"), endAt: at("2026-12-07", "23:30"), breakMinutes: 30 };
    expect(holidayWork(seg, HOLIDAY_7)).toMatchObject({ minutes: 180, ambiguous: false, nightAmbiguous: true });
    // 休日の境をまたぐなら休日の分そのものが曖昧
    expect(holidayWork({ startAt: at("2026-12-06", "23:00"), endAt: at("2026-12-07", "02:00"), breakMinutes: 30 }, HOLIDAY_7)).toMatchObject({ ambiguous: true, nightAmbiguous: true });
    // 昼だけの勤務は位置が分からなくても確定する
    expect(holidayWork({ startAt: at("2026-12-07", "09:00"), endAt: at("2026-12-07", "18:00"), breakMinutes: 60 }, HOLIDAY_7)).toEqual({ minutes: 480, ambiguous: false, nightMinutes: 0, nightAmbiguous: false });
    // 休日がすべて深夜帯の勤務なら、休憩が休日の外に置けない限り確定
    expect(holidayWork({ startAt: at("2026-12-07", "22:30"), endAt: at("2026-12-08", "00:00"), breakMinutes: 30 }, HOLIDAY_7)).toEqual({ minutes: 60, ambiguous: false, nightMinutes: 60, nightAmbiguous: false });
  });
});

describe("円の小数と1/100円の整数", () => {
  it("小数第2位までを誤差なく変換する。空は未設定(null)、不正・0・上限超えは undefined", () => {
    expect(parseYenToCents("1234.56")).toBe(123_456);
    expect(parseYenToCents("1234.5")).toBe(123_450);
    expect(parseYenToCents("1250")).toBe(125_000);
    expect(parseYenToCents("0.07")).toBe(7);
    expect(parseYenToCents("19.99")).toBe(1999); // 浮動小数だと 1998.9999… になる値
    expect(parseYenToCents("  ")).toBeNull();
    for (const bad of ["0", "0.00", "-1", "1.234", "1e3", "1,000", "abc", "10000000", "1000000.01"]) expect(parseYenToCents(bad), bad).toBeUndefined();
    expect(parseYenToCents("1000000")).toBe(MAX_HOLIDAY_BASIS_CENTS);
  });

  it("画面表示用: 端数がなければ整数の円", () => {
    expect(centsToYenText(123_456)).toBe("1234.56");
    expect(centsToYenText(125_000)).toBe("1250");
    expect(centsToYenText(7)).toBe("0.07");
    expect(centsToYenText(125_050)).toBe("1250.50");
    expect(centsToYenText(null)).toBe("");
  });
});
