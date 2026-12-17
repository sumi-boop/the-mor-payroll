/**
 * 原本T01〜T06を、DBを使った給与期間の「打刻→勤怠締め→計算→確定→明細PDF/ZIP・振込一覧/CSV・本人明細」で確認する。
 * 入力・期待値は原本4.3節の記載どおり(純粋関数側は calc-t01-t06.test.ts)。
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { db, freshWorld, workShift, MONTH, PAY_DATE, type World, admin, disconnectAll } from "./fixture";
import { HttpError } from "@/lib/talmo/authz";
import { dispatch } from "@/lib/talmo/api";
import * as pay from "@/lib/talmo/services/payroll";
import * as att from "@/lib/talmo/services/attendance";
import * as out from "@/lib/talmo/services/outputs";
import { formatYen } from "@/lib/format";

let w: World;
beforeEach(async () => {
  w = await freshWorld();
});
afterAll(async () => {
  await disconnectAll();
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "talmo-t-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const rejects = async (p: Promise<unknown>, status: number) => {
  const err = await p.then(() => null, (e) => e);
  expect(err, "拒否されるはず").toBeInstanceOf(HttpError);
  expect((err as HttpError).status).toBe(status);
};

/**
 * 全員の給与条件と控除を承認済みにする。試験四郎(emp4・時給者)の時給と、試験三郎(emp3・月給者)の条件を指定できる。
 * 控除はすべて確認済み0円/適用なし(総支給=差引支給)。試験三郎だけ deduct で指定する。
 */
async function setup(opts: { wage4?: number; monthly3?: { monthlyAmount: number; fixedOvertimeAmount?: number; commuteAllowance?: number }; deduct3?: { incomeTax: number; residentTax: number } } = {}) {
  const term = (employeeId: string, t: object) => pay.setPayTerm(db, w.payA, { employeeId, effectiveFrom: "2026-04-01", ...(t as object) } as Parameters<typeof pay.setPayTerm>[2]);
  await term(w.d.emp1.id, { payType: "hourly", hourlyWage: 1200 });
  await term(w.d.emp2.id, { payType: "hourly", hourlyWage: 1100 });
  await term(w.d.emp3.id, { payType: "monthly", monthlyAmount: opts.monthly3?.monthlyAmount ?? 250000, commuteAllowance: opts.monthly3?.commuteAllowance ?? 0, fixedOvertimeAmount: opts.monthly3?.fixedOvertimeAmount ?? 0 });
  await term(w.d.emp4.id, { payType: "hourly", hourlyWage: opts.wage4 ?? 1000 });
  const emps = await admin.employee.findMany({ where: { companyId: w.d.companyA.id } });
  for (const e of emps) {
    const kinds = ["incomeTax", "residentTax", ...(e.socialInsurance ? ["health", "pension"] : []), ...(e.employmentInsurance ? ["employment"] : [])];
    for (const kind of kinds) {
      if (e.id === w.d.emp3.id && opts.deduct3 && (kind === "incomeTax" || kind === "residentTax")) {
        await pay.setDeduction(db, w.payA, { employeeId: e.id, targetMonth: MONTH, kind, state: "amount", amount: opts.deduct3[kind] });
      } else {
        await pay.setDeduction(db, w.payA, { employeeId: e.id, targetMonth: MONTH, kind, state: "confirmed_zero" });
      }
    }
  }
}

const closeMonth = async (periodStart = "2026-12-01", periodEnd = "2026-12-31") =>
  att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart, periodEnd });

const pdfText = (buf: Buffer, name: string) => {
  const f = path.join(tmp, `${name}.pdf`);
  fs.writeFileSync(f, buf);
  return execFileSync("pdftotext", ["-layout", f, "-"], { encoding: "utf8" });
};

