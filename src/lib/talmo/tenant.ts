/**
 * 法人条件付きアクセス層(Phase A: アプリ層の固定問い合わせ / Phase B: PostgreSQL RLS前提)。
 *
 * - 呼び出しには必ず Actor(DBから引いた本人の範囲)か TenantContext が要る。法人IDが空なら拒否する。
 * - ここの全メソッドは (1) withTenant() でDBの法人コンテキスト(検証済み)に入り、(2) `companyId` を条件に含める。
 *   (1)により、条件の書き忘れがあってもRLSが別法人の行を0件にする。(2)は意図を明示し、実行計画を (companyId, ...) 索引に乗せる。
 * - 呼び出し側は任意の `where` を渡せない(固定の問い合わせだけ)ので、法人条件を外す・上書きする経路がない。
 * - 法人IDはURL・query・bodyから受け取らない。Actor.companyId だけが入口。
 * - 全テナント所有テーブルが companyId を直接持つ(Phase B)ため、親(Store / PayrollRun)経由の結合を使わず直接絞る。
 */
import type { Prisma } from "@prisma/client";
import { type Actor, type Db, assertEmployeeInStore } from "./authz";
import { assertTenantRef, withTenant } from "./tenantContext";

export type TenantContext = Readonly<{ companyId: string; userId?: string }>;

/** 法人が確定していないものは通さない(空・null・未指定は403) */
export function tenantOf(who: Pick<Actor, "companyId"> | TenantContext): TenantContext {
  const ref = assertTenantRef(who);
  return { companyId: ref.companyId, userId: ref.userId };
}

const LINE_ORDER: Prisma.PayrollRunLineOrderByWithRelationInput[] = [{ employeeNumber: "asc" }, { employeeName: "asc" }];

