/**
 * 店長への「給与管理」の明示付与(user_payroll_access)。実DB(talmo_app・RLS有効)で、付与の経路・拒否・範囲を確認する。
 * 法人A: mgr1(本店の店長)・mgr2(駅前店の店長)・payA(給与担当) / 法人B: mgrB・payB。付与は管理ロール(testPrisma)だけが行う。
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { db, freshWorld, workShift, MONTH, PAY_DATE, type World, admin, disconnectAll } from "./fixture";
import { rawClient } from "../testDb";
import { HttpError, findPayrollAccess, hasPayrollAccess, loadActor, type Actor } from "@/lib/talmo/authz";
import { dispatch, requiresStepUp, ROUTES } from "@/lib/talmo/api";
import { requiresTwoFactor } from "@/lib/auth/twoFactorPolicy";
import { resetRateLimits } from "@/lib/talmo/rateLimit";
import { withTenant } from "@/lib/talmo/tenantContext";
import * as pay from "@/lib/talmo/services/payroll";
import * as att from "@/lib/talmo/services/attendance";

let w: World;
beforeEach(async () => {
  w = await freshWorld();
  resetRateLimits();
});
afterAll(async () => {
  await disconnectAll();
});

const call = (actor: Actor, method: "GET" | "POST", path: string, body?: unknown, query = "") => dispatch(db, actor, method, path, new URLSearchParams(query), body);
const denied = async (p: Promise<unknown>, status = 403) => {
  const e = await p.then(() => null, (x) => x);
  expect(e, "拒否されるはず").toBeInstanceOf(HttpError);
  expect((e as HttpError).status).toBe(status);
};
const grant = (userId: string, companyId: string) => admin.$executeRaw`INSERT INTO public.user_payroll_access ("userId", "companyId", reason) VALUES (${userId}, ${companyId}, 'test-approval')`;
const revoke = (userId: string) => admin.$executeRaw`DELETE FROM public.user_payroll_access WHERE "userId" = ${userId}`;
const version = async (userId: string) => (await admin.user.findUniqueOrThrow({ where: { id: userId }, select: { sessionVersion: true } })).sessionVersion;
const reload = (userId: string) => loadActor(db, userId);

/** 支払い対象を用意して(給与担当が入力)、勤務を締める(店長が自店舗で) */
async function setup() {
  const term = (employeeId: string, t: object) => pay.setPayTerm(db, w.payA, { employeeId, effectiveFrom: "2026-04-01", ...t } as Parameters<typeof pay.setPayTerm>[2]);
  await term(w.d.emp1.id, { payType: "hourly", hourlyWage: 1200 });
  await term(w.d.emp2.id, { payType: "hourly", hourlyWage: 1100 });
  await term(w.d.emp3.id, { payType: "monthly", monthlyAmount: 250000 });
  await term(w.d.emp4.id, { payType: "hourly", hourlyWage: 1000 });
  const emps = await admin.employee.findMany({ where: { companyId: w.d.companyA.id } });
  for (const e of emps) {
    const kinds = ["incomeTax", "residentTax", ...(e.socialInsurance ? ["health", "pension"] : []), ...(e.employmentInsurance ? ["employment"] : [])];
    for (const kind of kinds) await pay.setDeduction(db, w.payA, { employeeId: e.id, targetMonth: MONTH, kind, state: "confirmed_zero" });
  }
  await workShift(w.emp4, w.d.store1.id, "2026-12-02", "13:00", "18:00");
  await att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
}

// 給与ワークスペースのAPI(GET)。呼べる=200系、呼べない=403
const WORKSPACE_GETS = ["payroll/setup", "payroll/rules", "payroll/runs", "payroll/private-profiles"];