/** 確定→画面(getRun)・確定版・明細PDF/ZIP・振込一覧/CSV・本人明細が同じ金額であることを確認し、対象の確定行を返す */
async function finalizeAndVerify(employeeId: string, actor: World["emp4"], expectPdfAmounts: number[]) {
  const draft = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
  expect(draft.blockingCount).toBe(0);
  const fin = await pay.finalizeRun(db, w.payA, { runId: draft.id });
  expect(fin.summary).toEqual(draft.summary); // 画面(下書き)=確定版
  const line = await admin.payrollRunLine.findFirstOrThrow({ where: { runId: draft.id, employeeId } });
  // 支給内訳の合計 = 総支給、総支給−控除 = 差引
  expect(line.totalPayment).toBe(line.baseSalary + line.overtimeAllowance + line.holidayAllowance + line.nightAllowance + line.fixedOvertimePay + line.commuteAllowance);
  expect(line.netPayment).toBe(line.totalPayment - line.totalDeduction);

  // 明細PDF(個別・ZIP)
  const single = await out.payslipPdfByLine(db, w.payA, line.id);
  const text = pdfText(single.body, `single-${line.id}`);
  for (const n of [line.totalPayment, line.netPayment, ...expectPdfAmounts]) expect(text, `PDFに${formatYen(n)}`).toContain(formatYen(n));
  const zip = await out.payslipZip(db, w.payA, draft.id);
  expect(zip.count).toBe(fin.summary.count);
  expect(zip.totalAmount).toBe(fin.summary.netPayment);
  const z = await JSZip.loadAsync(zip.body);
  const entry = Object.keys(z.files).find((n) => n.includes(line.employeeName))!;
  expect(pdfText(await z.files[entry].async("nodebuffer"), `zip-${line.id}`)).toContain(formatYen(line.netPayment));

  // 振込一覧・CSV
  const tl = await out.transferList(db, w.payA, draft.id);
  const row = tl.rows.find((r) => r.employeeName === line.employeeName);
  if (line.netPayment > 0) expect(row?.amount).toBe(line.netPayment);
  expect(tl.totalAmount).toBe(fin.summary.transferAmount);
  const csv = await out.transferCsv(db, w.payA, draft.id);
  const csvRows = csv.body.toString("utf8").replace(/^﻿/, "").trim().split("\r\n").slice(1);
  const mine = csvRows.find((r) => r.includes(line.employeeName));
  if (line.netPayment > 0) expect(Number(mine!.split('","')[10])).toBe(line.netPayment);
  expect(csv.totalAmount).toBe(tl.totalAmount);

  // 本人の確定済み明細
  const mineList = await pay.listMyPayslips(db, actor);
  expect(mineList).toEqual([expect.objectContaining({ id: line.id, totalPayment: line.totalPayment, netPayment: line.netPayment })]);
  const my = await out.myPayslipPdf(db, actor, line.id);
  expect(pdfText(my.body, `my-${line.id}`)).toContain(formatYen(line.netPayment));
  return { line, draft };
}

describe("T01 (DB) 時給1,500円・21:00〜翌02:00・23:00〜23:30休憩・深夜25%・四捨五入", () => {
  it("実働270分・深夜210分。基本6,750円+深夜1,313円=8,063円が 計算・確定・PDF・振込一覧 に一致して出る", async () => {
    await setup({ wage4: 1500 });
    await workShift(w.emp4, w.d.store1.id, "2026-12-02", "21:00", "02:00", { breakStart: "23:00", breakEnd: "23:30", outDate: "2026-12-03" });
    await closeMonth();
    const rec = await admin.attendanceRecord.findFirstOrThrow({});
    expect(JSON.parse(rec.breaksJson!)).toHaveLength(1); // 休憩の時間帯を保持
    const { line } = await finalizeAndVerify(w.d.emp4.id, w.emp4, [6750, 1313]);
    expect(line).toMatchObject({ workMinutes: 270, nightMinutes: 210, overtimeMinutes: 0, holidayMinutes: 0 });
    expect(line).toMatchObject({ baseSalary: 6750, nightAllowance: 1313, overtimeAllowance: 0, holidayAllowance: 0, totalPayment: 8063, netPayment: 8063 });
  });
  it("丸め規則は設定値(切り捨て)に従い、確定版に使った規則が記録される。日ごとの一律切捨てではない", async () => {
    await setup({ wage4: 1500 });
    await pay.setPayRule(db, w.payA, { weekStartDay: 1, holidayRule: "weekday", legalHolidayWeekday: 0, roundingMode: "floor", roundingScope: "month_item" });
    await workShift(w.emp4, w.d.store1.id, "2026-12-02", "21:00", "02:00", { breakStart: "23:00", breakEnd: "23:30", outDate: "2026-12-03" });
    await closeMonth();
    const run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    expect(run.lines.find((l) => l.employeeId === w.d.emp4.id)).toMatchObject({ nightAllowance: 1312, totalPayment: 8062 });
    expect(run.rules).toMatchObject({ weekStartDay: 1, holidayRule: "weekday", legalHolidayWeekday: 0, roundingMode: "floor", roundingScope: "month_item" });
  });
});

