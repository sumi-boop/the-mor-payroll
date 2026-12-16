/**
 * TALMO API のルート表。1か所で「誰が(役割)」「何を(入力検証)」「どのサービスを」を定義する。
 * 会社ID・店舗IDなど権限範囲は入力に含めず、Actor(DBから引いた本人の範囲)で決める。
 */
import { z } from "zod";
import { type Actor, type Db, HttpError, requireRole, type TalmoRole } from "./authz";
import { withTenant } from "./tenantContext";
import * as shift from "./services/shift";
import * as punch from "./services/punch";
import * as att from "./services/attendance";
import * as pay from "./services/payroll";
import * as out from "./services/outputs";

export type ApiResult =
  | { kind: "json"; data: unknown }
  | { kind: "binary"; body: Buffer; contentType: string; fileName: string };

type Ctx = { db: Db; actor: Actor; query: URLSearchParams; body: unknown };
type Route = { roles: TalmoRole[]; schema?: z.ZodType; handler: (ctx: Ctx, input: never) => Promise<ApiResult | unknown> };

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const id = z.string().min(1).max(64);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const text = z.string().max(200);

function route<S extends z.ZodType>(
  roles: TalmoRole[],
  schema: S | null,
  handler: (ctx: Ctx, input: z.infer<S>) => Promise<unknown>
): Route {
  return { roles, schema: schema ?? undefined, handler: handler as Route["handler"] };
}

const q = (ctx: Ctx, key: string) => ctx.query.get(key) ?? "";

