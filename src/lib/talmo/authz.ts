/**
 * TALMOの権限判定。権限範囲(法人・店舗・本人)は必ずDBから引いたActorで決め、
 * リクエスト本文やJWTのクレームの値は信用しない。
 */
import type { PrismaClient } from "@prisma/client";

export type Db = PrismaClient;
export type TalmoRole = "employee" | "manager" | "payroll";

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export type Actor = {
  userId: string;
  role: TalmoRole;
  companyId: string;
  employeeId: string | null;
  managedStoreIds: string[];
};

export async function loadActor(db: Db, userId: string): Promise<Actor> {
  const user = await db.user.findUnique({
    where: { id: userId },
    include: { managedStores: { include: { store: { select: { id: true, companyId: true } } } } },
  });
  if (!user || !user.isActive) throw new HttpError(401, "認証が必要です");
  if (!user.companyId || !["employee", "manager", "payroll"].includes(user.role)) {
    throw new HttpError(403, "この操作を行う権限がありません");
  }
  const companyId = user.companyId;
  return {
    userId: user.id,
    role: user.role as TalmoRole,
    companyId,
    employeeId: user.employeeId,
    managedStoreIds:
      user.role === "manager"
        ? user.managedStores.filter((m) => m.store.companyId === companyId).map((m) => m.store.id)
        : [],
  };
}

export function requireRole(actor: Actor, ...roles: TalmoRole[]) {
  if (!roles.includes(actor.role)) throw new HttpError(403, "この操作を行う権限がありません");
}

export function requireEmployeeId(actor: Actor): string {
  requireRole(actor, "employee", "manager");
  if (!actor.employeeId) throw new HttpError(403, "従業員情報が紐付いていません");
  return actor.employeeId;
}

/** 店長が担当する店舗だけ許可する(存在有無を悟らせないよう403で統一) */
export function assertStoreManager(actor: Actor, storeId: string) {
  if (actor.role !== "manager" || !actor.managedStoreIds.includes(storeId)) {
    throw new HttpError(403, "この店舗の操作を行う権限がありません");
  }
}

/** 従業員が、自分の所属・応援先の店舗か(法人内に限る) */
export async function employeeStoreIds(db: Db, employeeId: string, companyId: string): Promise<string[]> {
  const rows = await db.employeeStore.findMany({
    where: { employeeId, store: { companyId } },
    select: { storeId: true },
  });
  return rows.map((r) => r.storeId);
}

export async function assertEmployeeInStore(db: Db, employeeId: string, storeId: string) {
  const row = await db.employeeStore.findUnique({
    where: { employeeId_storeId: { employeeId, storeId } },
  });
  if (!row) throw new HttpError(403, "この店舗に所属していない従業員です");
}

export async function auditLog(
  db: Db,
  actor: Pick<Actor, "userId">,
  action: string,
  targetType: string,
  targetId: string,
  detail?: string
) {
  // 個人情報・金額・口座は detail に入れない
  await db.auditLog.create({
    data: { userId: actor.userId, action, targetType, targetId, detail },
  });
}

export function isUniqueViolation(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: string }).code === "P2002";
}
