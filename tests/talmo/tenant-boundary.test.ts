/**
 * 商用共用基盤 Phase A: 法人境界の否定試験。
 * 既存の2法人fixture(架空商事=A / 架空フーズ=B)で、法人Aの利用者が法人Bのデータを
 * 一覧・詳細・更新・給与・帳票・監査のどの経路でも取得・変更できないことを固定する。
 * あわせて旧admin APIとTALMO APIの境界、従業員番号・ログインIDの一意制約を固定する。
 * Phase B: サービス・repositoryはアプリ通常ロール(talmo_app)で実行し、PostgreSQLのRLSが効いた状態で検証する。
 * 直接のデータ投入・結果確認は管理ロール(admin)で行う。
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { db, freshWorld, workShift, MONTH, PAY_DATE, type World, admin, disconnectAll } from "./fixture";
import { HttpError, assertEmployeeInStore, auditLog, loadActor } from "@/lib/talmo/authz";
import { dispatch } from "@/lib/talmo/api";
import { tenantDb, tenantOf } from "@/lib/talmo/tenant";
import { withTenant } from "@/lib/talmo/tenantContext";
import * as shift from "@/lib/talmo/services/shift";
import * as att from "@/lib/talmo/services/attendance";
import * as pay from "@/lib/talmo/services/payroll";
import * as out from "@/lib/talmo/services/outputs";

let w: World;
beforeEach(async () => {
  w = await freshWorld();
});
afterAll(async () => {
  await disconnectAll();
});

const rejects = async (p: Promise<unknown>, status: number) => {
  const err = await p.then(
    () => null,
    (e) => e
  );
  expect(err, "拒否されるはず").toBeInstanceOf(HttpError);
  expect((err as HttpError).status).toBe(status);
  // エラー文に法人Bの存在・名称を出さない
  expect((err as HttpError).message).not.toContain("別法人");
  return err as HttpError;
};

/** 法人A・法人Bそれぞれで、勤怠締め→給与条件・控除承認→下書き計算→確定まで進める */
async function finalizeBothCompanies() {
  await workShift(w.emp1, w.d.store1.id, "2026-12-08", "09:00", "18:00", { breakStart: "12:00", breakEnd: "13:00" });
  await att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
  const terms: [string, object][] = [
    [w.d.emp1.id, { payType: "hourly", hourlyWage: 1200, commuteAllowance: 3000 }],
    [w.d.emp2.id, { payType: "hourly", hourlyWage: 1100, commuteAllowance: 0 }],
    [w.d.emp3.id, { payType: "monthly", monthlyAmount: 250000, commuteAllowance: 10000 }],
    [w.d.emp4.id, { payType: "hourly", hourlyWage: 1000, commuteAllowance: 0 }],
  ];
  for (const [employeeId, t] of terms) {
    await pay.setPayTerm(db, w.payA, { employeeId, effectiveFrom: "2026-04-01", ...(t as object) } as Parameters<typeof pay.setPayTerm>[2]);
  }
  for (const e of await admin.employee.findMany({ where: { companyId: w.d.companyA.id } })) {
    const kinds = ["incomeTax", "residentTax", ...(e.socialInsurance ? ["health", "pension"] : []), ...(e.employmentInsurance ? ["employment"] : [])];
    for (const kind of kinds) {
      await pay.setDeduction(db, w.payA, { employeeId: e.id, targetMonth: MONTH, kind, state: "confirmed_zero" });
    }
  }
  const runA = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
  await pay.finalizeRun(db, w.payA, { runId: runA.id });

  await workShift(w.empB, w.d.storeB.id, "2026-12-09", "09:00", "18:00", { breakStart: "12:00", breakEnd: "13:00" });
  await att.closeAttendance(db, w.mgrB, { storeId: w.d.storeB.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
  await pay.setPayTerm(db, w.payB, { employeeId: w.d.empB.id, effectiveFrom: "2026-04-01", payType: "hourly", hourlyWage: 1300, commuteAllowance: 0 });
  for (const kind of ["incomeTax", "residentTax"]) {
    await pay.setDeduction(db, w.payB, { employeeId: w.d.empB.id, targetMonth: MONTH, kind, state: "confirmed_zero" });
  }
  const runB = await pay.computeDraft(db, w.payB, { targetMonth: MONTH, payDate: PAY_DATE });
  await pay.finalizeRun(db, w.payB, { runId: runB.id });
  return { runA, runB };
}

describe("法人境界 一覧・件数・検索候補", () => {
  it("各法人の一覧・件数・合計は自法人の分だけ。法人Bの存在が混ざらない", async () => {
    const { runA, runB } = await finalizeBothCompanies();
    expect((await pay.listDeductionSetup(db, w.payA, MONTH)).map((e) => e.name).sort()).toEqual(["試験 一郎", "試験 三郎", "試験 二郎", "試験 四郎"]);
    expect((await pay.listDeductionSetup(db, w.payB, MONTH)).map((e) => e.name)).toEqual(["別法人 花子"]);
    expect((await pay.listRuns(db, w.payA, MONTH)).map((r) => r.id)).toEqual([runA.id]);
    expect((await pay.listRuns(db, w.payB, MONTH)).map((r) => r.id)).toEqual([runB.id]);
    expect(runA.summary.count).toBe(4);
    expect(runB.summary.count).toBe(1);
    expect(runA.lines.map((l) => l.employeeName)).not.toContain("別法人 花子");
    expect(runB.lines.map((l) => l.employeeName)).toEqual(["別法人 花子"]);
    expect((await shift.listManagerStores(db, w.mgr1)).map((s) => s.name)).toEqual(["架空・本店"]);
    expect((await shift.listManagerStores(db, w.mgrB)).map((s) => s.name)).toEqual(["別法人・A店"]);
    expect(await pay.listMyPayslips(db, w.emp2)).toHaveLength(1);
    expect(await pay.listMyPayslips(db, w.empB)).toHaveLength(1);
  });
});

describe("法人境界 詳細(ID指定)", () => {
  it("法人BのID(給与期間・シフト期間・申請・明細)を指定しても404/403で、存在を悟らせない", async () => {
    const { runA, runB } = await finalizeBothCompanies();
    const periodB = await shift.createPeriod(db, w.mgrB, { storeId: w.d.storeB.id, startDate: "2026-12-01", endDate: "2026-12-31" });
    // 12月の勤怠は上で締め済み(締め済みの日の出勤はQRでは打刻できない仕様)。締め期間の前日(11/30)の退勤漏れを修正申請の対象にする
    await workShift(w.empB, w.d.storeB.id, "2026-11-30", "09:00", "", { noOut: true });
    const corrB = await att.submitCorrection(db, w.empB, { storeId: w.d.storeB.id, workDate: "2026-11-30", reason: "退勤押し忘れ", clockOut: "2026-11-30T18:00" });
    const lineB = await admin.payrollRunLine.findFirstOrThrow({ where: { runId: runB.id } });
    const lineA = await admin.payrollRunLine.findFirstOrThrow({ where: { runId: runA.id, employeeId: w.d.emp1.id } });

    // 法人Aの全役割 → 法人BのID
    const e404 = await rejects(pay.getRun(db, w.payA, runB.id), 404);
    const nonexistent = await rejects(pay.getRun(db, w.payA, "no-such-run"), 404);
    expect(e404.message, "存在しないIDと別法人IDでメッセージが同じ").toBe(nonexistent.message);
    await rejects(shift.getStoreBoard(db, w.mgr1, periodB.id), 403);
    await rejects(shift.listChangeLogs(db, w.mgr1, periodB.id), 403);
    await rejects(shift.submitPreferences(db, w.emp1, { periodId: periodB.id, items: [{ date: "2026-12-02", kind: "off" }] }), 404);
    await rejects(att.decideCorrection(db, w.mgr1, { id: corrB.id, decision: "approve" }), 403);
    await rejects(att.getAttendanceBoard(db, w.mgr1, { storeId: w.d.storeB.id, from: "2026-12-01", to: "2026-12-31" }), 403);
    await rejects(out.myPayslipPdf(db, w.emp1, lineB.id), 404);
    await rejects(out.payslipPdfByLine(db, w.payA, lineB.id), 404);
    // 逆方向(法人B → 法人A)
    await rejects(pay.getRun(db, w.payB, runA.id), 404);
    await rejects(out.myPayslipPdf(db, w.empB, lineA.id), 404);
    // API経路(dispatch)でも同じ
    await rejects(dispatch(db, w.payA, "GET", "payroll/run", new URLSearchParams({ id: runB.id }), undefined), 404);
    await rejects(dispatch(db, w.payA, "GET", "payroll/payslip-pdf", new URLSearchParams({ id: lineB.id }), undefined), 404);
    await rejects(dispatch(db, w.mgr1, "GET", "manager/board", new URLSearchParams({ periodId: periodB.id }), undefined), 403);
    await rejects(dispatch(db, w.emp1, "GET", "employee/payslip-pdf", new URLSearchParams({ id: lineB.id }), undefined), 404);
  });
});

describe("法人境界 更新", () => {
  it("法人Bの給与担当・店長は法人Aのデータを更新できず、法人Aの値は変わらない", async () => {
    const before = await admin.payTerm.count();
    await rejects(pay.setPayTerm(db, w.payB, { employeeId: w.d.emp1.id, effectiveFrom: "2026-04-01", payType: "hourly", hourlyWage: 9999 }), 404);
    await rejects(pay.setDeduction(db, w.payB, { employeeId: w.d.emp1.id, targetMonth: MONTH, kind: "incomeTax", state: "confirmed_zero" }), 404);
    await rejects(pay.setOvertimeInput(db, w.payB, { employeeId: w.d.emp3.id, targetMonth: MONTH, amount: 1000 }), 404);
    expect(await admin.payTerm.count()).toBe(before);
    expect(await admin.deductionDecision.count()).toBe(0);
    expect(await admin.monthlyOvertimeInput.count()).toBe(0);

    // 店長B → 法人Aの期間・割当・申請
    const periodA = await shift.createPeriod(db, w.mgr1, { storeId: w.d.store1.id, startDate: "2026-12-01", endDate: "2026-12-31" });
    await rejects(shift.saveAssignment(db, w.mgrB, { periodId: periodA.id, employeeId: w.d.emp1.id, date: "2026-12-02", startTime: "09:00", endTime: "18:00" }), 403);
    await rejects(shift.publishPeriod(db, w.mgrB, { periodId: periodA.id }), 403);
    await rejects(shift.applyFixedShifts(db, w.mgrB, { periodId: periodA.id }), 403);
    expect(await admin.shiftAssignment.count()).toBe(0);
    expect((await admin.shiftPeriod.findUniqueOrThrow({ where: { id: periodA.id } })).status).toBe("draft");

    await workShift(w.emp3, w.d.store2.id, "2026-12-02", "09:00", "", { noOut: true });
    const corrA = await att.submitCorrection(db, w.emp3, { storeId: w.d.store2.id, workDate: "2026-12-02", reason: "退勤押し忘れ", clockOut: "2026-12-02T18:00" });
    await rejects(att.decideCorrection(db, w.mgrB, { id: corrA.id, decision: "reject", note: "x" }), 403);
    expect((await admin.attendanceCorrection.findUniqueOrThrow({ where: { id: corrA.id } })).status).toBe("pending");
    await rejects(att.closeAttendance(db, w.mgrB, { storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" }), 403);
    expect(await admin.attendanceClose.count()).toBe(0);
  });

  it("別法人の従業員を自法人の店舗へ割り当てられない(所属リンクが不正に作られていても拒否)", async () => {
    const period = await shift.createPeriod(db, w.mgr1, { storeId: w.d.store1.id, startDate: "2026-12-01", endDate: "2026-12-31" });
    await rejects(shift.saveAssignment(db, w.mgr1, { periodId: period.id, employeeId: w.d.empB.id, date: "2026-12-02", startTime: "09:00", endTime: "18:00" }), 403);
    // 法人をまたぐ所属リンクは、Phase BではDB(複合外部キー)が保存を拒否する。管理ロールで直接作ろうとしても作れない
    await expect(
      admin.employeeStore.create({ data: { companyId: w.d.companyA.id, employeeId: w.d.empB.id, storeId: w.d.store1.id, kind: "support" } })
    ).rejects.toMatchObject({ code: "P2003" });
    await expect(
      admin.employeeStore.create({ data: { companyId: w.d.companyB.id, employeeId: w.d.empB.id, storeId: w.d.store1.id, kind: "support" } })
    ).rejects.toMatchObject({ code: "P2003" });
    await rejects(shift.saveAssignment(db, w.mgr1, { periodId: period.id, employeeId: w.d.empB.id, date: "2026-12-02", startTime: "09:00", endTime: "18:00" }), 403);
    expect(await admin.shiftAssignment.count()).toBe(0);
  });
});

describe("法人境界 assertEmployeeInStore は法人IDが必須", () => {
  it("自法人の従業員・店舗だけ通り、別法人・空の法人IDは403", async () => {
    // Phase B: 法人コンテキスト(検証済み)の中で呼ぶ。コンテキストと違う法人IDを渡しても403
    const inA = <T>(fn: (tx: Parameters<typeof assertEmployeeInStore>[0]) => Promise<T>) => withTenant(db, w.payA, fn);
    await expect(inA((tx) => assertEmployeeInStore(tx, w.d.companyA.id, w.d.emp1.id, w.d.store1.id))).resolves.toBeUndefined();
    await expect(inA((tx) => assertEmployeeInStore(tx, w.d.companyA.id, w.d.emp1.id, w.d.store2.id))).resolves.toBeUndefined(); // 応援先
    await rejects(inA((tx) => assertEmployeeInStore(tx, w.d.companyB.id, w.d.emp1.id, w.d.store1.id)), 403);
    await rejects(inA((tx) => assertEmployeeInStore(tx, w.d.companyA.id, w.d.empB.id, w.d.storeB.id)), 403);
    // コンテキストの無いルート接続では、法人IDだけでは入れない(利用者を伴わない)
    await rejects(assertEmployeeInStore(db, w.d.companyA.id, w.d.emp1.id, w.d.store1.id), 403);
    await rejects(assertEmployeeInStore(db, "", w.d.emp1.id, w.d.store1.id), 403);
    await rejects(assertEmployeeInStore(db, undefined as unknown as string, w.d.emp1.id, w.d.store1.id), 403);
    // 呼び出し側が従来の3引数(法人なし)で呼ぶ誤りも、型検査の外で通らない
    await rejects((assertEmployeeInStore as unknown as (...a: unknown[]) => Promise<void>)(db, w.d.emp1.id, w.d.store1.id), 403);
  });
});

describe("法人境界 給与・帳票", () => {
  it("法人Aの給与Run・PDF・ZIP・振込一覧・振込CSVを法人Bは取得できず、出力記録も作られない", async () => {
    const { runA, runB } = await finalizeBothCompanies();
    const outputs = await admin.payrollOutput.count();
    const lineA = await admin.payrollRunLine.findFirstOrThrow({ where: { runId: runA.id, employeeId: w.d.emp2.id } });
    await rejects(out.transferList(db, w.payB, runA.id), 404);
    await rejects(out.transferCsv(db, w.payB, runA.id), 404);
    await rejects(out.payslipZip(db, w.payB, runA.id), 404);
    await rejects(out.payslipPdfByLine(db, w.payB, lineA.id), 404);
    await rejects(out.myPayslipPdf(db, w.empB, lineA.id), 404);
    await rejects(pay.finalizeRun(db, w.payB, { runId: runA.id }), 404);
    await rejects(dispatch(db, w.payB, "GET", "payroll/transfer-csv", new URLSearchParams({ id: runA.id }), undefined), 404);
    await rejects(dispatch(db, w.payB, "GET", "payroll/payslip-zip", new URLSearchParams({ id: runA.id }), undefined), 404);
    expect(await admin.payrollOutput.count(), "失敗した要求で出力記録を作らない").toBe(outputs);

    // 自法人の帳票は取得でき、内容は自法人の従業員だけ
    const csvB = await out.transferCsv(db, w.payB, runB.id);
    const textB = csvB.body.toString("utf8");
    expect(csvB.count).toBe(1);
    expect(textB).toContain("別法人 花子");
    expect(textB).not.toContain("試験 一郎");
    const listA = await out.transferList(db, w.payA, runA.id);
    expect(listA.rows.map((r) => r.employeeName)).not.toContain("別法人 花子");
    const zipA = await out.payslipZip(db, w.payA, runA.id);
    expect(zipA.count).toBe(4);
  });

  it("2法人の再計算が互いの下書き・確定版・版番号に混ざらない", async () => {
    const { runA, runB } = await finalizeBothCompanies();
    expect(runA.version).toBe(1);
    expect(runB.version).toBe(1);
    const runs = await admin.payrollRun.findMany({ orderBy: { companyId: "asc" } });
    expect(runs.map((r) => r.companyId).sort()).toEqual([w.d.companyA.id, w.d.companyB.id].sort());
    const linesOfA = await admin.payrollRunLine.findMany({ where: { runId: runA.id } });
    expect(linesOfA.some((l) => l.employeeId === w.d.empB.id)).toBe(false);
    const linesOfB = await admin.payrollRunLine.findMany({ where: { runId: runB.id } });
    expect(linesOfB.every((l) => l.employeeId === w.d.empB.id)).toBe(true);
  });
});

describe("法人境界 監査ログ", () => {
  it("TALMOの監査ログは必ず法人を持ち、法人Bの監査には法人Aの操作が出ない", async () => {
    await finalizeBothCompanies();
    expect(await admin.auditLog.count(), "TALMOの監査は全て法人つき(companyIdはNOT NULL)").toBe(await admin.auditLog.count({ where: { companyId: { not: "" } } }));
    const logsA = await tenantDb(db, w.payA).auditLogs.list({ take: 500 });
    const logsB = await tenantDb(db, w.payB).auditLogs.list({ take: 500 });
    expect(logsA.length).toBeGreaterThan(0);
    expect(logsB.length).toBeGreaterThan(0);
    expect(logsA.every((l) => l.companyId === w.d.companyA.id)).toBe(true);
    expect(logsB.every((l) => l.companyId === w.d.companyB.id)).toBe(true);
    const idsA = new Set(logsA.map((l) => l.id));
    expect(logsB.some((l) => idsA.has(l.id))).toBe(false);
    // 操作者も自法人の利用者だけ
    const usersB = new Set([w.d.users.payB.id, w.d.users.mgrB.id, w.d.users.uEmpB.id]);
    expect(logsB.every((l) => l.userId && usersB.has(l.userId))).toBe(true);
    // 件数・絞り込みも法人単位
    expect(await tenantDb(db, w.payB).auditLogs.count({ action: "payroll_finalize" })).toBe(1);
    expect(await tenantDb(db, w.payA).auditLogs.count({ action: "payroll_finalize" })).toBe(1);
    expect((await tenantDb(db, w.payB).auditLogs.list({ action: "payroll_finalize" })).map((l) => l.companyId)).toEqual([w.d.companyB.id]);
  });

  it("越境の試行は拒否され、どちらの法人の監査ログにも成功した操作として残らない", async () => {
    const { runA } = await finalizeBothCompanies();
    const before = await admin.auditLog.count();
    await rejects(pay.finalizeRun(db, w.payB, { runId: runA.id }), 404);
    await rejects(pay.setDeduction(db, w.payB, { employeeId: w.d.emp1.id, targetMonth: MONTH, kind: "incomeTax", state: "confirmed_zero" }), 404);
    expect(await admin.auditLog.count()).toBe(before);
  });

  it("auditLog() は法人IDが無いActorでは書き込まない", async () => {
    const before = await admin.auditLog.count();
    await rejects(auditLog(db, { userId: w.d.users.payA.id, companyId: "" }, "x", "Y", "z"), 403);
    expect(await admin.auditLog.count()).toBe(before);
    await auditLog(db, w.payA, "boundary_probe", "Company", w.d.companyA.id);
    const row = await admin.auditLog.findFirstOrThrow({ where: { action: "boundary_probe" } });
    expect(row.companyId).toBe(w.d.companyA.id);
  });

  it("旧単一テナント側(legacy schema)の監査ログはTALMOの法人監査に混ざらない", async () => {
    await admin.legacyAuditLog.create({ data: { userId: null, action: "csv_import", targetType: "PayrollImport", targetId: "legacy-1" } });
    await admin.auditLog.create({ data: { userId: w.d.users.payA.id, companyId: w.d.companyA.id, action: "csv_import_like", targetType: "X", targetId: "a-1" } });
    expect((await tenantDb(db, w.payA).auditLogs.list()).map((l) => l.targetId)).toEqual(["a-1"]);
    expect(await tenantDb(db, w.payB).auditLogs.list()).toHaveLength(0);
    // 旧画面は legacy schema の記録だけ見える(法人のauditLogs表には旧の記録がそもそも無い)
    expect((await admin.legacyAuditLog.findMany()).map((l) => l.targetId)).toEqual(["legacy-1"]);
    expect((await admin.auditLog.findMany()).map((l) => l.targetId)).toEqual(["a-1"]);
  });
});

describe("TenantContext / Actor を必須にする法人条件付きアクセス層", () => {
  it("法人IDが無い・空・null・未指定の文脈では repository を作れない", () => {
    for (const bad of [{ companyId: "" }, { companyId: null }, {}, undefined, null]) {
      expect(() => tenantDb(db, bad as never), JSON.stringify(bad)).toThrow(HttpError);
      expect(() => tenantOf(bad as never)).toThrow(HttpError);
    }
    expect(tenantOf({ companyId: "c1", userId: "u1" })).toEqual({ companyId: "c1", userId: "u1" });
  });

  it("repository は法人の境界を内蔵する(別法人のIDは null/空)", async () => {
    const { runA, runB } = await finalizeBothCompanies();
    const a = tenantDb(db, w.payA);
    const b = tenantDb(db, { companyId: w.d.companyB.id, userId: w.d.users.payB.id });
    expect(await a.employees.get(w.d.emp1.id)).not.toBeNull();
    expect(await b.employees.get(w.d.emp1.id)).toBeNull();
    expect(await a.employees.get(w.d.empB.id)).toBeNull();
    expect(await b.employees.names([w.d.emp1.id, w.d.empB.id])).toEqual([{ id: w.d.empB.id, name: "別法人 花子" }]);
    expect(await a.stores.get(w.d.storeB.id)).toBeNull();
    expect((await b.stores.listByIds([w.d.store1.id, w.d.storeB.id])).map((s) => s.id)).toEqual([w.d.storeB.id]);
    expect(await a.payrollRuns.getWithLines(runB.id)).toBeNull();
    expect(await a.payrollRuns.getForOutput(runB.id)).toBeNull();
    expect((await a.payrollRuns.getWithLines(runA.id))?.id).toBe(runA.id);
    expect((await b.payrollRuns.list(MONTH)).map((r) => r.id)).toEqual([runB.id]);
    expect((await a.payrollRuns.latestFinalized(MONTH))?.id).toBe(runA.id);
    const lineB = await admin.payrollRunLine.findFirstOrThrow({ where: { runId: runB.id } });
    expect(await a.payrollRunLines.getFinalized(lineB.id)).toBeNull();
    expect((await b.payrollRunLines.getFinalized(lineB.id))?.id).toBe(lineB.id);
    expect(await b.payrollRunLines.getFinalized(lineB.id, { employeeId: w.d.emp1.id })).toBeNull();
    await expect(a.assertEmployeeInStore(w.d.empB.id, w.d.storeB.id)).rejects.toBeInstanceOf(HttpError);
  });

  it("TALMOのサービス層は、法人条件付きrepositoryを通さない従業員・給与Run・監査の読取を増やさない(ratchet)", () => {
    const dir = path.join(process.cwd(), "src", "lib", "talmo", "services");
    const re = /\b(db|t|tx)\.(employee|payrollRun|payrollRunLine|auditLog)\.(findFirst|findUnique|findMany|findFirstOrThrow|findUniqueOrThrow|count)\(/g;
    const found: string[] = [];
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".ts"))) {
      const src = fs.readFileSync(path.join(dir, f), "utf8");
      for (const m of src.matchAll(re)) found.push(`${f}: ${m[0]}`);
    }
    // 許可: 法人を主キーに含む一意キー検索(computeDraftのトランザクション内)、本人の明細一覧(employeeId+run.companyIdで限定)
    expect(found.sort()).toEqual(["payroll.ts: db.payrollRunLine.findMany(", "payroll.ts: t.payrollRun.findUnique("].sort());
    const payroll = fs.readFileSync(path.join(dir, "payroll.ts"), "utf8");
    expect(payroll).toContain("companyId_targetMonth_version: { companyId: actor.companyId");
    expect(payroll).toMatch(/payrollRunLine\.findMany\(\{\s*where: \{ employeeId: actor\.employeeId, run: \{ status: "finalized", companyId: actor\.companyId \} \}/);
  });
});

describe("従業員番号は法人内一意、ログインIDは全体一意", () => {
  const mk = (companyId: string, employeeNumber: string | null) =>
    admin.employee.create({ data: { companyId, name: "番号試験", nameNormalized: "番号試験", employeeNumber } });

  it("別法人なら同じ従業員番号を使える。同一法人内の重複は拒否", async () => {
    await expect(mk(w.d.companyB.id, "T-A001")).resolves.toBeTruthy(); // 法人Aの試験一郎と同じ番号
    await expect(mk(w.d.companyA.id, "T-A001")).rejects.toMatchObject({ code: "P2002" });
    await expect(mk(w.d.companyB.id, "T-A001")).rejects.toMatchObject({ code: "P2002" });
  });

  it("従業員番号なし(null)は同一法人内に複数あってよい", async () => {
    await expect(mk(w.d.companyA.id, null)).resolves.toBeTruthy();
    await expect(mk(w.d.companyA.id, null)).resolves.toBeTruthy();
  });

  it("給与・帳票は同じ従業員番号の別法人の従業員と取り違えない", async () => {
    await admin.employee.update({ where: { id: w.d.empB.id }, data: { employeeNumber: "T-A001" } }); // 法人Aの試験一郎と同番号
    const list = await pay.listDeductionSetup(db, w.payB, MONTH);
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe("別法人 花子");
    await rejects(pay.setPayTerm(db, w.payB, { employeeId: w.d.emp1.id, effectiveFrom: "2026-04-01", payType: "hourly", hourlyWage: 1000 }), 404);
  });

  it("loginId は全体一意のまま(法人をまたいでも重複不可)", async () => {
    await expect(
      admin.user.create({ data: { loginId: "emp-a1", name: "重複", passwordHash: "x", role: "employee", companyId: w.d.companyB.id } })
    ).rejects.toMatchObject({ code: "P2002" });
  });
});

describe("旧admin APIとTALMO APIの境界", () => {
  const root = process.cwd();
  const read = (p: string) => fs.readFileSync(path.join(root, p), "utf8");
  const walk = (dir: string): string[] =>
    fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => {
      const rel = path.join(dir, e.name);
      return e.isDirectory() ? walk(rel) : [rel];
    });

  it("旧APIの route.ts は全て requireApiAdmin で旧管理者だけに限定(認証系・TALMOを除く)", () => {
    const routes = walk("src/app/api").filter((f) => f.endsWith("route.ts") && !f.includes(`${path.sep}auth${path.sep}`) && !f.includes(`${path.sep}talmo${path.sep}`) && !/api\/(billing|stripe|health|internal|punch-display)\//.test(f));
    expect(routes.length).toBeGreaterThanOrEqual(14);
    for (const f of routes) {
      const src = read(f);
      expect(src, `${f} が requireApiAdmin を呼ぶ`).toMatch(/await requireApiAdmin\(\)/);
      expect(src, `${f} がTALMOのActor/サービスを使わない`).not.toMatch(/lib\/talmo/);
    }
  });

  it("QR端末表示専用API(/api/punch-display)は旧管理者の認可・ログインCookie・法人ID入力を使わず、表示専用トークンだけでQRの発行に限る", () => {
    const routes = walk("src/app/api/punch-display").filter((f) => f.endsWith("route.ts"));
    expect(routes.map((f) => f.split(path.sep).join("/"))).toEqual(["src/app/api/punch-display/qr/route.ts"]);
    for (const f of routes) {
      const src = read(f);
      expect(src, f).not.toContain("requireApiAdmin");
      expect(src, f).not.toMatch(/verifySession|getSession|cookies\(|loadActor|withActor\(/); // ログイン(Cookie)の資格を使わない
      expect(src, f).not.toMatch(/searchParams\.get\(["']companyId["']\)|body\??\.companyId|data\.companyId/); // 法人はトークンからDBで決める
      expect(src, f).toContain("issueDeviceQr(prisma, body.data.token)"); // 表示専用トークンだけを受け、QRの発行以外の処理はしない
      expect(src, f).toContain("guardPublic(");
      expect(src, f).toContain("limitBy(");
      expect(src, f).not.toMatch(/prisma\.(employee|user|auditLog|company|store|timeEvent)\b/); // 業務表へ直接触れない
    }
    // この入口は公開パスとして proxy に明示されている(他の /api/talmo を公開にしていない)
    const proxy = read("src/proxy.ts");
    expect(proxy).toContain('"/api/punch-display"');
    expect(proxy).not.toMatch(/PUBLIC_PATHS = \[[^\]]*"\/(talmo|api\/talmo)/);
  });

  it("課金・Webhook・ヘルスのAPIは旧管理者の認可を使わない(課金は給与担当のActor、Webhookは署名、ヘルスは非機密)", () => {
    const billing = walk("src/app/api/billing").filter((f) => f.endsWith("route.ts"));
    expect(billing.length).toBeGreaterThanOrEqual(3);
    for (const f of billing) {
      const src = read(f);
      expect(src, f).toContain("withActor(");
      expect(src, f).not.toContain("requireApiAdmin");
      expect(src, f).not.toMatch(/searchParams\.get\(["']companyId["']\)|body\??\.companyId/);
    }
    expect(read("src/app/api/stripe/webhook/route.ts")).toContain("handleWebhook");
  });

  it("TALMO API は旧管理者の認可を使わず、必ずDBから引いたActorで処理する", () => {
    const src = read("src/app/api/talmo/[...path]/route.ts");
    expect(src).not.toContain("requireApiAdmin");
    // セッション版(sessionVersion)もDBの現在値と突き合わせる。個人セッションだけは loadPersonalActor(本人の範囲に限定した実効Actor)
    expect(src).toContain("loadActor(prisma, session.userId, session.sessionVersion)");
    expect(src).toContain("loadPersonalActor(prisma, session.userId,");
    // 法人はリクエストから受け取らない
    expect(src).not.toMatch(/searchParams\.get\(["']companyId["']\)/);
    expect(src).not.toMatch(/body\??\.companyId/);
  });

  it("TALMOのサービス層・API表は旧アプリの認証・グローバルDB接続・legacy schemaのモデルを使わない", () => {
    for (const f of walk("src/lib/talmo").filter((x) => x.endsWith(".ts"))) {
      const src = read(f);
      expect(src, f).not.toMatch(/from "@\/lib\/(db|audit)"/);
      expect(src, f).not.toMatch(/apiAuth/);
      expect(src, f).not.toMatch(/\.(legacyUser|legacyEmployee|legacyAuditLog|payrollImport|payrollRecord|payrollSnapshot|monthlyDeduction)\b/);
    }
  });

  it("旧アプリのAPI・画面は legacy schema のモデルだけを使い、TALMOの法人表(users/employees/audit_logs)を直接読み書きしない", () => {
    const files = [...walk("src/app/api"), ...walk("src/app/(app)")].filter(
      (f) => /\.(ts|tsx)$/.test(f) && !f.includes(`${path.sep}talmo${path.sep}`)
    );
    const touching = files.filter((f) => /prisma\.(legacyEmployee|legacyAuditLog)\./.test(read(f)));
    expect(touching.length).toBeGreaterThanOrEqual(10);
    for (const f of files) {
      expect(read(f), `${f} がTALMOの法人表を直接参照しない`).not.toMatch(/prisma\.(employee|user|auditLog|company|store)\b/);
    }
    // 旧APIの従業員番号は旧データ内で一意(DBの一意制約に加え、アプリが409を返す)
    expect(read("src/app/api/employees/route.ts")).toContain("既に使われています");
    expect(read("src/app/api/employees/[id]/route.ts")).toContain("既に使われています");
  });

  it("旧管理者(legacy schema)はTALMO APIの権限を得られない。TALMOの利用者表には admin も法人なしの利用者も作れない", async () => {
    const legacyAdmin = await admin.legacyUser.create({ data: { loginId: "legacy-admin-2", name: "旧管理者", passwordHash: "x", role: "admin" } });
    await rejects(loadActor(db, legacyAdmin.id), 401); // TALMOの利用者として引けない
    await expect(
      admin.user.create({ data: { loginId: "tenant-admin", name: "x", passwordHash: "x", role: "admin", companyId: w.d.companyA.id } })
    ).rejects.toThrow(); // CHECK users_role_check
    await expect(
      admin.$executeRawUnsafe(`INSERT INTO users (id, "loginId", name, "passwordHash", role, "updatedAt") VALUES ('orphan', 'orphan-pay', 'x', 'x', 'payroll', now())`)
    ).rejects.toThrow(); // companyId は NOT NULL
  });

  it("旧従業員(legacy schema)はTALMOのrepositoryから引けず、旧従業員番号とTALMOの従業員番号は独立している", async () => {
    const legacy = await admin.legacyEmployee.create({ data: { name: "旧従業員", nameNormalized: "旧従業員", employeeNumber: "T-A001" } });
    for (const actor of [w.payA, w.payB]) {
      expect(await tenantDb(db, actor).employees.get(legacy.id)).toBeNull();
    }
    expect((await admin.legacyEmployee.findMany()).map((e) => e.id)).toEqual([legacy.id]);
  });
});