describe("T02 (DB) 時給1,600円・13:00〜23:00・16:00〜17:00休憩・日8時間・時間外25%・深夜25%", () => {
  it("実働540分・時間外60分・深夜60分。基本14,400円+時間外400円+深夜400円=15,200円", async () => {
    await setup({ wage4: 1600 });
    await workShift(w.emp4, w.d.store1.id, "2026-12-02", "13:00", "23:00", { breakStart: "16:00", breakEnd: "17:00" });
    await closeMonth();
    const { line } = await finalizeAndVerify(w.d.emp4.id, w.emp4, [14400, 400]);
    expect(line).toMatchObject({ workMinutes: 540, overtimeMinutes: 60, nightMinutes: 60 });
    expect(line).toMatchObject({ baseSalary: 14400, overtimeAllowance: 400, nightAllowance: 400, holidayAllowance: 0, totalPayment: 15200 });
  });
});

describe("T03 (DB) 時給1,600円・同一法定休日の20:00〜23:00・休憩なし・休日35%・深夜25%", () => {
  it("実働180分・深夜60分。基本4,800円+休日1,680円+深夜400円=6,880円(法定休日=設定の日曜 2026-12-06)", async () => {
    await setup({ wage4: 1600 });
    await workShift(w.emp4, w.d.store1.id, "2026-12-06", "20:00", "23:00");
    await closeMonth();
    const { line, draft } = await finalizeAndVerify(w.d.emp4.id, w.emp4, [4800, 1680, 400]);
    expect(line).toMatchObject({ workMinutes: 180, nightMinutes: 60, holidayMinutes: 180, overtimeMinutes: 0 });
    expect(line).toMatchObject({ baseSalary: 4800, holidayAllowance: 1680, nightAllowance: 400, overtimeAllowance: 0, totalPayment: 6880 });
    const text = pdfText((await out.payslipPdfByLine(db, w.payA, line.id)).body, "t03-label");
    expect(text).toContain("法定休日割増");
    expect(draft.rules).toMatchObject({ holidayRule: "weekday", legalHolidayWeekday: 0 });
  });
  it("法定休日と所定休日は区別される: 日付指定で所定休日にした日曜は通常日扱い、設定が無ければ要確認で止まる", async () => {
    await setup({ wage4: 1600 });
    await workShift(w.emp4, w.d.store1.id, "2026-12-06", "20:00", "23:00");
    await closeMonth();
    await pay.setHoliday(db, w.payA, { date: "2026-12-06", kind: "scheduled" });
    let run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    expect(run.lines.find((l) => l.employeeId === w.d.emp4.id)).toMatchObject({ holidayAllowance: 0, holidayMinutes: 0, baseSalary: 4800, nightAllowance: 400, totalPayment: 5200 });
    await pay.setHoliday(db, w.payA, { date: "2026-12-06", kind: "none" }); // 指定の取り消し → 曜日ルール(日曜=法定)へ戻る
    run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    expect(run.lines.find((l) => l.employeeId === w.d.emp4.id)).toMatchObject({ holidayAllowance: 1680, totalPayment: 6880 });
    // 日付指定モード: 日曜でも、指定していない日は法定休日と推定しない
    await pay.setPayRule(db, w.payA, { weekStartDay: 1, holidayRule: "dates", roundingMode: "round", roundingScope: "month_item" });
    run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    expect(run.lines.find((l) => l.employeeId === w.d.emp4.id)).toMatchObject({ holidayAllowance: 0, totalPayment: 5200 });
    await pay.setHoliday(db, w.payA, { date: "2026-12-06", kind: "legal" });
    run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    expect(run.lines.find((l) => l.employeeId === w.d.emp4.id)).toMatchObject({ holidayAllowance: 1680, totalPayment: 6880 });
  });
});

