/**
 * T01〜T06 給与計算ケース(純粋関数)。
 * ※ 要件定義書の原本は本候補の入力に含まれていないため、指示書の分類に沿って暫定定義した。
 *    給与担当・00-Tの確認待ち(README_TALMO の「確認待ち」参照)。
 */
import { describe, it, expect } from "vitest";
import { parseJst } from "@/lib/talmo/time";
import { workBreakdown, summarizeDays, addDays, shiftInstants } from "@/lib/talmo/time";
import { calcHourlyPay, calcMonthlyPay, resolveDeductions, requiredDeductionKinds, termAt } from "@/lib/talmo/payCalc";

const WAGE = 1200;

function day(date: string, start: string, end: string, breakMin: number) {
  const { startAt, endAt } = shiftInstants(date, start, end);
  const w = workBreakdown({ startAt, endAt, breakMinutes: breakMin });
  return { workDate: date, workMinutes: w.workMinutes, nightMinutes: w.nightMinutes };
}

describe("T01 通常日勤(時給・8時間・休憩60分)", () => {
  it("労働480分・時間外0・深夜0、基本給9,600円", () => {
    const [d] = summarizeDays([day("2026-12-01", "09:00", "18:00", 60)]);
    expect(d).toMatchObject({ workMinutes: 480, overtimeMinutes: 0, nightMinutes: 0 });
    const p = calcHourlyPay([{ ...d, wage: WAGE }]);
    expect(p).toMatchObject({ workDays: 1, baseSalary: 9600, overtimeAllowance: 0, nightAllowance: 0 });
  });
});

describe("T02 時間外(1日8時間超は1.25倍)", () => {
  it("9:00-20:00 休憩60分 → 労働600分・時間外120分、時間外手当3,000円", () => {
    const [d] = summarizeDays([day("2026-12-02", "09:00", "20:00", 60)]);
    expect(d).toMatchObject({ workMinutes: 600, overtimeMinutes: 120 });
    const p = calcHourlyPay([{ ...d, wage: WAGE }]);
    expect(p.baseSalary).toBe(9600);
    expect(p.overtimeAllowance).toBe(3000);
  });
  it("店舗応援で同じ日に2店舗で働いた分は本人単位で合算して時間外を判定する", () => {
    const days = summarizeDays([
      day("2026-12-03", "09:00", "14:00", 0),
      { ...day("2026-12-03", "15:00", "20:00", 0) },
    ]);
    expect(days).toHaveLength(1);
    expect(days[0]).toMatchObject({ workMinutes: 600, overtimeMinutes: 120 });
  });
});

describe("T03 深夜(22:00-5:00は+25%)", () => {
  it("17:00-23:00 → 深夜60分、深夜割増300円", () => {
    const [d] = summarizeDays([day("2026-12-04", "17:00", "23:00", 0)]);
    expect(d).toMatchObject({ workMinutes: 360, nightMinutes: 60 });
    expect(calcHourlyPay([{ ...d, wage: WAGE }]).nightAllowance).toBe(300);
  });
});

describe("T04 日またぎ勤務(20:00-翌5:00)", () => {
  it("開始日の1勤務として保持し、労働480分・深夜420分、休憩は通常時間帯から差し引く", () => {
    const { startAt, endAt } = shiftInstants("2026-12-05", "20:00", "05:00");
    expect(endAt.getTime() - startAt.getTime()).toBe(9 * 3600 * 1000);
    const w = workBreakdown({ startAt, endAt, breakMinutes: 60 });
    expect(w).toMatchObject({ grossMinutes: 540, workMinutes: 480, nightMinutes: 420 });
    const days = summarizeDays([{ workDate: "2026-12-05", workMinutes: w.workMinutes, nightMinutes: w.nightMinutes }]);
    expect(days).toHaveLength(1); // 翌日に分断されない
    expect(days[0].workDate).toBe("2026-12-05");
    expect(calcHourlyPay([{ ...days[0], wage: WAGE }]).nightAllowance).toBe(2100);
  });
  it("月末をまたぐ勤務も開始日(月内)の1勤務になる", () => {
    const { startAt, endAt } = shiftInstants("2026-12-31", "22:00", "03:00");
    expect(workBreakdown({ startAt, endAt, breakMinutes: 0 })).toMatchObject({ workMinutes: 300, nightMinutes: 300 });
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });
});

