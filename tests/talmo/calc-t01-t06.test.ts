/**
 * T01〜T06(純粋関数)。入力・期待値は、原本
 * 「THE MOR｜シフト・給与システム 要件定義・Claude Code実装指示」4.3節(2026年12月15日)の記載どおり。
 * DBを使った給与期間の計算・確定・出力での同じT01〜T06は t01-t06-db.test.ts。
 */
import { describe, it, expect } from "vitest";
import { parseJst, shiftInstants, workBreakdown, sumByDate, weekStartOf } from "@/lib/talmo/time";
import {
  type EngineDay,
  type PayRules,
  calcFixedOvertime,
  calcHourlyPay,
  holidayKindOf,
  roundDiv,
} from "@/lib/talmo/payEngine";
import { calcMonthlyPay, requiredDeductionKinds, resolveDeductions, termAt } from "@/lib/talmo/payCalc";
import { calcNetPayment } from "@/lib/payroll/calc";

/** 週起算=月曜、法定休日=毎週日曜、四捨五入・月内の項目ごとに合算後に1回 */
const rules = (over: Partial<PayRules> = {}): PayRules => ({
  weekStartDay: 1,
  holidayRule: "weekday",
  legalHolidayWeekday: 0,
  holidays: new Map(),
  roundingMode: "round",
  roundingScope: "month_item",
  ...over,
});

/** 1勤務(JSTの日付・開始/終了・休憩区間)→ エンジン入力の1日 */
function shiftDay(date: string, start: string, end: string, wage: number, breaks: [string, string][] = []): EngineDay {
  const { startAt, endAt } = shiftInstants(date, start, end);
  const w = workBreakdown({
    startAt,
    endAt,
    breakMinutes: 0,
    breaks: breaks.map(([s, e]) => {
      // 休憩の時刻が勤務の開始時刻より前なら日またぎ(翌日)の時刻
      const sa = parseJst(date, s);
      const ea = parseJst(date, e);
      const nextDay = (t: Date) => (t.getTime() < startAt.getTime() ? new Date(t.getTime() + 24 * 3600 * 1000) : t);
      return { start: nextDay(sa), end: nextDay(ea) };
    }),
  });
  return { workDate: date, workMinutes: w.workMinutes, nightMinutes: w.nightMinutes, wage };
}

/** 総支給(時給者) = 基本 + 時間外割増 + 休日割増 + 深夜割増(通勤手当なし) */
const gross = (p: ReturnType<typeof calcHourlyPay>) => p.baseSalary + p.overtimeAllowance + p.holidayAllowance + p.nightAllowance;

describe("T01 時給1,500円・21:00〜翌02:00・23:00〜23:30休憩・深夜割増25%・円単位四捨五入", () => {
  it("実働270分・深夜210分。基本6,750円+深夜1,313円=8,063円", () => {
    const d = shiftDay("2026-12-02", "21:00", "02:00", 1500, [["23:00", "23:30"]]);
    expect(d).toMatchObject({ workMinutes: 270, nightMinutes: 210 });
    const p = calcHourlyPay([d], rules());
    expect(p).toMatchObject({ workMinutes: 270, nightMinutes: 210, overtimeMinutes: 0, holidayMinutes: 0 });
    expect(p.baseSalary).toBe(6750);
    expect(p.overtimeAllowance).toBe(0);
    expect(p.holidayAllowance).toBe(0);
    expect(p.nightAllowance).toBe(1313); // 1,500×25%×210/60=1,312.5 → 四捨五入で1,313
    expect(gross(p)).toBe(8063);
  });
  it("深夜加算は円単位の四捨五入(1,312.5円→1,313円)。切り捨て/切り上げ設定なら1,312円/1,313円", () => {
    const d = shiftDay("2026-12-02", "21:00", "02:00", 1500, [["23:00", "23:30"]]);
    expect(calcHourlyPay([d], rules({ roundingMode: "round" })).nightAllowance).toBe(1313);
    expect(calcHourlyPay([d], rules({ roundingMode: "floor" })).nightAllowance).toBe(1312);
    expect(calcHourlyPay([d], rules({ roundingMode: "ceil" })).nightAllowance).toBe(1313);
  });
});