describe("T04 (DB) 月給の基本給300,000円・固定残業代30,000円・対象実績額35,000円・承認済み控除46,200円", () => {
  it("固定分超過5,000円。総支給335,000円、差引288,800円が 計算・確定・PDF・振込一覧 に一致して出る", async () => {
    await setup({ monthly3: { monthlyAmount: 300000, fixedOvertimeAmount: 30000 }, deduct3: { incomeTax: 30000, residentTax: 16200 } });
    // 月次の承認済み時間外対象額が未承認の間は、0円やデフォルトで確定せず要確認で止める
    let run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    const before = run.lines.find((l) => l.employeeId === w.d.emp3.id)!;
    expect(before.flags.map((f) => f.code)).toContain("overtime_target_unset");
    await rejects(pay.finalizeRun(db, w.payA, { runId: run.id }), 409);

    await pay.setOvertimeInput(db, w.payA, { employeeId: w.d.emp3.id, targetMonth: MONTH, amount: 35000 });
    const { line } = await finalizeAndVerify(w.d.emp3.id, w.emp3, [300000, 335000, 288800, 30000, 5000]);
    expect(line).toMatchObject({
      payType: "monthly", baseSalary: 300000, fixedOvertimeAmount: 30000, overtimeTargetAmount: 35000, fixedOvertimeExcess: 5000, fixedOvertimePay: 35000,
      commuteAllowance: 0, totalPayment: 335000, totalDeduction: 46200, netPayment: 288800,
    });
    const text = pdfText((await out.payslipPdfByLine(db, w.payA, line.id)).body, "t04-label");
    expect(text).toContain("固定残業代(固定分)");
    expect(text).toContain("固定残業代 超過分");
    run = await pay.getRun(db, w.payA, line.runId);
    expect(run.lines.find((l) => l.employeeId === w.d.emp3.id)).toMatchObject({ fixedOvertimeExcess: 5000, totalPayment: 335000 });
  });
  it("実績額が固定分以下なら固定分だけ。承認済みの0円は未入力と区別され確定できる。月給者以外には入力できない", async () => {
    await setup({ monthly3: { monthlyAmount: 300000, fixedOvertimeAmount: 30000 } });
    await pay.setOvertimeInput(db, w.payA, { employeeId: w.d.emp3.id, targetMonth: MONTH, amount: 0 });
    const run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    const l = run.lines.find((x) => x.employeeId === w.d.emp3.id)!;
    expect(l).toMatchObject({ fixedOvertimePay: 30000, fixedOvertimeExcess: 0, overtimeTargetAmount: 0, totalPayment: 330000 });
    expect(l.flags.map((f) => f.code)).not.toContain("overtime_target_unset");
    expect(run.blockingCount).toBe(0);
    await rejects(pay.setOvertimeInput(db, w.payA, { employeeId: w.d.emp4.id, targetMonth: MONTH, amount: 1000 }), 400); // 時給者
    await rejects(pay.setOvertimeInput(db, w.payA, { employeeId: w.d.emp3.id, targetMonth: MONTH, amount: -1 }), 400);
    await rejects(pay.setOvertimeInput(db, w.payB, { employeeId: w.d.emp3.id, targetMonth: MONTH, amount: 100 }), 404); // 他法人
    await rejects(pay.setPayTerm(db, w.payA, { employeeId: w.d.emp4.id, effectiveFrom: "2026-12-01", payType: "hourly", hourlyWage: 1000, fixedOvertimeAmount: 1 }), 400);
  });
});

describe("T05 (DB) 当月の法定時間外59時間30分の後、時給1,600円で法定時間外かつ深夜外の勤務90分", () => {
  it("90分は30分×25%の200円+60分×50%の800円=1,000円。当月の累計を勤務順に追跡し、60時間到達前後で分割する", async () => {
    await setup({ wage4: 1600 });
    const longDays = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18"];
    for (const d of longDays) await workShift(w.emp4, w.d.store1.id, d, "09:00", "21:00");
    await workShift(w.emp4, w.d.store1.id, "2026-12-21", "09:00", "20:30");
    await closeMonth("2026-12-01", "2026-12-21");
    const before = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    const b = before.lines.find((l) => l.employeeId === w.d.emp4.id)!;
    expect(b).toMatchObject({ overtimeMinutes: 3570, overtimeOver60Minutes: 0, overtimeAllowance: 23800, overtimeOver60Allowance: 0 }); // 59時間30分

    await workShift(w.emp4, w.d.store1.id, "2026-12-22", "09:00", "18:30"); // 深夜外・時間外90分
    await closeMonth("2026-12-22", "2026-12-31");
    const { line } = await finalizeAndVerify(w.d.emp4.id, w.emp4, []);
    expect(line).toMatchObject({ overtimeMinutes: 3660, overtimeOver60Minutes: 60, nightMinutes: 0 });
    expect(line.overtimeOver60Allowance).toBe(800); // 60分×1,600/60×50%
    expect(line.overtimeAllowance - b.overtimeAllowance).toBe(1000); // 当該90分の割増 = 30分×25%(200) + 60分×50%(800)
    expect(line.baseSalary).toBe(Math.round(((14 * 720 + 690 + 570) * 1600) / 60)); // 基本賃金は割増を含まない
  });
});

