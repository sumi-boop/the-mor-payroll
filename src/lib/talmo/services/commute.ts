import type { CommuteRequest } from "@prisma/client";
import { z } from "zod";
import {
  type Db, HttpError, assertEmployeeInStore, assertStoreManager,
  auditLog, requireEmployeeId, requireRole, scoped, serializeOn,
} from "../authz";
import { isValidDate } from "../time";

export const MAX_COMMUTE_ALLOWANCE = 10_000_000;

const scope = { storeId: z.string().min(1).max(64), effectiveFrom: z.string().refine(isValidDate) };
const fare = {
  fromStation: z.string().trim().min(1).max(60),
  toStation: z.string().trim().min(1).max(60),
  amount: z.number().int().min(1).max(MAX_COMMUTE_ALLOWANCE),
};
export const commuteInput = z.discriminatedUnion("mode", [
  z.strictObject({ ...scope, ...fare, mode: z.literal("daily") }),
  z.strictObject({ ...scope, ...fare, mode: z.literal("monthly") }),
  z.strictObject({ ...scope, mode: z.literal("none") }),
]);

const selectRequest = {
  id: true, storeId: true, effectiveFrom: true, mode: true, fromStation: true,
  toStation: true, amount: true, status: true, createdAt: true,
} as const;

const lockEmployeeStore = (db: Db, companyId: string, employeeId: string, storeId: string) =>
  serializeOn(db, `commute-request:${companyId}:${employeeId}:${storeId}`);

// 申請の承認・法定休日の指定と給与確定が重なるときは、どちらかを先に完了させる。
export const lockPayrollInputs = (db: Db, companyId: string) =>
  serializeOn(db, `commute-payroll:${companyId}`);
export const lockCommutePayroll = lockPayrollInputs;

export const listMyCommutes = scoped(async (db, actor) => {
  const employeeId = requireEmployeeId(actor);
  const stores = await db.employeeStore.findMany({
    where: { companyId: actor.companyId, employeeId },
    select: { store: { select: { id: true, name: true } } },
    orderBy: { store: { name: "asc" } },
  });
  const requests = await db.commuteRequest.findMany({
    where: { companyId: actor.companyId, employeeId },
    select: { ...selectRequest, store: { select: { name: true } } },
    orderBy: [{ effectiveFrom: "desc" }, { createdAt: "desc" }],
  });
  return { stores: stores.map(({ store }) => store), requests };
});

export const requestCommute = scoped(async (db, actor, input: z.infer<typeof commuteInput>) => {
  const employeeId = requireEmployeeId(actor);
  const { companyId } = actor;
  const { storeId, effectiveFrom } = input;
  const where = { companyId, employeeId, storeId };
  if (input.mode === "monthly" && !effectiveFrom.endsWith("-01")) {
    throw new HttpError(400, "定期代の適用開始日は月の初日を選んでください");
  }
  await lockEmployeeStore(db, companyId, employeeId, storeId);
  if (input.mode === "none") {
    const approved = await db.commuteRequest.findFirst({ where: { ...where, status: "approved" }, select: { id: true } });
    if (!approved) throw new HttpError(403, "この店舗に承認済みの通勤手当はありません");
  } else {
    await assertEmployeeInStore(db, companyId, employeeId, storeId);
  }
  const data = input.mode === "none"
    ? { mode: input.mode, fromStation: null, toStation: null, amount: 0 }
    : { mode: input.mode, fromStation: input.fromStation, toStation: input.toStation, amount: input.amount };
  const pending = await db.commuteRequest.findFirst({ where: { ...where, status: "pending" }, select: selectRequest });
  if (pending) {
    const same = pending.effectiveFrom === effectiveFrom && pending.mode === data.mode &&
      pending.fromStation === data.fromStation && pending.toStation === data.toStation && pending.amount === data.amount;
    if (same) return pending;
    throw new HttpError(409, "この店舗の申請は承認待ちです。変更するには先に取り消してください");
  }
  const result = await db.commuteRequest.create({ data: { ...where, effectiveFrom, ...data }, select: selectRequest });
  await auditLog(db, actor, "commute_requested", "CommuteRequest", result.id);
  return result;
});

export const cancelCommute = scoped(async (db, actor, id: string) => {
  const employeeId = requireEmployeeId(actor);
  const where = { id, companyId: actor.companyId, employeeId };
  const request = await db.commuteRequest.findFirst({ where, select: { storeId: true } });
  if (!request) throw new HttpError(404, "通勤手当の申請が見つかりません");
  await lockEmployeeStore(db, actor.companyId, employeeId, request.storeId);
  const changed = await db.commuteRequest.updateMany({
    where: { ...where, status: "pending" },
    data: { status: "canceled", decidedAt: new Date(), decidedById: actor.userId },
  });
  if (!changed.count) throw new HttpError(409, "この申請は既に処理されています");
  await auditLog(db, actor, "commute_canceled", "CommuteRequest", id);
  return { id, status: "canceled" };
});