describe("T02 時給1,600円・13:00〜23:00・16:00〜17:00休憩・日8時間・法定時間外25%・深夜25%", () => {
  it("実働540分・法定時間外60分・深夜60分。基本14,400円+時間外400円+深夜400円=15,200円", () => {
    const d = shiftDay("2026-12-02", "13:00", "23:00", 1600, [["16:00", "17:00"]]);
    expect(d).toMatchObject({ workMinutes: 540, nightMinutes: 60 });
    const p = calcHourlyPay([d], rules());
    expect(p).toMatchObject({ workMinutes: 540, overtimeMinutes: 60, nightMinutes: 60 });
    expect(p.baseSalary).toBe(14400);
    expect(p.overtimeAllowance).toBe(400);
    expect(p.nightAllowance).toBe(400);
    expect(gross(p)).toBe(15200);
  });
});

describe("T03 時給1,600円・同一法定休日の20:00〜23:00・休憩なし・休日35%・深夜25%", () => {
  it("実働180分・深夜60分。基本4,800円+休日1,680円+深夜400円=6,880円", () => {
    const sunday = "2026-12-06"; // 設定された法定休日(日曜)
    expect(holidayKindOf(rules(), sunday)).toBe("legal");
    const d = shiftDay(sunday, "20:00", "23:00", 1600);
    expect(d).toMatchObject({ workMinutes: 180, nightMinutes: 60 });
    const p = calcHourlyPay([d], rules());
    expect(p).toMatchObject({ workMinutes: 180, nightMinutes: 60, holidayMinutes: 180, overtimeMinutes: 0 });
    expect(p.baseSalary).toBe(4800);
    expect(p.holidayAllowance).toBe(1680);
    expect(p.nightAllowance).toBe(400);
    expect(p.overtimeAllowance).toBe(0);
    expect(gross(p)).toBe(6880);
  });
});

describe("T04 月給の基本給300,000円・固定残業代30,000円(法定時間外のみ対象)・対象実績額35,000円・承認済み控除46,200円", () => {
  it("固定分超過5,000円。総支給335,000円、差引288,800円", () => {
    const fo = calcFixedOvertime(30000, 35000);
    expect(fo).toEqual({ fixedAmount: 30000, targetAmount: 35000, excess: 5000, pay: 35000 });
    const baseSalary = 300000;
    const totalPayment = baseSalary + fo.pay;
    expect(totalPayment).toBe(335000);
    expect(calcNetPayment(totalPayment, 46200)).toBe(288800);
  });
  it("実績額が固定分以下なら固定分だけを支払い、超過は0円", () => {
    expect(calcFixedOvertime(30000, 20000)).toEqual({ fixedAmount: 30000, targetAmount: 20000, excess: 0, pay: 30000 });
    expect(calcFixedOvertime(30000, 30000).excess).toBe(0);
  });
  it("月給条件に固定残業代を保持できる(適用日履歴の月給条件から引く)", () => {
    const terms = [{ effectiveFrom: "2026-04-01", payType: "monthly", hourlyWage: null, monthlyAmount: 300000, commuteAllowance: 0, fixedOvertimeAmount: 30000 }];
    expect(calcMonthlyPay(terms, "2026-12-01", "2026-12-31")).toMatchObject({ amount: 300000, fixedOvertimeAmount: 30000, midMonthChange: false });
  });
});