describe("T06 (DB) 時給が適用日を境に1,600円から1,700円へ変更。前後の日でそれぞれ通常の実働120分", () => {
  it("基本3,200円+3,400円=6,600円", async () => {
    await setup({ wage4: 1600 });
    await pay.setPayTerm(db, w.payA, { employeeId: w.d.emp4.id, effectiveFrom: "2026-12-10", payType: "hourly", hourlyWage: 1700 });
    await workShift(w.emp4, w.d.store1.id, "2026-12-09", "10:00", "12:00");
    await workShift(w.emp4, w.d.store1.id, "2026-12-10", "10:00", "12:00");
    await closeMonth();
    const { line } = await finalizeAndVerify(w.d.emp4.id, w.emp4, [6600]);
    expect(line).toMatchObject({ workMinutes: 240, baseSalary: 6600, overtimeAllowance: 0, nightAllowance: 0, holidayAllowance: 0, totalPayment: 6600 });
  });
});

describe("設定不足は0円で確定せず要確認で止める", () => {
  async function oneDay() {
    await setup({ wage4: 1600 });
    await workShift(w.emp4, w.d.store1.id, "2026-12-06", "20:00", "23:00");
    await closeMonth();
  }
  const l4 = (run: Awaited<ReturnType<typeof pay.computeDraft>>) => run.lines.find((l) => l.employeeId === w.d.emp4.id)!;

  it("給与計算ルール(週の起算日・法定休日)が無い法人では、勤怠のある時給者を要確認で止める。勤怠の無い人は止めない", async () => {
    await oneDay();
    await admin.payRule.deleteMany({ where: { companyId: w.d.companyA.id } });
    const run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    const f = l4(run).flags.find((x) => x.code === "pay_rule_missing")!;
    expect(f.kinds).toEqual(["week_start", "holiday_rule", "rounding"]);
    expect(l4(run).totalPayment).toBe(0);
    expect(run.lines.filter((l) => l.employeeId !== w.d.emp4.id).every((l) => !l.flags.some((x) => x.code === "pay_rule_missing"))).toBe(true);
    await rejects(pay.finalizeRun(db, w.payA, { runId: run.id }), 409);
    expect(await admin.payrollRun.count({ where: { status: "finalized" } })).toBe(0);
  });
  it("週の起算日だけ、法定休日の決め方だけが未設定でも止まる(休日・週起算日を推定しない)", async () => {
    await oneDay();
    await admin.payRule.update({ where: { companyId: w.d.companyA.id }, data: { weekStartDay: null } });
    let run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    expect(l4(run).flags.find((x) => x.code === "pay_rule_missing")!.kinds).toEqual(["week_start"]);
    await admin.payRule.update({ where: { companyId: w.d.companyA.id }, data: { weekStartDay: 1, holidayRule: null } });
    run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    expect(l4(run).flags.find((x) => x.code === "pay_rule_missing")!.kinds).toEqual(["holiday_rule"]);
    await admin.payRule.update({ where: { companyId: w.d.companyA.id }, data: { holidayRule: "weekday", legalHolidayWeekday: null } });
    run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    expect(l4(run).flags.find((x) => x.code === "pay_rule_missing")!.kinds).toEqual(["holiday_rule"]);
    await pay.setPayRule(db, w.payA, { weekStartDay: 1, holidayRule: "weekday", legalHolidayWeekday: 0, roundingMode: "round", roundingScope: "month_item" });
    run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    expect(l4(run).flags.map((x) => x.code)).not.toContain("pay_rule_missing");
    expect(l4(run).totalPayment).toBe(6880);
    expect((await pay.finalizeRun(db, w.payA, { runId: run.id })).status).toBe("finalized");
  });
  it("設定を変えた後に確定しようとすると、計算後にデータが更新されたとして止まり、再計算が必要", async () => {
    await oneDay();
    const run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    await pay.setHoliday(db, w.payA, { date: "2026-12-06", kind: "scheduled" });
    await rejects(pay.finalizeRun(db, w.payA, { runId: run.id }), 409);
  });
});

