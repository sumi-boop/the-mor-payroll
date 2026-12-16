/**
 * 法人条件付きアクセス層(Phase A)。
 *
 * - 呼び出しには必ず Actor(DBから引いた本人の範囲)か TenantContext が要る。法人IDが空なら拒否する。
 * - ここの全メソッドは `companyId` を条件に含める。呼び出し側は任意のwhereを渡せない(固定の問い合わせだけ)ので、
 *   法人条件を外す・上書きすることができない。
 * - 法人IDはURL・query・bodyから受け取らない。Actor.companyId だけが入口。
 * - 法人を直接持たないテーブル(Shift*、TimeEvent、Attendance* など)は、親の Store / PayrollRun 経由で法人を限定する。
 *   各テーブルへの companyId 直接付与は Phase B(docs/COMMERCIAL_TENANT_BOUNDARY_PHASE_A.md)。
 */
import type { Prisma } from "@prisma/client";
import { type Actor, type Db, HttpError, assertEmployeeInStore } from "./authz";

export type TenantContext = Readonly<{ companyId: string; userId?: string }>;

/** 法人が確定していないものは通さない(旧単一テナントの companyId=null はここで弾く) */
export function tenantOf(who: Pick<Actor, "companyId"> | TenantContext): TenantContext {
  const companyId = (who as { companyId?: unknown } | null | undefined)?.companyId;
  if (typeof companyId !== "string" || companyId.length === 0) {
    throw new HttpError(403, "この操作を行う権限がありません");
  }
  return { companyId, userId: (who as TenantContext).userId };
}

const LINE_ORDER: Prisma.PayrollRunLineOrderByWithRelationInput[] = [{ employeeNumber: "asc" }, { employeeName: "asc" }];

export function tenantDb(db: Db, who: Pick<Actor, "companyId"> | TenantContext) {
  const { companyId } = tenantOf(who);

  return {
    companyId,

    employees: {
      /** 自法人の従業員1件。別法人・存在しない場合はどちらも null */
      get: (id: string) => db.employee.findFirst({ where: { id, companyId } }),
      /** 氏名の引き当て用(自法人の従業員だけ) */
      names: (ids: string[]) =>
        db.employee.findMany({ where: { companyId, id: { in: ids } }, select: { id: true, name: true } }),
      /** 給与の入力・計算対象(在籍中)。控除・給与条件・月次入力を月で絞って付ける */
      activeForPay: (targetMonth: string) =>
        db.employee.findMany({
          where: { companyId, status: "active" },
          include: {
            payTerms: { orderBy: { effectiveFrom: "asc" } },
            deductionDecisions: { where: { targetMonth } },
            overtimeInputs: { where: { targetMonth } },
          },
          orderBy: [{ employeeNumber: "asc" }, { name: "asc" }],
        }),
    },

    stores: {
      get: (id: string) => db.store.findFirst({ where: { id, companyId } }),
      listByIds: (ids: string[]) => db.store.findMany({ where: { companyId, id: { in: ids } }, orderBy: { name: "asc" } }),
    },

    shiftPeriods: {
      /** 自法人の店舗のシフト期間(店舗つき) */
      get: (id: string) => db.shiftPeriod.findFirst({ where: { id, store: { companyId } }, include: { store: true } }),
    },

    attendanceCorrections: {
      get: (id: string) => db.attendanceCorrection.findFirst({ where: { id, store: { companyId } } }),
    },

    payrollRuns: {
      /** 画面用: 明細つきの給与期間 */
      getWithLines: (id: string) =>
        db.payrollRun.findFirst({ where: { id, companyId }, include: { lines: { orderBy: LINE_ORDER } } }),
      /** 帳票用: 確定判定のため会社名も付ける */
      getForOutput: (id: string) =>
        db.payrollRun.findFirst({
          where: { id, companyId },
          include: { lines: { orderBy: LINE_ORDER }, company: { select: { name: true } } },
        }),
      list: (targetMonth: string) =>
        db.payrollRun.findMany({ where: { companyId, targetMonth }, orderBy: { version: "asc" }, include: { lines: true } }),
      latestFinalized: (targetMonth: string) =>
        db.payrollRun.findFirst({
          where: { companyId, targetMonth, status: "finalized" },
          orderBy: { version: "desc" },
          include: { lines: true },
        }),
    },

    payrollRunLines: {
      /** 確定済みの明細1行(PDF用)。employeeId を渡すと本人の明細だけ */
      getFinalized: (lineId: string, opts: { employeeId?: string } = {}) =>
        db.payrollRunLine.findFirst({
          where: {
            id: lineId,
            ...(opts.employeeId !== undefined ? { employeeId: opts.employeeId } : {}),
            run: { status: "finalized", companyId },
          },
          include: { run: { include: { company: { select: { name: true } } } } },
        }),
    },

    auditLogs: {
      /** 自法人の監査ログ。旧単一テナントの記録(companyId=null)と他法人の記録は含まれない */
      list: (opts: { action?: string; take?: number } = {}) =>
        db.auditLog.findMany({
          where: { companyId, ...(opts.action ? { action: opts.action } : {}) },
          orderBy: { createdAt: "desc" },
          take: Math.min(Math.max(opts.take ?? 50, 1), 500),
        }),
      count: (where: { action?: string } = {}) => db.auditLog.count({ where: { companyId, ...where } }),
    },

    assertEmployeeInStore: (employeeId: string, storeId: string) => assertEmployeeInStore(db, companyId, employeeId, storeId),
  };
}

export type TenantDb = ReturnType<typeof tenantDb>;