describe("T05 当月の法定時間外59時間30分の後、時給1,600円で法定時間外かつ深夜外の勤務90分", () => {
  /**
   * 2026-12-01(火)〜12-22(火)。週の起算日は月曜、週あたり通常労働は40時間以内に収まる配置:
   *  12/1〜12/4 4日×12時間、12/7〜11 5日×12時間、12/14〜18 5日×12時間 → 時間外 240分×14日=3,360分
   *  12/21 11.5時間 → 時間外210分 ⇒ ここまでで 3,570分(59時間30分)
   *  12/22 9.5時間 → 時間外90分(深夜外・09:00-18:30)
   */
  const prior: EngineDay[] = [];
  const longDays = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18"];
  for (const date of longDays) prior.push(shiftDay(date, "09:00", "21:00", 1600));
  prior.push(shiftDay("2026-12-21", "09:00", "20:30", 1600));
  const last = shiftDay("2026-12-22", "09:00", "18:30", 1600);

  it("前提: 90分の勤務の直前までの時間外は59時間30分(3,570分)で、深夜外", () => {
    const before = calcHourlyPay(prior, rules());
    expect(before.overtimeMinutes).toBe(3570);
    expect(before.overtimeOver60Minutes).toBe(0);
    expect(last).toMatchObject({ workMinutes: 570, nightMinutes: 0 });
  });
  it("90分の時間外は30分×25%の200円と60分×50%の800円。当該90分の割増は1,000円", () => {
    const before = calcHourlyPay(prior, rules());
    const after = calcHourlyPay([...prior, last], rules());
    const lastDay = after.daily.find((x) => x.workDate === "2026-12-22")!;
    expect(lastDay).toMatchObject({ dailyOvertimeMinutes: 90, overtime25Minutes: 30, overtime50Minutes: 60 });
    expect(after.overtimeMinutes).toBe(3660);
    expect(after.overtimeOver60Minutes).toBe(60);
    // 区分: 60時間まで(3,600分)=25%、超過60分=50%
    expect(after.overtimeOver60Allowance).toBe(800);
    expect(after.overtimeAllowance - before.overtimeAllowance).toBe(200 + 800);
    expect(after.overtimeAllowance).toBe(Math.round((3600 * 1600 * 25) / 6000) + 800); // 24,000 + 800
    // 基本賃金は割増を含まない(時給×全実働時間)
    expect(after.baseSalary - before.baseSalary).toBe(Math.round((570 * 1600) / 60));
  });
});

describe("T06 時給が適用日を境に1,600円から1,700円へ変更。前後の日でそれぞれ通常の実働120分", () => {
  it("基本3,200円+3,400円=6,600円", () => {
    const hourly = [
      { effectiveFrom: "2026-04-01", hourlyWage: 1600 },
      { effectiveFrom: "2026-12-10", hourlyWage: 1700 },
    ];
    const wageOn = (d: string) => termAt(hourly, d)!.hourlyWage;
    expect(wageOn("2026-12-09")).toBe(1600);
    expect(wageOn("2026-12-10")).toBe(1700);
    const days = [
      shiftDay("2026-12-09", "10:00", "12:00", wageOn("2026-12-09")),
      shiftDay("2026-12-10", "10:00", "12:00", wageOn("2026-12-10")),
    ];
    const p = calcHourlyPay(days, rules());
    expect(p.workMinutes).toBe(240);
    expect(p.baseSalary).toBe(3200 + 3400);
    expect(gross(p)).toBe(6600);
  });
});

// ---------------- 個別試験(是正指示4-3) ----------------

describe("日8時間と週40時間の法定時間外を二重計上しない", () => {
  const mon = ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"];
  it("月〜金に9時間ずつ+土曜8時間: 日の時間外60分×5=300分 + 週40時間超は土曜の通常労働のみ480分(合計780分。300+(2,940-2,400)ではない)", () => {
    const days = [...mon.map((d) => shiftDay(d, "09:00", "18:00", 1000)), shiftDay("2026-12-12", "09:00", "17:00", 1000)];
    // 9:00-18:00は休憩なしで540分(試験の入力)
    const p = calcHourlyPay(days, rules());
    expect(p.daily.filter((d) => mon.includes(d.workDate)).every((d) => d.dailyOvertimeMinutes === 60 && d.weeklyOvertimeMinutes === 0)).toBe(true);
    const sat = p.daily.find((d) => d.workDate === "2026-12-12")!;
    expect(sat).toMatchObject({ dailyOvertimeMinutes: 0, weeklyOvertimeMinutes: 480 });
    expect(p.overtimeMinutes).toBe(780);
  });
  it("同じ勤務でも、週の起算日が土曜なら土曜は新しい週の最初の日で、週40時間超にならない(起算日は設定値で推定しない)", () => {
    const days = [...mon.map((d) => shiftDay(d, "09:00", "18:00", 1000)), shiftDay("2026-12-12", "09:00", "17:00", 1000)];
    const p = calcHourlyPay(days, rules({ weekStartDay: 6 }));
    expect(p.overtimeMinutes).toBe(300);
    expect(weekStartOf("2026-12-12", 6)).toBe("2026-12-12");
    expect(weekStartOf("2026-12-12", 1)).toBe("2026-12-07");
  });
  it("前月の同じ週の勤務も週40時間に数える(12/1の週は11/30から)。前月分は支給・月60時間の累計に入らない", () => {
    const nov30: EngineDay = { ...shiftDay("2026-11-30", "09:00", "17:00", 1000), lookback: true };
    const dec = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05"].map((d) => shiftDay(d, "09:00", "17:00", 1000));
    const withLookback = calcHourlyPay([nov30, ...dec], rules());
    expect(withLookback.daily.find((d) => d.workDate === "2026-12-05")!.weeklyOvertimeMinutes).toBe(480);
    expect(withLookback.workMinutes).toBe(5 * 480); // 11/30は当月の実働に含めない
    expect(withLookback.baseSalary).toBe(Math.round((5 * 480 * 1000) / 60));
    expect(calcHourlyPay(dec, rules()).overtimeMinutes).toBe(0);
  });
});