describe("週40時間の累計は前月の同じ週の勤務も使う(DB)", () => {
  it("11/30(月)の8時間が12/1の週に入るため、12/5(土)の8時間は週40時間超の時間外480分になる。11/30は12月分に払わない", async () => {
    await setup({ wage4: 1000 });
    await workShift(w.emp4, w.d.store1.id, "2026-11-30", "09:00", "17:00");
    await closeMonth("2026-11-01", "2026-11-30");
    for (const d of ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05"]) await workShift(w.emp4, w.d.store1.id, d, "09:00", "17:00");
    await closeMonth("2026-12-01", "2026-12-31");
    const run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    const l = run.lines.find((x) => x.employeeId === w.d.emp4.id)!;
    expect(l).toMatchObject({ workMinutes: 5 * 480, overtimeMinutes: 480, workDays: 5 });
    expect(l.baseSalary).toBe(40000);
    expect(l.overtimeAllowance).toBe(Math.round((480 * 1000 * 25) / 6000)); // 2,000円
  });
});

describe("休憩の時間帯が不明な修正(分数だけ)は、規則どおり計算し、非ブロッキングで注記する", () => {
  it("21:00-翌02:00 休憩30分(時間帯不明) → 深夜は通常時間帯から差し引いて240分。flag break_position_unknown", async () => {
    await setup({ wage4: 1500 });
    await workShift(w.emp4, w.d.store1.id, "2026-12-02", "21:00", "02:00", { outDate: "2026-12-03" });
    const c = await att.submitCorrection(db, w.emp4, { storeId: w.d.store1.id, workDate: "2026-12-02", reason: "休憩の記録漏れ", breakMinutes: 30 });
    await att.decideCorrection(db, w.mgr1, { id: c.id, decision: "approve" });
    await closeMonth();
    const rec = await admin.attendanceRecord.findFirstOrThrow({});
    expect(rec).toMatchObject({ breakMinutes: 30, breaksJson: null, source: "correction" });
    const run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    const l = run.lines.find((x) => x.employeeId === w.d.emp4.id)!;
    expect(l).toMatchObject({ workMinutes: 270, nightMinutes: 240 });
    expect(l.flags.map((f) => f.code)).toContain("break_position_unknown");
    expect(run.blockingCount).toBe(0);
  });
});

describe("画面API(権限・入力検証)", () => {
  it("計算ルール・休日・月次入力のAPIは給与担当だけ。従業員・店長は403。他法人の設定は見えない", async () => {
    const get = (a: World["payA"], p: string) => dispatch(db, a, "GET", p, new URLSearchParams({ month: MONTH }), undefined);
    for (const a of [w.emp1, w.mgr1]) {
      await rejects(get(a, "payroll/rules"), 403);
      await rejects(dispatch(db, a, "POST", "payroll/rules", new URLSearchParams(), { weekStartDay: 1, holidayRule: "weekday", legalHolidayWeekday: 0, roundingMode: "round", roundingScope: "month_item" }), 403);
      await rejects(dispatch(db, a, "POST", "payroll/holiday", new URLSearchParams(), { date: "2026-12-06", kind: "legal" }), 403);
      await rejects(dispatch(db, a, "POST", "payroll/overtime-input", new URLSearchParams(), { employeeId: w.d.emp3.id, targetMonth: MONTH, amount: 1 }), 403);
    }
    await pay.setHoliday(db, w.payA, { date: "2026-12-29", kind: "scheduled" });
    const a = (await get(w.payA, "payroll/rules")) as { kind: "json"; data: { configured: boolean; holidays: { date: string }[] } };
    expect(a.data.configured).toBe(true);
    expect(a.data.holidays.map((h) => h.date)).toEqual(["2026-12-29"]);
    const b = (await get(w.payB, "payroll/rules")) as { kind: "json"; data: { holidays: unknown[] } };
    expect(b.data.holidays).toEqual([]);
  });
  it("入力検証: 週の起算日・曜日・丸め・休日区分・日付の不正は400", async () => {
    const bad = (o: Partial<Parameters<typeof pay.setPayRule>[2]>) => pay.setPayRule(db, w.payA, { weekStartDay: 1, holidayRule: "weekday", legalHolidayWeekday: 0, roundingMode: "round", roundingScope: "month_item", ...o });
    await rejects(bad({ weekStartDay: 7 }), 400);
    await rejects(bad({ holidayRule: "guess" }), 400);
    await rejects(bad({ legalHolidayWeekday: null }), 400);
    await rejects(bad({ roundingMode: "banker" }), 400);
    await rejects(bad({ roundingScope: "daily_floor" }), 400);
    await rejects(pay.setHoliday(db, w.payA, { date: "2026-02-30", kind: "legal" }), 400);
    await rejects(pay.setHoliday(db, w.payA, { date: "2026-12-06", kind: "holiday" }), 400);
    await rejects(dispatch(db, w.payA, "POST", "payroll/rules", new URLSearchParams(), { weekStartDay: "月曜" }), 400);
  });
});
