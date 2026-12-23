/** 従業員ごとの法定休日: 暦日で分ける休日時間・休憩位置の曖昧さ・計算エンジン(DB非依存) */
import { describe, expect, it } from "vitest";
import { type PayRules, calcHourlyPay, unsetHolidayWeeks } from "@/lib/talmo/payEngine";
import { holidayWork, parseJst } from "@/lib/talmo/time";

const at = (date: string, time: string) => parseJst(date, time);
const MON_7 = new Set(["2026-12-07"]);
/** 休日の分と休憩位置の曖昧さだけを見る(深夜の重なりは下の月給者の試験で見る) */
const hw = (seg: Parameters<typeof holidayWork>[0], dates: ReadonlySet<string>) => {
  const { minutes, ambiguous } = holidayWork(seg, dates);
  return { minutes, ambiguous };
};

describe("holidayWork: 指定した暦日にある実働だけを数える", () => {
  it("翌日にまたがる勤務は、休日の暦日にある分だけ(開始が前日でも終了が翌日でも)", () => {
    const base = { breakMinutes: 0 };
    // 12/6 22:00〜12/7 03:00 → 12/7(休日)にある 0:00〜3:00 の180分
    expect(hw({ ...base, startAt: at("2026-12-06", "22:00"), endAt: at("2026-12-07", "03:00") }, MON_7)).toEqual({ minutes: 180, ambiguous: false });
    // 12/7 22:00〜12/8 02:00 → 休日の 22:00〜24:00 の120分だけ
    expect(hw({ ...base, startAt: at("2026-12-07", "22:00"), endAt: at("2026-12-08", "02:00") }, MON_7)).toEqual({ minutes: 120, ambiguous: false });
    expect(hw({ ...base, startAt: at("2026-12-08", "09:00"), endAt: at("2026-12-08", "17:00") }, MON_7)).toEqual({ minutes: 0, ambiguous: false });
  });

  it("休憩の時間帯が分かれば、休日側の休憩だけを引く", () => {
    const seg = { breakMinutes: 30, startAt: at("2026-12-06", "22:00"), endAt: at("2026-12-07", "03:00") };
    const night = { start: at("2026-12-06", "23:00"), end: at("2026-12-06", "23:30") };
    const holiday = { start: at("2026-12-07", "01:00"), end: at("2026-12-07", "01:30") };
    expect(hw({ ...seg, breaks: [night] }, MON_7)).toEqual({ minutes: 180, ambiguous: false });
    expect(hw({ ...seg, breaks: [holiday] }, MON_7)).toEqual({ minutes: 150, ambiguous: false });
  });

  it("休憩の時間帯が不明で、置き場所により休日の分が変わるときは曖昧(推定しない)。境をまたがない勤務は曖昧ではない", () => {
    const straddle = { breakMinutes: 30, startAt: at("2026-12-06", "23:00"), endAt: at("2026-12-07", "02:00") };
    expect(hw(straddle, MON_7).ambiguous).toBe(true);
    // 休憩がなければ位置は関係ない
    expect(hw({ ...straddle, breakMinutes: 0 }, MON_7)).toEqual({ minutes: 120, ambiguous: false });
    expect(hw({ breakMinutes: 60, startAt: at("2026-12-07", "09:00"), endAt: at("2026-12-07", "18:00") }, MON_7)).toEqual({ minutes: 480, ambiguous: false });
  });
});

const rules = (holidayRule: PayRules["holidayRule"], extra: Partial<PayRules> = {}): PayRules => ({
  weekStartDay: 1, holidayRule, legalHolidayWeekday: null, holidays: new Map(), roundingMode: "round", roundingScope: "month_item", ...extra,
});

describe("calcHourlyPay: holidayRule=employee", () => {
  it("休日の暦日にある分だけ35%。基本・深夜は全時間に付き、深夜は休日と重なっても別に25%", () => {
    // 12/6 22:00〜12/7 03:00(300分・すべて深夜)。12/7が休日 → 休日180分
    const p = calcHourlyPay([{ workDate: "2026-12-06", workMinutes: 300, nightMinutes: 300, wage: 1000, holidayMinutes: 180 }], rules("employee"));
    expect(p).toMatchObject({ holidayMinutes: 180, holidayAllowance: 1050, baseSalary: 5000, nightAllowance: 1250, overtimeMinutes: 0 });
    expect(p.daily[0]).toMatchObject({ regularMinutes: 120, holidayMinutes: 180 });
  });

  it("休日でない分は開始日の通常労働として日8時間・週40時間に数える(休日の分は数えない)", () => {
    // 1日10時間(うち休日2時間)→ 通常8時間で日の時間外は0。休日を含まない同じ勤務なら2時間が時間外
    const withHoliday = calcHourlyPay([{ workDate: "2026-12-08", workMinutes: 600, nightMinutes: 0, wage: 1200, holidayMinutes: 120 }], rules("employee"));
    expect(withHoliday).toMatchObject({ overtimeMinutes: 0, holidayMinutes: 120 });
    const plain = calcHourlyPay([{ workDate: "2026-12-08", workMinutes: 600, nightMinutes: 0, wage: 1200, holidayMinutes: 0 }], rules("employee"));
    expect(plain).toMatchObject({ overtimeMinutes: 120, holidayMinutes: 0 });
  });

  it("共通の曜日・日付の休日は使わない。従来の方式は従来どおり", () => {
    const day = { workDate: "2026-12-06", workMinutes: 240, nightMinutes: 0, wage: 1000 }; // 日曜
    const shared = new Map([["2026-12-06", "legal" as const]]);
    expect(calcHourlyPay([day], rules("employee", { holidays: shared })).holidayMinutes).toBe(0);
    expect(calcHourlyPay([day], rules("weekday", { legalHolidayWeekday: 0 })).holidayAllowance).toBe(1400);
    expect(calcHourlyPay([day], rules("dates", { holidays: shared })).holidayAllowance).toBe(1400);
  });
});

describe("unsetHolidayWeeks", () => {
  it("勤務のあった週に指定がなければ、その週の起算日を返す。前後の月の指定も週の範囲で数える", () => {
    const designated = new Set(["2026-11-30", "2026-12-14"]);
    // 週(月曜起算): 11/30〜12/6 は指定あり、12/7〜12/13 は指定なし、12/14〜12/20 は指定あり
    expect(unsetHolidayWeeks(["2026-12-01", "2026-12-09", "2026-12-15"], designated, 1)).toEqual(["2026-12-07"]);
    expect(unsetHolidayWeeks([], designated, 1)).toEqual([]);
  });
});
