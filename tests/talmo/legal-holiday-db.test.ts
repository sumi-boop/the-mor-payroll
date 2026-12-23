/**
 * 従業員ごとの法定休日(シフト表で指定)。標準の接続ロール(RLS有効)・APIルート・給与計算・確定・PDFまで通して確認する。
 * 暦(2026年12月): 12/1=火。週の起算日は月曜(11/30〜12/6、12/7〜12/13、12/14〜12/20、…、12/28〜1/3)。
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dispatch } from "@/lib/talmo/api";
import type { Actor } from "@/lib/talmo/authz";
import { formatYen } from "@/lib/format";
import * as att from "@/lib/talmo/services/attendance";
import * as out from "@/lib/talmo/services/outputs";
import * as pay from "@/lib/talmo/services/payroll";
import { admin, db, disconnectAll, freshWorld, MONTH, PAY_DATE, workShift, type World } from "./fixture";

let w: World;
beforeEach(async () => { w = await freshWorld(); });
afterAll(disconnectAll);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "talmo-lh-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function call<T = unknown>(actor: Actor, method: string, p: string, body?: unknown, query?: Record<string, string>) {
  const r = await dispatch(db, actor, method, p, new URLSearchParams(query), body);
  if (r.kind !== "json") throw new Error("JSON応答が必要です");
  return r.data as T;
}
type Listing = { payrollApplies: boolean; members: { employeeId: string; canEdit: boolean }[]; dates: { employeeId: string; date: string }[] };
const mark = (actor: Actor, storeId: string, employeeId: string, date: string, legal = true) =>
  call(actor, "POST", "manager/legal-holidays", { storeId, employeeId, date, legal });
const list = (actor: Actor, storeId: string, from = "2026-11-30", to = "2027-01-03") =>
  call<Listing>(actor, "GET", "manager/legal-holidays", undefined, { storeId, from, to });

async function setup() {
  const term = (employeeId: string, t: object) => pay.setPayTerm(db, w.payA, { employeeId, effectiveFrom: "2026-04-01", ...t } as Parameters<typeof pay.setPayTerm>[2]);
  await term(w.d.emp1.id, { payType: "hourly", hourlyWage: 1200 });
  await term(w.d.emp2.id, { payType: "hourly", hourlyWage: 1100 });
  await term(w.d.emp3.id, { payType: "monthly", monthlyAmount: 250000 });
  await term(w.d.emp4.id, { payType: "hourly", hourlyWage: 1000 });
  for (const e of await admin.employee.findMany({ where: { companyId: w.d.companyA.id } })) {
    const kinds = ["incomeTax", "residentTax", ...(e.socialInsurance ? ["health", "pension"] : []), ...(e.employmentInsurance ? ["employment"] : [])];
    for (const kind of kinds) await pay.setDeduction(db, w.payA, { employeeId: e.id, targetMonth: MONTH, kind, state: "confirmed_zero" });
  }
}
const useRule = (holidayRule: "employee" | "weekday" = "employee") =>
  pay.setPayRule(db, w.payA, { weekStartDay: 1, holidayRule, legalHolidayWeekday: holidayRule === "weekday" ? 0 : null, roundingMode: "round", roundingScope: "month_item" });
const closeStore1 = () => att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
const draft = () => pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
const lineOf = (run: Awaited<ReturnType<typeof draft>>, id: string) => run.lines.find((l) => l.employeeId === id)!;
const s1 = () => w.d.store1.id;
const pdfText = (buf: Buffer, name: string) => {
  const f = path.join(tmp, `${name}.pdf`);
  fs.writeFileSync(f, buf);
  return execFileSync("pdftotext", ["-layout", f, "-"], { encoding: "utf8" });
};

describe("指定・取り消しの権限と履歴", () => {
  it("担当店舗・在籍中の所属スタッフに限り、主所属以外の店長は上書きできない。再送は1件、取り消しと監査ログ", async () => {
    // 本店の店長: 本店のスタッフに指定できる。再送しても1行
    await mark(w.mgr1, s1(), w.d.emp2.id, "2026-12-13");
    await mark(w.mgr1, s1(), w.d.emp2.id, "2026-12-13");
    expect(await admin.employeeLegalHoliday.count({ where: { employeeId: w.d.emp2.id } })).toBe(1);
    // 担当外の店舗・別法人・従業員本人・不正な日付
    await expect(mark(w.mgr1, w.d.store2.id, w.d.emp3.id, "2026-12-13")).rejects.toMatchObject({ status: 403 });
    await expect(mark(w.mgrB, s1(), w.d.emp2.id, "2026-12-13")).rejects.toMatchObject({ status: 403 });
    await expect(mark(w.payB, s1(), w.d.emp2.id, "2026-12-14")).rejects.toMatchObject({ status: 403 });
    await expect(mark(w.emp2, s1(), w.d.emp2.id, "2026-12-14")).rejects.toMatchObject({ status: 403 });
    await expect(mark(w.mgr1, s1(), w.d.emp2.id, "2026-02-30")).rejects.toMatchObject({ status: 400 });
    await expect(call(w.mgr1, "GET", "manager/legal-holidays", undefined, { storeId: w.d.store2.id, from: "2026-12-01", to: "2026-12-31" })).rejects.toMatchObject({ status: 403 });
    await expect(call(w.emp2, "GET", "manager/legal-holidays", undefined, { storeId: s1(), from: "2026-12-01", to: "2026-12-31" })).rejects.toMatchObject({ status: 403 });
    // 本店の所属でないスタッフ(別店舗の主所属)は本店の店長が指定できない
    await expect(mark(w.mgr1, s1(), w.d.emp3.id, "2026-12-13")).rejects.toMatchObject({ status: 403 });

    // 応援先(駅前店)の店長: 読めるが、主所属が本店の一郎の指定は変えられない。駅前店が主所属の三郎は指定できる
    const view = await list(w.mgr2, w.d.store2.id);
    expect(view.members).toEqual(expect.arrayContaining([{ employeeId: w.d.emp1.id, canEdit: false }, { employeeId: w.d.emp3.id, canEdit: true }]));
    await expect(mark(w.mgr2, w.d.store2.id, w.d.emp1.id, "2026-12-13")).rejects.toMatchObject({ status: 403 });
    await mark(w.mgr2, w.d.store2.id, w.d.emp3.id, "2026-12-13");
    // 給与担当は応援先経由でも指定できる
    await mark(w.payA, w.d.store2.id, w.d.emp1.id, "2026-12-13");
    expect((await list(w.mgr1, s1())).dates).toEqual(expect.arrayContaining([{ employeeId: w.d.emp1.id, date: "2026-12-13" }, { employeeId: w.d.emp2.id, date: "2026-12-13" }]));
    // 別法人の店長・給与担当には見えない
    expect((await list(w.payB, w.d.storeB.id)).dates).toEqual([]);

    // 退職者には指定できない
    await admin.employee.update({ where: { id: w.d.emp4.id }, data: { status: "resigned" } });
    await expect(mark(w.mgr1, s1(), w.d.emp4.id, "2026-12-13")).rejects.toMatchObject({ status: 403 });

    // 取り消し(再読み込みしても反映される)と監査ログ
    await mark(w.mgr1, s1(), w.d.emp2.id, "2026-12-13", false);
    await mark(w.mgr1, s1(), w.d.emp2.id, "2026-12-13", false);
    expect((await list(w.mgr1, s1())).dates.some((d) => d.employeeId === w.d.emp2.id)).toBe(false);
    const actions = (await admin.auditLog.findMany({ where: { action: { in: ["legal_holiday_set", "legal_holiday_clear"] } }, orderBy: { createdAt: "asc" } })).map((a) => a.action);
    expect(actions.filter((a) => a === "legal_holiday_set")).toHaveLength(3);
    expect(actions.filter((a) => a === "legal_holiday_clear")).toHaveLength(1);
  });

  it("給与計算ルールが「従業員ごと」でなければ、指定は保存されるが給与に反映されないことを一覧が示す", async () => {
    expect((await list(w.mgr1, s1())).payrollApplies).toBe(false);
    await useRule();
    expect((await list(w.mgr1, s1())).payrollApplies).toBe(true);
  });
});

describe("給与・見込み・明細PDF", () => {
  it("人ごと・週ごとに違う曜日の休日を、勤務した日だけ35%にし、見込み・確定・PDFで同じ金額になる", async () => {
    await setup();
    await useRule();
    const [e4, e2] = [w.d.emp4.id, w.d.emp2.id];
    // 四郎: 第2週は水曜、第3週は月曜。二郎: 第2週は日曜(水曜は通常の日)
    for (const date of ["2026-12-09", "2026-12-14"]) await mark(w.mgr1, s1(), e4, date);
    await mark(w.mgr1, s1(), e2, "2026-12-13");
    for (const [d, f, t] of [["08", "09:00", "13:00"], ["09", "09:00", "13:00"], ["11", "09:00", "13:00"], ["14", "10:00", "14:00"], ["15", "10:00", "14:00"]]) await workShift(w.emp4, s1(), `2026-12-${d}`, f, t);
    await workShift(w.emp2, s1(), "2026-12-09", "09:00", "13:00");
    await workShift(w.emp2, s1(), "2026-12-13", "10:00", "14:00");
    await closeStore1();

    // 見込み(時給者・実績のみ): 確定と同じ金額
    expect(await pay.getPayrollPayPreview(db, w.payA, { employeeId: e4, month: MONTH })).toMatchObject({ status: "estimate", gross: 22800 });
    expect(await pay.getPayrollPayPreview(db, w.payA, { employeeId: e2, month: MONTH })).toMatchObject({ status: "estimate", gross: 10340 });

    const run = await draft();
    expect(run.blockingCount).toBe(0);
    expect(lineOf(run, e4)).toMatchObject({ workMinutes: 1200, holidayMinutes: 480, baseSalary: 20000, holidayAllowance: 2800, overtimeAllowance: 0, totalPayment: 22800 });
    expect(lineOf(run, e2)).toMatchObject({ workMinutes: 480, holidayMinutes: 240, baseSalary: 8800, holidayAllowance: 1540, totalPayment: 10340 });
    expect(run.rules).toMatchObject({ holidayRule: "employee" });

    const fin = await pay.finalizeRun(db, w.payA, { runId: run.id });
    const line = lineOf(fin, e4);
    expect(line.holidayAllowance).toBe(2800);
    const text = pdfText((await out.payslipPdfByLine(db, w.payA, line.id)).body, "e4");
    expect(text).toContain("法定休日割増");
    expect(text).toContain(formatYen(2800));
    expect(text).toContain(formatYen(22800));
    expect(pdfText((await out.myPayslipPdf(db, w.emp4, line.id)).body, "e4-self")).toContain(formatYen(2800));
  });

  it("日またぎは暦日で分け、休日の分だけ35%。深夜は別に25%、通常労働は開始日に数える。月の帰属は開始日のまま", async () => {
    await setup();
    await useRule();
    const e4 = w.d.emp4.id;
    for (const date of ["2026-12-03", "2026-12-07"]) await mark(w.mgr1, s1(), e4, date);
    // 12/6(日)22:00〜12/7 03:00(休日の分180分)と、12/7 22:00〜12/8 02:00(休日の分120分)
    await workShift(w.emp4, s1(), "2026-12-06", "22:00", "03:00", { outDate: "2026-12-07" });
    await workShift(w.emp4, s1(), "2026-12-07", "22:00", "02:00", { outDate: "2026-12-08" });
    await closeStore1();
    const run = await draft();
    expect(run.blockingCount).toBe(0);
    expect(lineOf(run, e4)).toMatchObject({
      workMinutes: 540, nightMinutes: 540, holidayMinutes: 300, overtimeMinutes: 0,
      baseSalary: 9000, holidayAllowance: 1750, nightAllowance: 2250, totalPayment: 13000,
    });
  });

  it("月末の日またぎ(12/31 22:00〜1/1 03:00)は開始日の12月に属し、休日の分も12月分。1月には入らない", async () => {
    await setup();
    await useRule();
    const e4 = w.d.emp4.id;
    await mark(w.mgr1, s1(), e4, "2027-01-01");
    await workShift(w.emp4, s1(), "2026-12-31", "22:00", "03:00", { outDate: "2027-01-01" });
    await closeStore1();
    expect(lineOf(await draft(), e4)).toMatchObject({ workMinutes: 300, holidayMinutes: 180, holidayAllowance: 1050 });
    const jan = await pay.computeDraft(db, w.payA, { targetMonth: "2027-01", payDate: "2027-01-25" });
    expect(lineOf(jan, e4)).toMatchObject({ workMinutes: 0, holidayMinutes: 0, holidayAllowance: 0 });
  });
});

describe("未指定・休憩位置不明・月給者は確定させない", () => {
  it("勤務のあった週に指定がなければ要確認で確定できない。前月・翌月にまたがる週の指定は数え、勤務のない週は問わない", async () => {
    await setup();
    await useRule();
    const e4 = w.d.emp4.id;
    await workShift(w.emp4, s1(), "2026-12-08", "09:00", "13:00");
    await closeStore1();
    const blocked = await draft();
    expect(lineOf(blocked, e4).flags).toEqual([{ code: "legal_holiday_unset", kinds: ["2026-12-07"] }]);
    expect(blocked.blockingCount).toBe(1);
    await expect(pay.finalizeRun(db, w.payA, { runId: blocked.id })).rejects.toMatchObject({ status: 409 });
    expect(await pay.getPayrollPayPreview(db, w.payA, { employeeId: e4, month: MONTH })).toMatchObject({ status: "unavailable" });
    await mark(w.mgr1, s1(), e4, "2026-12-12");
    expect((await draft()).blockingCount).toBe(0);
  });

  it("月初・月末の週は、月をまたぐ指定(11/30・1/2)で満たされる", async () => {
    await setup();
    await useRule();
    const e4 = w.d.emp4.id;
    await workShift(w.emp4, s1(), "2026-12-01", "09:00", "13:00");
    await workShift(w.emp4, s1(), "2026-12-30", "09:00", "13:00");
    await closeStore1();
    expect(lineOf(await draft(), e4).flags.map((f) => f.code)).toEqual(["legal_holiday_unset"]);
    await mark(w.mgr1, s1(), e4, "2026-11-30");
    expect(lineOf(await draft(), e4).flags).toEqual([{ code: "legal_holiday_unset", kinds: ["2026-12-28"] }]);
    await mark(w.mgr1, s1(), e4, "2027-01-02");
    expect(lineOf(await draft(), e4)).toMatchObject({ flags: [], holidayMinutes: 0, workMinutes: 480 });
  });

  it("休日の境をまたぐ勤務で休憩の時間帯が不明なら、休日の分を推定せず確定を止める", async () => {
    await setup();
    await useRule();
    const e4 = w.d.emp4.id;
    for (const date of ["2026-12-03", "2026-12-07"]) await mark(w.mgr1, s1(), e4, date);
    await workShift(w.emp4, s1(), "2026-12-06", "23:00", "02:00", { outDate: "2026-12-07" });
    await closeStore1();
    await admin.attendanceRecord.updateMany({ where: { employeeId: e4 }, data: { breaksJson: null, breakMinutes: 30 } });
    const run = await draft();
    expect(lineOf(run, e4).flags.map((f) => f.code)).toContain("legal_holiday_break_unknown");
    await expect(pay.finalizeRun(db, w.payA, { runId: run.id })).rejects.toMatchObject({ status: 409 });
  });

  it("月給者が指定された法定休日に勤務したら、休日労働の時給基準がなければ月給から推定せず0円でも確定させない", async () => {
    await setup();
    await useRule();
    const e3 = w.d.emp3.id;
    const s2 = w.d.store2.id;
    await workShift(w.emp3, s2, "2026-12-09", "09:00", "13:00");
    await att.closeAttendance(db, w.mgr2, { storeId: s2, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
    const unset = await draft();
    expect(lineOf(unset, e3).flags).toContainEqual({ code: "legal_holiday_unset", kinds: ["2026-12-07"] });
    await mark(w.mgr2, s2, e3, "2026-12-10");
    const normal = await draft();
    expect(lineOf(normal, e3).flags.map((f) => f.code)).not.toContain("legal_holiday_monthly_basis");
    await mark(w.mgr2, s2, e3, "2026-12-09");
    const run = await draft();
    expect(lineOf(run, e3)).toMatchObject({ baseSalary: 250000, holidayAllowance: 0, flags: [{ code: "legal_holiday_monthly_basis" }] });
    await expect(pay.finalizeRun(db, w.payA, { runId: run.id })).rejects.toMatchObject({ status: 409 });
  });

  it("月給者の休日労働: 基準があれば月給に加えて135%、深夜の重なりは別に25%。欠落・休憩位置不明は止め、従来方式は変えない", async () => {
    await setup();
    await useRule();
    const e3 = w.d.emp3.id;
    const s2 = w.d.store2.id;
    const term = (extra: object) => pay.setPayTerm(db, w.payA, { employeeId: e3, effectiveFrom: "2026-04-01", payType: "monthly", monthlyAmount: 250000, ...extra } as Parameters<typeof pay.setPayTerm>[2]);
    const basisOf = async () => (await admin.payTerm.findFirst({ where: { employeeId: e3 } }))!.holidayBasisCents;
    // 日またぎ(12/6 22:00〜12/7 03:00)で12/7が休日: 休日の分180分はすべて深夜
    await mark(w.mgr2, s2, e3, "2026-12-05"); // 11/30起算の週(12/6の勤務)の指定
    await mark(w.mgr2, s2, e3, "2026-12-07");
    await mark(w.mgr2, s2, e3, "2026-12-14");
    await workShift(w.emp3, s2, "2026-12-06", "22:00", "03:00", { outDate: "2026-12-07" });
    await workShift(w.emp3, s2, "2026-12-09", "09:00", "13:00"); // 通常の勤務(休日ではない)
    await att.closeAttendance(db, w.mgr2, { storeId: s2, periodStart: "2026-12-01", periodEnd: "2026-12-31" });

    // 基準が未設定なら止める(月給は変わらない)
    expect(lineOf(await draft(), e3)).toMatchObject({ baseSalary: 250000, holidayAllowance: 0, nightAllowance: 0, flags: [{ code: "legal_holiday_monthly_basis" }] });

    // 1,234.56円(123456)。時給者・範囲外・小数の誤りは保存できない
    await expect(pay.setPayTerm(db, w.payA, { employeeId: w.d.emp1.id, effectiveFrom: "2026-04-01", payType: "hourly", hourlyWage: 1200, holidayBasisCents: 100000 })).rejects.toMatchObject({ status: 400 });
    for (const bad of [0, -1, 100_000_001, 1.5]) await expect(term({ holidayBasisCents: bad })).rejects.toMatchObject({ status: 400 });
    await term({ holidayBasisCents: 123_456 });
    expect(await basisOf()).toBe(123_456);

    // 12/7 の休日労働180分: 123456×180×135/600000 = 4999.968 → 5000、深夜25%: 123456×180×25/600000 = 925.92 → 926
    const run = await draft();
    expect(lineOf(run, e3)).toMatchObject({
      payType: "monthly", baseSalary: 250000, holidayMinutes: 180, holidayAllowance: 5000, nightAllowance: 926, overtimeAllowance: 0, fixedOvertimePay: 0, flags: [],
      totalPayment: 250000 + 5000 + 926,
    });
    expect(run.blockingCount).toBe(0);
    const fin = await pay.finalizeRun(db, w.payA, { runId: run.id });
    const line = lineOf(fin, e3);
    const text = pdfText((await out.payslipPdfByLine(db, w.payA, line.id)).body, "e3");
    expect(text).toContain("法定休日手当(135%)");
    expect(text).toContain(formatYen(5000));
    expect(text).not.toContain("法定休日割増(35%)");

    // 既存の呼び出しが基準を省略しても保持する。null で明示したときだけ消す
    await term({ commuteAllowance: 0 });
    expect(await basisOf()).toBe(123_456);
    await term({ holidayBasisCents: null });
    expect(await basisOf()).toBeNull();
    expect(lineOf(await draft(), e3).flags).toEqual([{ code: "legal_holiday_monthly_basis" }]);
  });

  it("月給者の休日の境をまたぐ勤務で休憩の時間帯が不明なら、休日・深夜の分が決まらないので確定させない", async () => {
    await setup();
    await useRule();
    const e3 = w.d.emp3.id;
    const s2 = w.d.store2.id;
    await pay.setPayTerm(db, w.payA, { employeeId: e3, effectiveFrom: "2026-04-01", payType: "monthly", monthlyAmount: 250000, holidayBasisCents: 100_000 });
    await mark(w.mgr2, s2, e3, "2026-12-07");
    await workShift(w.emp3, s2, "2026-12-06", "23:00", "02:00", { outDate: "2026-12-07" });
    await att.closeAttendance(db, w.mgr2, { storeId: s2, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
    await admin.attendanceRecord.updateMany({ where: { employeeId: e3 }, data: { breaksJson: null, breakMinutes: 30 } });
    const run = await draft();
    expect(lineOf(run, e3).flags.map((f) => f.code)).toContain("legal_holiday_break_unknown");
    await expect(pay.finalizeRun(db, w.payA, { runId: run.id })).rejects.toMatchObject({ status: 409 });
  });

  it("従来の方式(曜日)の月給者は、基準があっても休日手当を付けず従来どおり", async () => {
    await setup();
    await useRule("weekday"); // 日曜が法定休日
    const e3 = w.d.emp3.id;
    const s2 = w.d.store2.id;
    await pay.setPayTerm(db, w.payA, { employeeId: e3, effectiveFrom: "2026-04-01", payType: "monthly", monthlyAmount: 250000, holidayBasisCents: 100_000 });
    await workShift(w.emp3, s2, "2026-12-13", "09:00", "13:00");
    await att.closeAttendance(db, w.mgr2, { storeId: s2, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
    expect(lineOf(await draft(), e3)).toMatchObject({ baseSalary: 250000, holidayAllowance: 0, nightAllowance: 0, holidayMinutes: 0, flags: [] });
  });
});

describe("範囲・期間外の指定・従来設定の保持", () => {
  it("一覧の期間は日数の上限を超えると400。期間の外(前の月の12/30)でも、所属スタッフなら指定でき、前後の週を含む一覧で読める", async () => {
    const day = (n: number) => new Date(Date.UTC(2026, 0, n)).toISOString().slice(0, 10);
    await expect(call(w.mgr1, "GET", "manager/legal-holidays", undefined, { storeId: s1(), from: "2026-01-01", to: "2026-03-31" })).rejects.toMatchObject({ status: 400 });
    await expect(call(w.mgr1, "GET", "manager/legal-holidays", undefined, { storeId: s1(), from: "2026-02-01", to: "2026-01-01" })).rejects.toMatchObject({ status: 400 });
    await expect(call(w.mgr1, "GET", "manager/legal-holidays", undefined, { storeId: s1(), from: "x", to: "2026-01-01" })).rejects.toMatchObject({ status: 400 });
    expect((await call<Listing>(w.mgr1, "GET", "manager/legal-holidays", undefined, { storeId: s1(), from: "2026-01-01", to: day(62) })).dates).toEqual([]);
    // 1月だけの期間(1/1〜1/31)の最初の週(12/29〜1/4)の休日が12/30
    await mark(w.mgr1, s1(), w.d.emp2.id, "2026-12-30");
    expect((await list(w.mgr1, s1(), "2026-12-26", "2027-02-06")).dates).toEqual([{ employeeId: w.d.emp2.id, date: "2026-12-30" }]);
    expect((await list(w.mgr1, s1(), "2027-01-01", "2027-01-31")).dates).toEqual([]);
  });

  it("従業員ごとの方式へ切り替えても、従来の曜日・共通の休日日付は消さず、戻したときに使える", async () => {
    await pay.setPayRule(db, w.payA, { weekStartDay: 1, holidayRule: "weekday", legalHolidayWeekday: 0, roundingMode: "round", roundingScope: "month_item" });
    await pay.setHoliday(db, w.payA, { date: "2026-12-13", kind: "legal" });
    await useRule("employee");
    expect(await admin.payRule.findFirst({ where: { companyId: w.d.companyA.id } })).toMatchObject({ holidayRule: "employee", legalHolidayWeekday: 0 });
    expect(await admin.holidayDate.count({ where: { companyId: w.d.companyA.id } })).toBe(1);
    await useRule("weekday");
    expect(await admin.payRule.findFirst({ where: { companyId: w.d.companyA.id } })).toMatchObject({ holidayRule: "weekday", legalHolidayWeekday: 0 });
    await pay.setPayRule(db, w.payA, { weekStartDay: 1, holidayRule: "dates", roundingMode: "round", roundingScope: "month_item" });
    expect((await admin.payRule.findFirst({ where: { companyId: w.d.companyA.id } }))!.legalHolidayWeekday).toBeNull();
  });
});

describe("確定との整合・従来方式", () => {
  it("下書きの後に指定を変えると、古い下書きは確定できず、再計算した版は確定できる", async () => {
    await setup();
    await useRule();
    const e4 = w.d.emp4.id;
    await mark(w.mgr1, s1(), e4, "2026-12-09");
    await workShift(w.emp4, s1(), "2026-12-09", "09:00", "13:00");
    await closeStore1();
    const first = await draft();
    expect(lineOf(first, e4).holidayAllowance).toBe(1400);
    await mark(w.payA, s1(), e4, "2026-12-09", false);
    await mark(w.payA, s1(), e4, "2026-12-10");
    await expect(pay.finalizeRun(db, w.payA, { runId: first.id })).rejects.toMatchObject({ status: 409 });
    const second = await draft();
    expect(lineOf(second, e4)).toMatchObject({ holidayMinutes: 0, holidayAllowance: 0 });
    expect((await pay.finalizeRun(db, w.payA, { runId: second.id })).status).toBe("finalized");
  });

  it("従来の方式(曜日・日付)は従業員ごとの指定を使わず従来どおり。従業員ごとの方式は共通の休日日付を使わない", async () => {
    await setup();
    await useRule("employee");
    const [e2, e4] = [w.d.emp2.id, w.d.emp4.id];
    await mark(w.mgr1, s1(), e4, "2026-12-08");
    await workShift(w.emp4, s1(), "2026-12-08", "09:00", "13:00");
    await workShift(w.emp2, s1(), "2026-12-13", "10:00", "14:00"); // 日曜
    await closeStore1();
    await mark(w.mgr1, s1(), e2, "2026-12-11");
    // 共通の休日日付(旧)は従業員ごとの方式では無視する
    await pay.setHoliday(db, w.payA, { date: "2026-12-13", kind: "legal" });
    expect(lineOf(await draft(), e2)).toMatchObject({ holidayMinutes: 0, holidayAllowance: 0, flags: [] });
    // 従来の曜日方式(日曜)へ戻す: 日曜の二郎だけが休日。従業員ごとの指定は残るが使わない
    await useRule("weekday");
    const legacy = await draft();
    expect(lineOf(legacy, e2)).toMatchObject({ holidayMinutes: 240, holidayAllowance: 1540 });
    expect(lineOf(legacy, e4)).toMatchObject({ holidayMinutes: 0, holidayAllowance: 0 });
    expect(await admin.employeeLegalHoliday.count()).toBe(2);
  });
});