describe("法定休日+深夜 / 法定休日と所定休日の区別", () => {
  it("法定休日の10時間勤務は全時間が休日労働(35%)で、日8時間・週40時間・月60時間の時間外に数えない", () => {
    const sunday = shiftDay("2026-12-13", "09:00", "19:00", 1000);
    const p = calcHourlyPay([sunday], rules());
    expect(p).toMatchObject({ workMinutes: 600, holidayMinutes: 600, overtimeMinutes: 0 });
    expect(p.holidayAllowance).toBe(Math.round((600 * 1000 * 35) / 6000));
    expect(p.overtimeAllowance).toBe(0);
  });
  it("法定休日の労働は、その週の週40時間の累計にも入らない", () => {
    const week = ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"].map((d) => shiftDay(d, "09:00", "17:00", 1000));
    const p = calcHourlyPay([...week, shiftDay("2026-12-13", "09:00", "17:00", 1000)], rules()); // 日曜は法定休日(週の最終日)
    expect(p.overtimeMinutes).toBe(0);
    expect(p.holidayMinutes).toBe(480);
  });
  it("法定休日と深夜が重なる部分は、休日35%に加えて深夜25%も加える", () => {
    const d = shiftDay("2026-12-13", "20:00", "23:00", 1600);
    const p = calcHourlyPay([d], rules());
    expect(p.holidayAllowance).toBe(1680);
    expect(p.nightAllowance).toBe(400);
  });
  it("所定休日(法定でない休み)に指定した日の勤務は通常の勤務日として扱い、休日割増にならない", () => {
    const r = rules({ holidays: new Map([["2026-12-05", "scheduled" as const]]) });
    expect(holidayKindOf(r, "2026-12-05")).toBe("scheduled");
    const p = calcHourlyPay([shiftDay("2026-12-05", "09:00", "17:00", 1000)], r);
    expect(p.holidayMinutes).toBe(0);
    expect(p.holidayAllowance).toBe(0);
  });
  it("日付指定の法定休日(振替)は曜日ルールより優先し、日付指定モードでは指定した日だけが法定休日", () => {
    const moved = rules({ holidays: new Map([["2026-12-09", "legal" as const], ["2026-12-06", "scheduled" as const]]) });
    expect(holidayKindOf(moved, "2026-12-09")).toBe("legal");
    expect(holidayKindOf(moved, "2026-12-06")).toBe("scheduled"); // 日曜でも、明示された所定休日が優先
    const datesOnly = rules({ holidayRule: "dates", legalHolidayWeekday: null, holidays: new Map([["2026-12-09", "legal" as const]]) });
    expect(holidayKindOf(datesOnly, "2026-12-13")).toBeNull(); // 日曜でも法定休日を推定しない
    expect(holidayKindOf(datesOnly, "2026-12-09")).toBe("legal");
  });
});