export const listCommuteApprovals = scoped(async (db, actor, storeId: string | null) => {
  requireRole(actor, "manager", "payroll");
  if (actor.role === "manager") assertStoreManager(actor, storeId ?? "");
  return db.commuteRequest.findMany({
    where: { companyId: actor.companyId, status: "pending", ...(storeId ? { storeId } : {}) },
    select: { ...selectRequest, store: { select: { name: true } }, employee: { select: { name: true } } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
});

async function approveRoute(db: Db, request: CommuteRequest) {
  const { companyId, employeeId, storeId, effectiveFrom, mode } = request;
  const where = { companyId, employeeId, storeId, status: "approved" };
  if (mode !== "none") await assertEmployeeInStore(db, companyId, employeeId, storeId);
  if (!effectiveFrom.endsWith("-01")) {
    const prior = await db.commuteRequest.findFirst({
      where: { ...where, effectiveFrom: { lte: effectiveFrom } },
      orderBy: { effectiveFrom: "desc" }, select: { mode: true },
    });
    if (prior?.mode === "monthly") throw new HttpError(409, "定期代からの変更は月の初日を適用開始日にしてください");
  }
  if (mode === "monthly") {
    const next = await db.commuteRequest.findFirst({
      where: { ...where, effectiveFrom: { gt: effectiveFrom } },
      orderBy: { effectiveFrom: "asc" }, select: { effectiveFrom: true },
    });
    if (next && !next.effectiveFrom.endsWith("-01")) {
      throw new HttpError(409, "月の途中に承認済みの変更があります。定期代の開始月を確認してください");
    }
  }
  await db.commuteRequest.updateMany({ where: { ...where, effectiveFrom }, data: { status: "superseded" } });
}

export const decideCommute = scoped(async (db, actor, input: { id: string; approved: boolean }) => {
  requireRole(actor, "manager", "payroll");
  const where = { id: input.id, companyId: actor.companyId };
  const found = await db.commuteRequest.findFirst({ where, select: { employeeId: true, storeId: true } });
  if (!found) throw new HttpError(404, "通勤手当の申請が見つかりません");
  if (actor.role === "manager") assertStoreManager(actor, found.storeId);
  if (input.approved && actor.employeeId === found.employeeId) throw new HttpError(403, "自分の通勤手当は別の管理者に承認を依頼してください");
  if (input.approved) await lockPayrollInputs(db, actor.companyId);
  await lockEmployeeStore(db, actor.companyId, found.employeeId, found.storeId);
  const request = await db.commuteRequest.findFirst({ where: { ...where, status: "pending" } });
  if (!request) throw new HttpError(409, "この申請は既に処理されています");
  if (input.approved) await approveRoute(db, request);
  const status = input.approved ? "approved" : "rejected";
  await db.commuteRequest.update({
    where: { id: request.id },
    data: { status, decidedAt: new Date(), decidedById: actor.userId },
  });
  await auditLog(db, actor, `commute_${status}`, "CommuteRequest", request.id);
  return { id: request.id, status };
});

type ApprovedRoute = Pick<CommuteRequest, "storeId" | "effectiveFrom" | "mode" | "amount">;

export async function loadApprovedCommutes(db: Db, companyId: string, employeeIds: string[], through: string) {
  const rows = await db.commuteRequest.findMany({
    where: { companyId, employeeId: { in: employeeIds }, effectiveFrom: { lte: through }, status: "approved" },
    select: { employeeId: true, storeId: true, effectiveFrom: true, mode: true, amount: true },
    orderBy: { effectiveFrom: "desc" },
  });
  const byEmployee = new Map<string, ApprovedRoute[]>();
  for (const row of rows) {
    const list = byEmployee.get(row.employeeId) ?? [];
    list.push(row);
    byEmployee.set(row.employeeId, list);
  }
  return byEmployee;
}

/** 適用開始日が新しい順の承認済み設定から、同じ店舗・同日の勤務を1日として集計する。 */
export function calculateCommute(
  routes: ApprovedRoute[],
  work: { storeId: string; workDate: string; workMinutes: number }[],
  first: string,
  last: string
) {
  const monthly = new Map<string, number>();
  for (const storeId of new Set(routes.map((route) => route.storeId))) {
    const route = routes.find((r) => r.storeId === storeId && r.effectiveFrom <= first);
    if (route?.mode === "monthly") monthly.set(storeId, route.amount);
  }
  let amount = [...monthly.values()].reduce((sum, fare) => sum + fare, 0);
  const counted = new Set<string>();
  for (const day of work) {
    if (day.workMinutes <= 0 || day.workDate < first || day.workDate > last || monthly.has(day.storeId)) continue;
    const key = `${day.storeId}:${day.workDate}`;
    if (counted.has(key)) continue;
    counted.add(key);
    const route = routes.find((r) => r.storeId === day.storeId && r.effectiveFrom <= day.workDate);
    if (route?.mode === "daily") amount += route.amount;
  }
  return amount;
}