export function tenantDb(db: Db, who: Pick<Actor, "companyId"> | TenantContext) {
  const ctx = tenantOf(who);
  const { companyId } = ctx;
  const run = <T>(fn: (tx: Db) => Promise<T>) => withTenant(db, ctx, fn);

  return {
    companyId,

    employees: {
      /** 自法人の従業員1件。別法人・存在しない場合はどちらも null */
      get: (id: string) => run((tx) => tx.employee.findFirst({ where: { id, companyId } })),
      /** 招待の候補(自法人の在籍・アカウント未登録の従業員)。managedStoreIds を渡すと、その店舗に所属する従業員だけ(店長) */
      invitable: (managedStoreIds?: string[]) =>
        run((tx) =>
          tx.employee.findMany({
            where: {
              companyId,
              status: "active",
              user: null,
              ...(managedStoreIds ? { stores: { some: { storeId: { in: managedStoreIds } } } } : {}),
            },
            select: { id: true, name: true, employeeNumber: true },
            orderBy: [{ employeeNumber: "asc" }, { name: "asc" }],
            take: 500,
          })
        ),
      /** 一覧表示用(氏名・従業員番号)。自法人の従業員だけ */
      briefs: (ids: string[]) =>
        run((tx) => tx.employee.findMany({ where: { companyId, id: { in: ids } }, select: { id: true, name: true, employeeNumber: true } })),
      /** 氏名の引き当て用(自法人の従業員だけ) */
      names: (ids: string[]) =>
        run((tx) => tx.employee.findMany({ where: { companyId, id: { in: ids } }, select: { id: true, name: true } })),
      /** 給与担当の個人情報の入力状況一覧用: 自法人の在籍従業員と、本人情報の完了状況(暗号文は読まない。RLSで給与担当だけが読める) */
      activeWithPrivateProfileStatus: () =>
        run((tx) =>
          tx.employee.findMany({
            relationLoadStrategy: "join",
            where: { companyId, status: "active" },
            select: { id: true, name: true, employeeNumber: true, privateProfile: { select: { completeness: true, updatedAt: true } } },
            orderBy: [{ employeeNumber: "asc" }, { name: "asc" }],
          })
        ),
      /** 法定休日の指定用: 自法人の従業員の在籍状態と主な所属店舗 */
      statusWithPrimaryStores: (id: string) =>
        run((tx) =>
          tx.employee.findFirst({
            where: { id, companyId },
            select: { status: true, stores: { where: { companyId, kind: "primary" }, select: { storeId: true } } },
          })
        ),
      /** 給与見込み用。対象者だけの条件と当月の控除。 */
      forPayPreview: (id: string, targetMonth: string) =>
        run((tx) =>
          tx.employee.findFirst({
            relationLoadStrategy: "join",
            where: { id, companyId, status: "active" },
            include: {
              payTerms: { where: { companyId }, orderBy: { effectiveFrom: "asc" } },
              deductionDecisions: { where: { companyId, targetMonth } },
            },
          })
        ),
      /** 給与CSVの一括登録用: 自法人の従業員を従業員番号の完全一致で引く(退職・休職も返し、呼び出し側で拒否する) */
      byNumbersForImport: (numbers: string[], targetMonth: string) =>
        run((tx) =>
          tx.employee.findMany({
            relationLoadStrategy: "join",
            where: { companyId, employeeNumber: { in: numbers } },
            include: {
              payTerms: { where: { companyId }, orderBy: { effectiveFrom: "asc" } },
              deductionDecisions: { where: { companyId, targetMonth }, orderBy: { kind: "asc" } },
            },
            orderBy: { id: "asc" },
          })
        ),
      /** 給与の入力・計算対象(在籍中)。控除・給与条件・月次入力を月で絞って付ける */
      activeForPay: (targetMonth: string) =>
        run((tx) =>
          tx.employee.findMany({
            relationLoadStrategy: "join", // 1回のSQLで取得する(1接続内で子の問い合わせを並列に発行させない)
            where: { companyId, status: "active" },
            include: {
              payTerms: { where: { companyId }, orderBy: { effectiveFrom: "asc" } },
              deductionDecisions: { where: { companyId, targetMonth } },
              overtimeInputs: { where: { companyId, targetMonth } },
            },
            orderBy: [{ employeeNumber: "asc" }, { name: "asc" }],
          })
        ),
    },

    /**
     * 給与の振込先の原本(本人の暗号化口座)。暗号文と版だけを返す(復号は services/bank.ts)。
     * RLSにより、同法人の給与担当の接続でだけ行が返る(店長・従業員・別法人は0行 = 口座未登録として扱われ、確定できない)。
     */
    privateProfiles: {
      bankSources: (employeeIds: string[]) =>
        run((tx) =>
          tx.employeePrivateProfile.findMany({
            where: { companyId, employeeId: { in: employeeIds } },
            select: { companyId: true, employeeId: true, encryptedPayload: true, keyVersion: true, version: true },
          })
        ),
    },

    /** 確定版の振込先(暗号化スナップショット)。給与担当の接続でだけ読める(RLS)。復号は services/bank.ts */
    payrollBankSnapshots: {
      forRun: (runId: string) =>
        run((tx) =>
          tx.payrollLineBankSnapshot.findMany({
            where: { companyId, runId },
            select: { companyId: true, employeeId: true, runLineId: true, encryptedPayload: true, keyVersion: true, sourceProfileVersion: true },
          })
        ),
    },

    stores: {
      get: (id: string) => run((tx) => tx.store.findFirst({ where: { id, companyId } })),
      listByIds: (ids: string[]) =>
        run((tx) => tx.store.findMany({ where: { companyId, id: { in: ids } }, orderBy: { name: "asc" } })),
      /** 自法人の全店舗(給与担当の設定画面用) */
      listAll: () => run((tx) => tx.store.findMany({ where: { companyId }, orderBy: { name: "asc" } })),
    },

    /** 曜日・時間帯別の必要人数(自法人の店舗のものだけ) */
    staffingRequirements: {
      listByStore: (storeId: string) =>
        run((tx) =>
          tx.storeStaffingRequirement.findMany({ where: { companyId, storeId }, orderBy: [{ weekday: "asc" }, { startTime: "asc" }] })
        ),
      /** 店舗ごとの設定件数 */
      countsByStore: (storeIds: string[]) =>
        run(async (tx) => {
          const rows = await tx.storeStaffingRequirement.groupBy({ by: ["storeId"], where: { companyId, storeId: { in: storeIds } }, _count: { _all: true } });
          return new Map(rows.map((r) => [r.storeId, r._count._all]));
        }),
    },

    shiftPeriods: {
      /** 自法人の店舗のシフト期間(店舗つき) */
      get: (id: string) => run((tx) => tx.shiftPeriod.findFirst({ where: { id, companyId }, include: { store: true } })),
    },

    attendanceCorrections: {
      get: (id: string) => run((tx) => tx.attendanceCorrection.findFirst({ where: { id, companyId } })),
    },

    payrollRuns: {
      /** 画面用: 明細つきの給与期間 */
      getWithLines: (id: string) =>
        run((tx) => tx.payrollRun.findFirst({ relationLoadStrategy: "join", where: { id, companyId }, include: { lines: { orderBy: LINE_ORDER } } })),
      /** 帳票用: 確定判定のため会社名も付ける */
      getForOutput: (id: string) =>
        run((tx) =>
          tx.payrollRun.findFirst({
            relationLoadStrategy: "join",
            where: { id, companyId },
            include: { lines: { orderBy: LINE_ORDER }, company: { select: { name: true } } },
          })
        ),
      list: (targetMonth: string) =>
        run((tx) =>
          tx.payrollRun.findMany({ relationLoadStrategy: "join", where: { companyId, targetMonth }, orderBy: { version: "asc" }, include: { lines: true } })
        ),
      latestFinalized: (targetMonth: string) =>
        run((tx) =>
          tx.payrollRun.findFirst({
            relationLoadStrategy: "join",
            where: { companyId, targetMonth, status: "finalized" },
            orderBy: { version: "desc" },
            include: { lines: true },
          })
        ),
    },

    payrollRunLines: {
      /** 本人の当月の確定額。別法人や下書きの明細は対象外。 */
      latestFinalizedForEmployee: (employeeId: string, targetMonth: string) =>
        run((tx) =>
          tx.payrollRunLine.findFirst({
            where: { companyId, employeeId, run: { companyId, targetMonth, status: "finalized" } },
            orderBy: { run: { version: "desc" } },
            select: { netPayment: true, payableDelta: true, run: { select: { payDate: true, version: true } } },
          })
        ),
      /** 確定済みの明細1行(PDF用)。employeeId を渡すと本人の明細だけ */
      getFinalized: (lineId: string, opts: { employeeId?: string } = {}) =>
        run((tx) =>
          tx.payrollRunLine.findFirst({
            where: {
              id: lineId,
              companyId,
              ...(opts.employeeId !== undefined ? { employeeId: opts.employeeId } : {}),
              run: { status: "finalized", companyId },
            },
            include: { run: { include: { company: { select: { name: true } } } } },
          })
        ),
    },

    auditLogs: {
      /** 自法人の監査ログ。他法人の記録は含まれない(旧給与アプリの記録は別schemaで、ここからは到達しない) */
      list: (opts: { action?: string; take?: number } = {}) =>
        run((tx) =>
          tx.auditLog.findMany({
            where: { companyId, ...(opts.action ? { action: opts.action } : {}) },
            orderBy: { createdAt: "desc" },
            take: Math.min(Math.max(opts.take ?? 50, 1), 500),
          })
        ),
      count: (where: { action?: string } = {}) => run((tx) => tx.auditLog.count({ where: { companyId, ...where } })),
    },

    assertEmployeeInStore: (employeeId: string, storeId: string) => assertEmployeeInStore(db, companyId, employeeId, storeId),
  };
}

export type TenantDb = ReturnType<typeof tenantDb>;
