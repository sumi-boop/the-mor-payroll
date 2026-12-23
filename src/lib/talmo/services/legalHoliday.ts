import { z } from "zod";
import { type Actor, type Db, HttpError, assertEmployeeInStore, assertStoreManager, auditLog, requireRole, scoped } from "../authz";
import { addDays, daysBetween, isValidDate, jstDateOf, parseJst } from "../time";

/** 一覧で読める日数の上限。シフト期間(最大31日)とその前後の週(各6日)を含める大きさ */
export const MAX_LEGAL_HOLIDAY_RANGE_DAYS = 62;
import { tenantDb } from "../tenant";
import { lockPayrollInputs } from "./commute";

const day = z.string().refine(isValidDate);
export const legalHolidaySetInput = z.object({ storeId: z.string().min(1).max(64), employeeId: z.string().min(1).max(64), date: day, legal: z.boolean(),
  /** シフト表の空きの行からの指定: その日(JST 0:00〜24:00)に勤務が重なる人には指定しない。省略した従来の指定は変わらない */
  requireEmptyDay: z.boolean().optional(),
});

/** 指定は本人の主所属店舗の店長か給与担当だけが変えられる(応援先の店長が主所属店の指定を上書きしない) */
function canEditEmployee(actor: Actor, primaryStoreIds: string[]) {
  return actor.role === "payroll" || primaryStoreIds.some((id) => actor.managedStoreIds.includes(id));
}

/** 店舗の在籍スタッフ(在籍中のみ)と、期間内の従業員ごとの法定休日 */
export const listLegalHolidays = scoped(async (db: Db, actor: Actor, input: { storeId: string; from: string; to: string }) => {
  requireRole(actor, "manager", "payroll");
  if (actor.role === "manager") assertStoreManager(actor, input.storeId);
  if (!isValidDate(input.from) || !isValidDate(input.to) || input.from > input.to) throw new HttpError(400, "期間が正しくありません");
  if (daysBetween(input.from, input.to) + 1 > MAX_LEGAL_HOLIDAY_RANGE_DAYS) throw new HttpError(400, `期間は${MAX_LEGAL_HOLIDAY_RANGE_DAYS}日以内にしてください`);
  const { companyId } = actor;
  const members = await db.employeeStore.findMany({
    where: { companyId, storeId: input.storeId, employee: { companyId, status: "active" } },
    select: { employeeId: true, employee: { select: { name: true, stores: { where: { companyId, kind: "primary" }, select: { storeId: true } } } } },
  });
  const ids = members.map((m) => m.employeeId);
  const rows = await db.employeeLegalHoliday.findMany({
    where: { companyId, employeeId: { in: ids }, date: { gte: input.from, lte: input.to } },
    select: { employeeId: true, date: true },
    orderBy: [{ employeeId: "asc" }, { date: "asc" }],
  });
  const rule = await db.payRule.findUnique({ where: { companyId }, select: { holidayRule: true } });
  return {
    /** 給与計算ルールが「従業員ごとにシフトで指定」のときだけ給与に反映される */
    payrollApplies: rule?.holidayRule === "employee",
    members: members.map((m) => ({ employeeId: m.employeeId, canEdit: canEditEmployee(actor, m.employee.stores.map((s) => s.storeId)) })),
    dates: rows,
  };
});

/** 従業員ごと・日付ごとの法定休日を指定/取り消す。同じ指定の再送は何もしない */
export const setLegalHoliday = scoped(async (db: Db, actor: Actor, input: z.infer<typeof legalHolidaySetInput>) => {
  requireRole(actor, "manager", "payroll");
  if (actor.role === "manager") assertStoreManager(actor, input.storeId);
  const { companyId } = actor;
  const { employeeId, date } = input;
  await assertEmployeeInStore(db, companyId, employeeId, input.storeId);
  const emp = await tenantDb(db, actor).employees.statusWithPrimaryStores(employeeId);
  if (!emp || emp.status !== "active") throw new HttpError(403, "在籍中のスタッフだけ指定できます");
  if (!canEditEmployee(actor, emp.stores.map((s) => s.storeId))) {
    throw new HttpError(403, "他店舗が主な所属のスタッフです。主な所属店舗の店長か給与担当が指定してください");
  }
  // 給与の確定・他の指定と同時に実行されても、どちらかを先に完了させる
  await lockPayrollInputs(db, companyId);
  const where = { companyId, employeeId, date };
  if (input.legal) {
    if (!(await db.employeeLegalHoliday.findFirst({ where, select: { id: true } }))) {
      if (input.requireEmptyDay) {
        // 日またぎ・他店舗の勤務も含めて確認する(他店舗の内容は伏せ、同じ文言で断る)。ロックの後に読むので、同時の自動配置とも重ならない
        const busy = await db.shiftAssignment.findFirst({
          where: { companyId, employeeId, startAt: { lt: parseJst(addDays(date, 1), "00:00") }, endAt: { gt: parseJst(date, "00:00") } },
          select: { id: true },
        });
        if (busy) throw new HttpError(409, "この日は勤務が入っているため指定できません。勤務を外してから指定してください");
      }
      const row = await db.employeeLegalHoliday.create({ data: { ...where, createdById: actor.userId }, select: { id: true } });
      await auditLog(db, actor, "legal_holiday_set", "EmployeeLegalHoliday", row.id, `employee=${employeeId} date=${date}`);
    }
  } else {
    const removed = await db.employeeLegalHoliday.findFirst({ where, select: { id: true } });
    if (removed) {
      await db.employeeLegalHoliday.deleteMany({ where: { id: removed.id } });
      await auditLog(db, actor, "legal_holiday_clear", "EmployeeLegalHoliday", removed.id, `employee=${employeeId} date=${date}`);
    }
  }
  return { employeeId, date, legal: input.legal };
});

/** 自動配置が避ける指定済みの日。給与ルールが「従業員ごと」のときだけ有効で、他の方式では何も避けない */
export type DesignatedDays = { has: (employeeId: string, date: string) => boolean; hits: (employeeId: string, startAt: Date, endAt: Date) => boolean };

/**
 * 指定の変更と同時に自動配置しても重ならないよう、給与の入力ロックの後で読む(ロックは法人で1回。他のロックは先に取っておく)。
 * 日またぎを考えて範囲の前後1日を含め、1回の問い合わせで読む。
 */
export async function loadDesignatedDays(db: Db, companyId: string, range: { from: string; to: string }, employeeIds?: string[]): Promise<DesignatedDays> {
  await lockPayrollInputs(db, companyId);
  const rule = await db.payRule.findUnique({ where: { companyId }, select: { holidayRule: true } });
  const marked = new Set<string>();
  if (rule?.holidayRule === "employee" && (!employeeIds || employeeIds.length > 0)) {
    const rows = await db.employeeLegalHoliday.findMany({
      where: { companyId, date: { gte: addDays(range.from, -1), lte: addDays(range.to, 1) }, ...(employeeIds ? { employeeId: { in: employeeIds } } : {}) },
      select: { employeeId: true, date: true },
    });
    for (const r of rows) marked.add(`${r.employeeId}|${r.date}`);
  }
  return {
    has: (employeeId, date) => marked.has(`${employeeId}|${date}`),
    hits(employeeId, startAt, endAt) {
      if (marked.size === 0) return false;
      const last = jstDateOf(new Date(Math.max(startAt.getTime(), endAt.getTime() - 1)));
      for (let d = jstDateOf(startAt); d <= last; d = addDays(d, 1)) if (marked.has(`${employeeId}|${d}`)) return true;
      return false;
    },
  };
}