describe("既定(付与なし)", () => {
  it("店長は付与なしで、給与のAPIもサービスも直接呼べない(別の店長・従業員も同じ)", async () => {
    expect((await reload(w.d.users.mgr1.id)).payrollAccess).toBe(false);
    for (const actor of [w.mgr1, w.mgr2, w.emp1]) {
      for (const p of WORKSPACE_GETS) await denied(call(actor, "GET", p, undefined, `month=${MONTH}`));
      await denied(call(actor, "POST", "payroll/compute", { targetMonth: MONTH, payDate: PAY_DATE }));
      await denied(pay.computeDraft(db, actor, { targetMonth: MONTH, payDate: PAY_DATE }));
    }
    // 付与のフラグだけを立てたActor(偽造)でも、役割が店長でなければ通らない
    expect(hasPayrollAccess({ role: "employee", payrollAccess: true })).toBe(false);
    expect(hasPayrollAccess({ role: "manager", payrollAccess: false })).toBe(false);
    expect(hasPayrollAccess({ role: "payroll", payrollAccess: false })).toBe(true);
  });

  it("給与のAPIはすべて、付与の印か従来どおりの給与担当専用のどちらか(契約・課金・通知の管理は付与で開かない)", () => {
    const granted = Object.entries(ROUTES).filter(([, r]) => r.payrollGrant).map(([k]) => k);
    expect(granted.length).toBeGreaterThan(10);
    expect(granted.every((k) => /^(GET|POST) payroll\//.test(k))).toBe(true);
    for (const [k, r] of Object.entries(ROUTES)) if (/^(GET|POST) (notification-admin|billing)\//.test(k)) expect(r.payrollGrant, k).toBeFalsy();
  });
});

describe("付与あり", () => {
  it("付与の判定は現在の sessionVersion に結びつき、付与前のセッションは新しい権限を得られない", async () => {
    await setup();
    const uid = w.d.users.mgr1.id;
    const old = await version(uid);
    await grant(uid, w.d.companyA.id);
    expect(await findPayrollAccess(db, uid, old)).toBe(false);
    expect(await findPayrollAccess(db, uid, old + 1)).toBe(true);
    await expect(loadActor(db, uid, old)).rejects.toMatchObject({ status: 401 });
    expect((await loadActor(db, uid, old + 1)).payrollAccess).toBe(true);
  });

  it("付与された店長は、自分のセッションで給与の入力・計算・確定・出力・個人情報を使え、役割と担当店舗は変わらない", async () => {
    await setup();
    const before = await version(w.d.users.mgr1.id);
    await grant(w.d.users.mgr1.id, w.d.companyA.id);
    // セッション失効(sessionVersion)と監査ログ
    expect(await version(w.d.users.mgr1.id)).toBe(before + 1);
    expect(await admin.auditLog.count({ where: { userId: null, targetId: w.d.users.mgr1.id, action: "manager_payroll_access_granted", detail: { contains: "source=db_admin" } } })).toBe(1);

    const m = await reload(w.d.users.mgr1.id);
    expect(m).toMatchObject({ role: "manager", payrollAccess: true, managedStoreIds: [w.d.store1.id] });
    for (const p of WORKSPACE_GETS) await call(m, "GET", p, undefined, `month=${MONTH}`);

    const run = (await call(m, "POST", "payroll/compute", { targetMonth: MONTH, payDate: PAY_DATE })) as { data: { id: string } } | { id: string };
    const runId = ("data" in run ? run.data : run).id;
    await call(m, "POST", "payroll/finalize", { runId });
    // 振込一覧(確定時の暗号化口座スナップショット=RLSで給与担当と同じ範囲)・明細・年末調整CSV
    const tl = (await call(m, "GET", "payroll/transfer-list", undefined, `id=${runId}`)) as { data: { count: number } };
    expect(tl.data.count).toBeGreaterThan(0);
    const csv = await call(m, "GET", "payroll/transfer-csv", undefined, `id=${runId}`);
    expect(csv.kind).toBe("binary");
    const lines = await admin.payrollRunLine.findMany({ where: { runId } });
    const pdf = await call(m, "GET", "payroll/payslip-pdf", undefined, `id=${lines[0].id}`);
    expect(pdf.kind).toBe("binary");
    const profiles = (await call(m, "GET", "payroll/private-profiles")) as { data: { employees: unknown[] } };
    expect(profiles.data.employees.length).toBeGreaterThan(0);
    const exp = await call(m, "POST", "payroll/private-profiles/export", { employeeIds: [w.d.emp3.id] });
    expect(exp.kind).toBe("binary");
    // 監査の操作者は本人のまま(別の利用者にならない)
    expect(await admin.auditLog.count({ where: { userId: w.d.users.mgr1.id, action: "payroll_finalize" } })).toBe(1);
  });

  it("DB側(RLS)でも、付与された店長だけが他人の個人情報・振込先を読める。付与のない店長・従業員は0行", async () => {
    await setup();
    const run = (await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE })) as { id: string };
    await pay.finalizeRun(db, w.payA, { runId: run.id });
    const readable = (actor: Actor) =>
      withTenant(db, actor, async (tx) => ({ profiles: await tx.employeePrivateProfile.count(), snaps: await tx.payrollLineBankSnapshot.count() }));
    expect((await readable(w.payA)).snaps).toBeGreaterThan(0);
    expect(await readable(w.mgr2)).toEqual({ profiles: 0, snaps: 0 });
    expect(await readable(w.emp3)).toEqual({ profiles: 1, snaps: 0 }); // 本人の行だけ
    await grant(w.d.users.mgr2.id, w.d.companyA.id);
    const g = await readable(await reload(w.d.users.mgr2.id));
    expect(g.profiles).toBe((await readable(w.payA)).profiles);
    expect(g.snaps).toBe((await readable(w.payA)).snaps);
    // 付与のない店長(mgr1)は引き続き0行、別法人の給与担当は自法人の分だけ
    expect(await readable(w.mgr1)).toEqual({ profiles: 0, snaps: 0 });
    expect((await readable(w.payB)).snaps).toBe(0);
  });

  it("付与の範囲外は広がらない: 店舗の変更は担当店舗のまま・契約/課金・通知の管理・他の店長向けは拒否", async () => {
    await grant(w.d.users.mgr1.id, w.d.companyA.id);
    const m = await reload(w.d.users.mgr1.id);
    // 担当外の店舗(駅前店)は店長としても拒否
    await denied(call(m, "GET", "staffing/requirements", undefined, `storeId=${w.d.store2.id}`));
    await call(m, "GET", "staffing/requirements", undefined, `storeId=${w.d.store1.id}`);
    await denied(call(m, "GET", "punch-display/sessions", undefined, `storeId=${w.d.store2.id}`));
    await denied(call(m, "POST", "manager/close", { storeId: w.d.store2.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" }));
    // 給与担当の他の操作(通知の管理・契約/課金)は開かない
    await denied(call(m, "GET", "notification-admin/overview"));
    for (const [k, r] of Object.entries(ROUTES)) if (/billing/.test(k)) expect(r.roles).not.toContain("manager");
    // 一覧系は担当店舗のままで、給与担当のように全店舗にならない
    const stores = (await call(m, "GET", "staffing/stores")) as { data: { stores?: { id: string }[] } | { id: string }[] };
    const list = Array.isArray(stores.data) ? stores.data : stores.data.stores ?? [];
    expect(list.map((s) => s.id)).toEqual([w.d.store1.id]);
  });

  it("別法人には届かない: 別法人の従業員・給与は見えず、別法人の利用者への付与はできない", async () => {
    await grant(w.d.users.mgr1.id, w.d.companyA.id);
    const m = await reload(w.d.users.mgr1.id);
    await denied(call(m, "POST", "payroll/pay-term", { employeeId: w.d.empB.id, effectiveFrom: "2026-04-01", payType: "hourly", hourlyWage: 1000 }), 404);
    const runB = (await pay.computeDraft(db, w.payB, { targetMonth: MONTH, payDate: PAY_DATE })) as { id: string };
    await denied(call(m, "GET", "payroll/run", undefined, `id=${runB.id}`), 404);
    // 法人の食い違う付与(利用者は法人A・行は法人B)は複合外部キーで拒否
    await expect(grant(w.d.users.mgr2.id, w.d.companyB.id)).rejects.toThrow();
  });
});

describe("付与・取消の経路", () => {
  it("アプリ(talmo_app)・バッチ(talmo_batch)は付与も取消も読取もできない(自己付与の経路がない)", async () => {
    for (const role of ["app", "batch"] as const) {
      const c = await rawClient(role);
      try {
        await expect(c.query(`INSERT INTO public.user_payroll_access ("userId","companyId",reason) VALUES ($1,$2,'x')`, [w.d.users.mgr1.id, w.d.companyA.id])).rejects.toThrow(/permission denied/);
        await expect(c.query(`SELECT * FROM public.user_payroll_access`)).rejects.toThrow(/permission denied/);
        await expect(c.query(`DELETE FROM public.user_payroll_access`)).rejects.toThrow(/permission denied/);
      } finally {
        await c.end();
      }
    }
    // 付与は無いまま
    expect((await reload(w.d.users.mgr1.id)).payrollAccess).toBe(false);
  });

  it("付与できるのは有効な店長だけ。更新はできず、取消で失効する", async () => {
    await expect(grant(w.d.users.payA.id, w.d.companyA.id)).rejects.toThrow(/active manager/);
    await expect(grant(w.d.users.uEmp1.id, w.d.companyA.id)).rejects.toThrow(/active manager/);
    await admin.user.update({ where: { id: w.d.users.mgr2.id }, data: { isActive: false } });
    await expect(grant(w.d.users.mgr2.id, w.d.companyA.id)).rejects.toThrow(/active manager/);
    await admin.user.update({ where: { id: w.d.users.mgr2.id }, data: { isActive: true } });

    await grant(w.d.users.mgr1.id, w.d.companyA.id);
    await expect(admin.$executeRaw`UPDATE public.user_payroll_access SET reason = 'other' WHERE "userId" = ${w.d.users.mgr1.id}`).rejects.toThrow(/cannot be changed/);
    const v = await version(w.d.users.mgr1.id);
    await revoke(w.d.users.mgr1.id);
    expect(await version(w.d.users.mgr1.id)).toBe(v + 1);
    expect(await admin.auditLog.count({ where: { userId: null, targetId: w.d.users.mgr1.id, action: "manager_payroll_access_revoked", detail: { contains: "source=db_admin" } } })).toBe(1);
    const m = await reload(w.d.users.mgr1.id);
    expect(m.payrollAccess).toBe(false);
    await denied(call(m, "GET", "payroll/rules", undefined, `month=${MONTH}`));
  });

  it("店長でなくなる・無効化されると付与は消え、店長に戻っても復活しない", async () => {
    await grant(w.d.users.mgr1.id, w.d.companyA.id);
    await admin.user.update({ where: { id: w.d.users.mgr1.id }, data: { role: "employee" } });
    expect(await admin.$queryRaw`SELECT 1 FROM public.user_payroll_access WHERE "userId" = ${w.d.users.mgr1.id}`).toHaveLength(0);
    await admin.user.update({ where: { id: w.d.users.mgr1.id }, data: { role: "manager" } });
    expect((await reload(w.d.users.mgr1.id)).payrollAccess).toBe(false);

    await grant(w.d.users.mgr2.id, w.d.companyA.id);
    await admin.user.update({ where: { id: w.d.users.mgr2.id }, data: { isActive: false } });
    await admin.user.update({ where: { id: w.d.users.mgr2.id }, data: { isActive: true } });
    expect((await reload(w.d.users.mgr2.id)).payrollAccess).toBe(false);
  });

  it("2FA・step-upは変わらない: 店長は2FA必須、確定・口座CSVは付与後もstep-up必須", () => {
    expect(requiresTwoFactor("manager")).toBe(true);
    expect(requiresStepUp("POST", "payroll/finalize")).toBe(true);
    expect(requiresStepUp("GET", "payroll/transfer-csv")).toBe(true);
    expect(requiresStepUp("POST", "payroll/private-profiles/export-with-bank")).toBe(true);
  });
});