describe("T05 月給と適用日", () => {
  const terms = [
    { effectiveFrom: "2026-04-01", payType: "monthly", hourlyWage: null, monthlyAmount: 250000, commuteAllowance: 10000 },
    { effectiveFrom: "2026-12-16", payType: "monthly", hourlyWage: null, monthlyAmount: 260000, commuteAllowance: 10000 },
  ];
  it("適用日の前の月は旧月給、後の月は新月給", () => {
    expect(calcMonthlyPay(terms, "2026-11-01", "2026-11-30")).toMatchObject({ amount: 250000, midMonthChange: false });
    expect(calcMonthlyPay(terms, "2027-01-01", "2027-01-31")).toMatchObject({ amount: 260000, midMonthChange: false });
  });
  it("月の途中で適用日が来る月は自動計算せず要確認(midMonthChange)にする", () => {
    expect(calcMonthlyPay(terms, "2026-12-01", "2026-12-31")).toMatchObject({ amount: 260000, midMonthChange: true });
  });
  it("時給の適用日履歴は勤務日ごとに引く", () => {
    const hourly = [
      { effectiveFrom: "2026-04-01", hourlyWage: 1100 },
      { effectiveFrom: "2026-12-10", hourlyWage: 1200 },
    ];
    expect(termAt(hourly, "2026-12-09")?.hourlyWage).toBe(1100);
    expect(termAt(hourly, "2026-12-10")?.hourlyWage).toBe(1200);
    expect(termAt(hourly, "2026-03-31")).toBeNull();
    const p = calcHourlyPay([
      { workDate: "2026-12-09", workMinutes: 480, nightMinutes: 0, overtimeMinutes: 0, wage: 1100 },
      { workDate: "2026-12-10", workMinutes: 480, nightMinutes: 0, overtimeMinutes: 0, wage: 1200 },
    ]);
    expect(p.baseSalary).toBe(8800 + 9600);
  });
});

describe("T06 控除の3状態(未設定 / 確認済み0円 / 適用なし)", () => {
  const emp = { socialInsurance: true, careInsurance: false, employmentInsurance: true };
  it("加入者の必須控除は健康・年金・雇用・所得税・住民税(介護は対象外)", () => {
    expect(requiredDeductionKinds(emp).sort()).toEqual(["employment", "health", "incomeTax", "pension", "residentTax"].sort());
  });
  it("行が無い必須控除は『未設定』であり、0円として扱わない", () => {
    const r = resolveDeductions(emp, []);
    expect(r.unset.sort()).toEqual(["employment", "health", "incomeTax", "pension", "residentTax"].sort());
    expect(r.status.health).toBe("unset");
    expect(r.status.care).toBe("not_required");
  });
  it("確認済み0円・適用なしは0円でも未設定と区別される", () => {
    const r = resolveDeductions(emp, [
      { kind: "health", state: "confirmed_zero", amount: 0 },
      { kind: "pension", state: "not_applicable", amount: 0 },
      { kind: "employment", state: "amount", amount: 600 },
      { kind: "incomeTax", state: "amount", amount: 1000 },
      { kind: "residentTax", state: "confirmed_zero", amount: 0 },
    ]);
    expect(r.unset).toEqual([]);
    expect(r.status.health).toBe("confirmed_zero");
    expect(r.status.pension).toBe("not_applicable");
    expect(r.values.employment).toBe(600);
    expect(r.values.health).toBe(0);
  });
});

describe("補助: 時刻の解釈", () => {
  it("JSTの暦日と時刻はUTCに正しく変換される", () => {
    expect(parseJst("2026-12-01", "09:00").toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });
});