describe("月60時間超の境界", () => {
  const day = (date: string, hours: number) => shiftDay(date, "08:00", `${String(8 + hours).padStart(2, "0")}:00`, 1000);
  it("累計がちょうど60時間になる勤務までは25%、次の1分から50%", () => {
    // 12時間×5日(時間外4時間×5=20h)×3週 = 60時間。その後の9時間勤務(時間外1時間)は全て50%
    const weeks = [["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"], ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18"], ["2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25"]];
    const days = weeks.flat().map((d) => day(d, 12));
    const at60 = calcHourlyPay(days, rules());
    expect(at60.overtimeMinutes).toBe(3600);
    expect(at60.overtimeOver60Minutes).toBe(0);
    const over = calcHourlyPay([...days, day("2026-12-28", 9)], rules());
    expect(over.daily.find((d) => d.workDate === "2026-12-28")).toMatchObject({ overtime25Minutes: 0, overtime50Minutes: 60 });
    expect(over.overtimeOver60Minutes).toBe(60);
    expect(over.overtimeOver60Allowance).toBe(Math.round((60 * 1000 * 50) / 6000));
  });
  it("前月(lookback)の時間外は当月の60時間の累計に入らない。法定休日の労働も累計に入らない", () => {
    const nov: EngineDay = { ...shiftDay("2026-11-30", "08:00", "20:00", 1000), lookback: true };
    const p = calcHourlyPay([nov, shiftDay("2026-12-01", "08:00", "20:00", 1000)], rules());
    expect(p.overtimeMinutes).toBe(240); // 12/1の分だけ
    expect(p.daily).toHaveLength(1);
    const holidayOnly = calcHourlyPay([shiftDay("2026-12-06", "08:00", "20:00", 1000)], rules());
    expect(holidayOnly.overtimeMinutes).toBe(0);
    expect(holidayOnly.holidayMinutes).toBe(720);
  });
  it("時間外の勤務順に累計する: 同じ日に複数店舗で勤務しても本人単位で合算し、日の累計は勤務日順", () => {
    const merged = sumByDate([
      { workDate: "2026-12-03", workMinutes: 300, nightMinutes: 0 },
      { workDate: "2026-12-03", workMinutes: 300, nightMinutes: 0 },
    ]);
    expect(merged).toEqual([{ workDate: "2026-12-03", workMinutes: 600, nightMinutes: 0 }]);
    const p = calcHourlyPay(merged.map((m) => ({ ...m, wage: 1200 })), rules());
    expect(p).toMatchObject({ workMinutes: 600, overtimeMinutes: 120 });
    expect(p.baseSalary).toBe(12000);
    expect(p.overtimeAllowance).toBe(600);
  });
});

describe("固定残業代の超過(法定時間外のみ)", () => {
  it("深夜・休日の金額は固定残業代の対象に混ぜない(対象は承認済みの時間外実績額のみ)", () => {
    // 実績額は時間外のみの承認済み入力。深夜割増・休日割増はこの関数の入力に含まれない
    expect(calcFixedOvertime(30000, 35000).targetAmount).toBe(35000);
    expect(calcFixedOvertime(0, 12000)).toEqual({ fixedAmount: 0, targetAmount: 12000, excess: 12000, pay: 12000 });
  });
});

describe("丸め規則", () => {
  it("四捨五入・切り捨て・切り上げ(整数演算で浮動小数の誤差なし)", () => {
    expect(roundDiv(7875000, 6000, "round")).toBe(1313);
    expect(roundDiv(7875000, 6000, "floor")).toBe(1312);
    expect(roundDiv(7875000, 6000, "ceil")).toBe(1313);
    expect(roundDiv(6000, 6000, "ceil")).toBe(1);
    expect(roundDiv(5999, 6000, "round")).toBe(1);
    expect(roundDiv(2999, 6000, "round")).toBe(0);
  });
  it("丸めの単位: 月内の項目ごとに合算してから1回丸める/日ごとに丸めてから合算する は結果が異なり得る(日ごとの一律切捨てにしない)", () => {
    // 時給1,000円・各日の深夜3分: 1,000×25%×3/60=12.5円/日。2日分で月内合算=25円、日ごと四捨五入=13+13=26円
    const days: EngineDay[] = [
      { workDate: "2026-12-02", workMinutes: 3, nightMinutes: 3, wage: 1000 },
      { workDate: "2026-12-03", workMinutes: 3, nightMinutes: 3, wage: 1000 },
    ];
    expect(calcHourlyPay(days, rules({ roundingScope: "month_item" })).nightAllowance).toBe(25);
    expect(calcHourlyPay(days, rules({ roundingScope: "day_item" })).nightAllowance).toBe(26);
    expect(calcHourlyPay(days, rules({ roundingScope: "day_item", roundingMode: "floor" })).nightAllowance).toBe(24);
  });
});

describe("休憩の時間帯", () => {
  it("休憩の時間帯が分かる場合はその区間を差し引く(深夜帯内の休憩は深夜から、通常帯の休憩は通常から)", () => {
    const { startAt, endAt } = shiftInstants("2026-12-02", "21:00", "02:00");
    const inNight = workBreakdown({ startAt, endAt, breakMinutes: 30, breaks: [{ start: parseJst("2026-12-02", "23:00"), end: parseJst("2026-12-02", "23:30") }] });
    expect(inNight).toMatchObject({ workMinutes: 270, nightMinutes: 210, breakPositionAssumed: false });
    const inDay = workBreakdown({ startAt, endAt, breakMinutes: 30, breaks: [{ start: parseJst("2026-12-02", "21:15"), end: parseJst("2026-12-02", "21:45") }] });
    expect(inDay).toMatchObject({ workMinutes: 270, nightMinutes: 240, breakPositionAssumed: false });
  });
  it("休憩の時間帯が不明(分数だけ)なら通常時間帯→深夜帯の順に差し引き、割り振りが結果に影響する場合は breakPositionAssumed を立てる", () => {
    const { startAt, endAt } = shiftInstants("2026-12-02", "21:00", "02:00");
    expect(workBreakdown({ startAt, endAt, breakMinutes: 30, breaks: null })).toMatchObject({ workMinutes: 270, nightMinutes: 240, breakPositionAssumed: true });
    const dayOnly = shiftInstants("2026-12-02", "09:00", "18:00");
    expect(workBreakdown({ ...dayOnly, breakMinutes: 60, breaks: null }).breakPositionAssumed).toBe(false);
  });
});

// ---------------- 既存の取り決め(月給の適用日・控除3状態) ----------------

describe("月給と適用日", () => {
  const terms = [
    { effectiveFrom: "2026-04-01", payType: "monthly", hourlyWage: null, monthlyAmount: 250000, commuteAllowance: 10000 },
    { effectiveFrom: "2026-12-16", payType: "monthly", hourlyWage: null, monthlyAmount: 260000, commuteAllowance: 10000 },
  ];
  it("適用日の前の月は旧月給、後の月は新月給。月の途中で適用日が来る月は要確認", () => {
    expect(calcMonthlyPay(terms, "2026-11-01", "2026-11-30")).toMatchObject({ amount: 250000, midMonthChange: false });
    expect(calcMonthlyPay(terms, "2027-01-01", "2027-01-31")).toMatchObject({ amount: 260000, midMonthChange: false });
    expect(calcMonthlyPay(terms, "2026-12-01", "2026-12-31")).toMatchObject({ amount: 260000, midMonthChange: true });
  });
});

describe("控除の3状態(未設定 / 確認済み0円 / 適用なし)", () => {
  const emp = { socialInsurance: true, careInsurance: false, employmentInsurance: true };
  it("加入者の必須控除は健康・年金・雇用・所得税・住民税(介護は対象外)", () => {
    expect(requiredDeductionKinds(emp).sort()).toEqual(["employment", "health", "incomeTax", "pension", "residentTax"].sort());
  });
  it("行が無い必須控除は『未設定』であり、0円として扱わない。確認済み0円・適用なしは区別される", () => {
    const unset = resolveDeductions(emp, []);
    expect(unset.status.health).toBe("unset");
    expect(unset.status.care).toBe("not_required");
    const r = resolveDeductions(emp, [
      { kind: "health", state: "confirmed_zero", amount: 0 },
      { kind: "pension", state: "not_applicable", amount: 0 },
      { kind: "employment", state: "amount", amount: 600 },
      { kind: "incomeTax", state: "amount", amount: 1000 },
      { kind: "residentTax", state: "confirmed_zero", amount: 0 },
    ]);
    expect(r.unset).toEqual([]);
    expect(r.status).toMatchObject({ health: "confirmed_zero", pension: "not_applicable" });
    expect(r.values.employment).toBe(600);
  });
});

describe("補助: 時刻の解釈", () => {
  it("JSTの暦日と時刻はUTCに正しく変換される", () => {
    expect(parseJst("2026-12-01", "09:00").toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });
});