export const ROUTES: Record<string, Route> = {
  // ---- 共通 ----
  "GET me": route(["employee", "manager", "payroll"], null, async ({ db, actor }) => {
    const user = await db.user.findUniqueOrThrow({ where: { id: actor.userId }, select: { name: true } });
    const company = await db.company.findUniqueOrThrow({ where: { id: actor.companyId }, select: { name: true } });
    return { name: user.name, role: actor.role, companyName: company.name };
  }),

  // ---- 従業員 ----
  "GET employee/periods": route(["employee", "manager"], null, ({ db, actor }) => shift.listMyPeriods(db, actor)),
  "POST employee/preferences": route(
    ["employee", "manager"],
    z.object({
      periodId: id,
      items: z.array(z.object({ date, kind: z.enum(["work", "off"]), startTime: time.nullish(), endTime: time.nullish(), note: z.string().max(100).nullish() })).min(1).max(31),
    }),
    ({ db, actor }, input) => shift.submitPreferences(db, actor, input)
  ),
  "GET employee/shifts": route(["employee", "manager"], null, ({ db, actor, query }) =>
    shift.getMyShifts(db, actor, { from: query.get("from") ?? "0000-01-01", to: query.get("to") ?? "9999-12-31" })
  ),
  "GET employee/punch": route(["employee", "manager"], null, ({ db, actor }) => punch.getPunchState(db, actor)),
  "POST employee/punch": route(
    ["employee", "manager"],
    z.object({ type: z.string().max(20), requestKey: z.string().max(64), storeId: id.optional() }),
    ({ db, actor }, input) => punch.punch(db, actor, input)
  ),
  "GET employee/corrections": route(["employee", "manager"], null, ({ db, actor }) => att.listMyCorrections(db, actor)),
  "POST employee/corrections": route(
    ["employee", "manager"],
    z.object({ storeId: id, workDate: date, reason: text, clockIn: z.string().max(16).nullish(), clockOut: z.string().max(16).nullish(), breakMinutes: z.number().int().nullish() }),
    ({ db, actor }, input) => att.submitCorrection(db, actor, input)
  ),
  "GET employee/payslips": route(["employee", "manager"], null, ({ db, actor }) => pay.listMyPayslips(db, actor)),
  "GET employee/payslip-pdf": route(["employee", "manager"], null, async ({ db, actor, query }) => ({
    kind: "binary" as const,
    ...(await out.myPayslipPdf(db, actor, query.get("id") ?? "")),
  })),

  // ---- 店長 ----
  "GET manager/stores": route(["manager"], null, ({ db, actor }) => shift.listManagerStores(db, actor)),
  "POST manager/periods": route(["manager"], z.object({ storeId: id, startDate: date, endDate: date }), ({ db, actor }, input) => shift.createPeriod(db, actor, input)),
  "GET manager/board": route(["manager"], null, ({ db, actor, query }) => shift.getStoreBoard(db, actor, query.get("periodId") ?? "")),
  "POST manager/assignments": route(
    ["manager"],
    z.object({ periodId: id, employeeId: id, date, startTime: time, endTime: time, reason: text.optional() }),
    ({ db, actor }, input) => shift.saveAssignment(db, actor, input)
  ),
  "POST manager/assignments/delete": route(["manager"], z.object({ periodId: id, employeeId: id, date, reason: text.optional() }), ({ db, actor }, input) => shift.deleteAssignment(db, actor, input)),
  "POST manager/apply-fixed": route(["manager"], z.object({ periodId: id }), ({ db, actor }, input) => shift.applyFixedShifts(db, actor, input)),
  "POST manager/publish": route(["manager"], z.object({ periodId: id }), ({ db, actor }, input) => shift.publishPeriod(db, actor, input)),
  "GET manager/changes": route(["manager"], null, ({ db, actor, query }) => shift.listChangeLogs(db, actor, query.get("periodId") ?? "")),
  "GET manager/attendance": route(["manager"], null, (ctx) =>
    att.getAttendanceBoard(ctx.db, ctx.actor, { storeId: q(ctx, "storeId"), from: q(ctx, "from"), to: q(ctx, "to") })
  ),
  "POST manager/corrections/decide": route(
    ["manager"],
    z.object({ id, decision: z.enum(["approve", "reject"]), note: text.optional() }),
    ({ db, actor }, input) => att.decideCorrection(db, actor, input)
  ),
  "POST manager/close": route(["manager"], z.object({ storeId: id, periodStart: date, periodEnd: date }), ({ db, actor }, input) => att.closeAttendance(db, actor, input)),

  // ---- 給与担当 ----
  "GET payroll/setup": route(["payroll"], null, ({ db, actor, query }) => pay.listDeductionSetup(db, actor, query.get("month") ?? "")),
  "POST payroll/pay-term": route(
    ["payroll"],
    z.object({ employeeId: id, effectiveFrom: date, payType: z.enum(["hourly", "monthly"]), hourlyWage: z.number().int().nullish(), monthlyAmount: z.number().int().nullish(), commuteAllowance: z.number().int().optional(), fixedOvertimeAmount: z.number().int().optional() }),
    ({ db, actor }, input) => pay.setPayTerm(db, actor, input)
  ),
  "GET payroll/rules": route(["payroll"], null, ({ db, actor, query }) => pay.getPayRules(db, actor, query.get("month") ?? "")),
  "POST payroll/rules": route(
    ["payroll"],
    z.object({ weekStartDay: z.number().int(), holidayRule: z.string().max(20), legalHolidayWeekday: z.number().int().nullish(), roundingMode: z.string().max(20), roundingScope: z.string().max(20) }),
    ({ db, actor }, input) => pay.setPayRule(db, actor, input)
  ),
  "POST payroll/holiday": route(["payroll"], z.object({ date, kind: z.string().max(20) }), ({ db, actor }, input) => pay.setHoliday(db, actor, input)),
  "POST payroll/overtime-input": route(
    ["payroll"],
    z.object({ employeeId: id, targetMonth: month, amount: z.number().int() }),
    ({ db, actor }, input) => pay.setOvertimeInput(db, actor, input)
  ),
  "POST payroll/deduction": route(
    ["payroll"],
    z.object({ employeeId: id, targetMonth: month, kind: z.string().max(20), state: z.string().max(20), amount: z.number().int().optional(), label: z.string().max(30).optional() }),
    ({ db, actor }, input) => pay.setDeduction(db, actor, input)
  ),
  "GET payroll/runs": route(["payroll"], null, ({ db, actor, query }) => pay.listRuns(db, actor, query.get("month") ?? "")),
  "GET payroll/run": route(["payroll"], null, ({ db, actor, query }) => pay.getRun(db, actor, query.get("id") ?? "")),
  "POST payroll/compute": route(["payroll"], z.object({ targetMonth: month, payDate: date }), ({ db, actor }, input) => pay.computeDraft(db, actor, input)),
  "POST payroll/finalize": route(["payroll"], z.object({ runId: id }), ({ db, actor }, input) => pay.finalizeRun(db, actor, input)),
  "GET payroll/transfer-list": route(["payroll"], null, ({ db, actor, query }) => out.transferList(db, actor, query.get("id") ?? "")),
  "GET payroll/transfer-csv": route(["payroll"], null, async ({ db, actor, query }) => ({ kind: "binary" as const, ...(await out.transferCsv(db, actor, query.get("id") ?? "")) })),
  "GET payroll/payslip-zip": route(["payroll"], null, async ({ db, actor, query }) => ({ kind: "binary" as const, ...(await out.payslipZip(db, actor, query.get("id") ?? "")) })),
  "GET payroll/payslip-pdf": route(["payroll"], null, async ({ db, actor, query }) => ({ kind: "binary" as const, ...(await out.payslipPdfByLine(db, actor, query.get("id") ?? "")) })),
};

export async function dispatch(
  db: Db,
  actor: Actor,
  method: string,
  path: string,
  query: URLSearchParams,
  rawBody: unknown
): Promise<ApiResult> {
  const r = ROUTES[`${method} ${path}`];
  if (!r) throw new HttpError(404, "見つかりません");
  requireRole(actor, ...r.roles);
  let input: unknown = undefined;
  if (r.schema) {
    const parsed = r.schema.safeParse(rawBody);
    if (!parsed.success) throw new HttpError(400, "入力内容が正しくありません");
    input = parsed.data;
  }
  // リクエスト全体を、Actor(DBから引いた本人の法人)の検証済みコンテキストの1トランザクションで実行する。URL・bodyの法人IDは使わない
  const result = await withTenant(db, actor, (tx) => r.handler({ db: tx, actor, query, body: rawBody }, input as never));
  if (result && typeof result === "object" && (result as { kind?: string }).kind === "binary") return result as ApiResult;
  return { kind: "json", data: result };
}
