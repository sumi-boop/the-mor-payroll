/**
 * TALMOの権限判定。権限範囲(法人・店舗・本人)は必ずDBから引いたActorで決め、
 * リクエスト本文やJWTのクレームの値は信用しない。
 *
 * Phase B(PostgreSQL + RLS): DBの法人コンテキストは withTenant() が検証付きで設定する
 * (src/lib/talmo/tenantContext.ts)。ここの関数は、ルート接続(PrismaClient)でもトランザクション内でも呼べる。
 */
import type { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { HttpError } from "./httpError";
import { withTenant } from "./tenantContext";

/** PrismaClient もトランザクションクライアントも受け取れる(PrismaClient は TransactionClient の上位互換) */
export type Db = Prisma.TransactionClient;
export type TalmoRole = "employee" | "manager" | "payroll";

export { HttpError };

export type Actor = {
  userId: string;
  role: TalmoRole;
  companyId: string;
  employeeId: string | null;
  managedStoreIds: string[];
  /**
   * 店長への「給与管理」の明示付与(DBの user_payroll_access。役割 manager のときだけ true になりうる)。
   * 役割・担当店舗は変えない。給与ワークスペースの判定には hasPayrollAccess() を使う。
   */
  payrollAccess: boolean;
};

export type AuthUserRow = {
  id: string;
  loginId: string;
  name: string;
  passwordHash: string;
  role: string;
  isActive: boolean;
  companyId: string;
  employeeId: string | null;
  /** セッション失効用(パスワード・有効/無効・役割の変更で増える) */
  sessionVersion: number;
  /** 2FAの登録・再設定・無効化で増える */
  twoFactorVersion: number;
  /** TOTP またはパスキーのどちらかが有効(どちらかがあれば、第二要素の確認までは業務へ進めない) */
  twoFactorEnabled: boolean;
  totpEnabled: boolean;
  /** 有効なパスキーの数(店長・給与担当のみ登録できる。失効済みは数えない) */
  passkeyCount: number;
};

/**
 * 利用者IDから利用者を1件引く(法人コンテキストの前に必要な唯一のRLS越え読取。DBの SECURITY DEFINER 関数)。
 * 認証(src/lib/auth)と loadActor だけが使う。
 */
export async function findTenantUserById(db: Db, userId: string): Promise<AuthUserRow | null> {
  const rows = await db.$queryRaw<AuthUserRow[]>`SELECT * FROM app_auth.find_user_by_id(${userId})`;
  return rows[0] ?? null;
}

export async function findTenantUserByLogin(db: Db, loginId: string): Promise<AuthUserRow | null> {
  const rows = await db.$queryRaw<AuthUserRow[]>`SELECT * FROM app_auth.find_user_by_login(${loginId})`;
  return rows[0] ?? null;
}

/** 店長への給与管理の明示付与(DB関数。有効な店長で付与行があるときだけ true。引数の利用者は呼び出し側が検証済みのセッションの本人) */
export async function findPayrollAccess(db: Db, userId: string, sessionVersion: number): Promise<boolean> {
  const rows = await db.$queryRaw<{ ok: boolean }[]>`SELECT app_auth.find_payroll_access(${userId}, ${sessionVersion}::integer) AS ok`;
  return rows[0]?.ok === true;
}

/** expectedSessionVersion: 検証済みセッションの値。指定時にDBの現在値と違えば401(付与の判定もこの版に結びつく) */
export async function loadActor(db: Db, userId: string, expectedSessionVersion?: number): Promise<Actor> {
  const user = await findTenantUserById(db, userId);
  if (!user || !user.isActive) throw new HttpError(401, "認証が必要です");
  if (expectedSessionVersion !== undefined && user.sessionVersion !== expectedSessionVersion) throw new HttpError(401, "認証が必要です");
  if (!user.companyId || !["employee", "manager", "payroll"].includes(user.role)) {
    throw new HttpError(403, "この操作を行う権限がありません");
  }
  const companyId = user.companyId;
  // 担当店舗はこの利用者の法人コンテキストの中で読む(RLSと複合外部キーにより、別法人の店舗は結果に出ない)
  const managedStoreIds =
    user.role === "manager"
      ? await withTenant(db, { companyId, userId: user.id }, async (tx) => {
          const links = await tx.storeManager.findMany({
            where: { userId: user.id, companyId },
            select: { storeId: true },
          });
          return links.map((l) => l.storeId);
        })
      : [];
  const payrollAccess = user.role === "manager" && (await findPayrollAccess(db, user.id, user.sessionVersion));
  return {
    userId: user.id,
    role: user.role as TalmoRole,
    companyId,
    employeeId: user.employeeId,
    managedStoreIds,
    payrollAccess,
  };
}

/** 給与ワークスペースを使えるか: 給与担当、または明示付与のある店長(店長の役割・担当店舗は変わらない) */
export function hasPayrollAccess(actor: Pick<Actor, "role" | "payrollAccess">): boolean {
  return actor.role === "payroll" || (actor.role === "manager" && actor.payrollAccess === true);
}

export function requirePayrollAccess(actor: Pick<Actor, "role" | "payrollAccess">) {
  if (!hasPayrollAccess(actor)) throw new HttpError(403, "この操作を行う権限がありません");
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
  return withTenant(db, { companyId }, async (tx) => {
    const rows = await tx.employeeStore.findMany({
      where: { employeeId, companyId },
      select: { storeId: true },
    });
    return rows.map((r) => r.storeId);
  });
}

/**
 * 従業員が、その法人の店舗に所属しているか。companyIdは必須(呼び出し側の前提に依存しない)。
 * 従業員・店舗・所属リンクのどれかが別法人なら、存在有無を悟らせないよう同じ403にする。
 * (DBでも所属リンクは複合外部キーで同じ法人に限られ、RLSで別法人の行は見えない)
 */
export async function assertEmployeeInStore(db: Db, companyId: string, employeeId: string, storeId: string) {
  if (!companyId) throw new HttpError(403, "この操作を行う権限がありません");
  const row = await withTenant(db, { companyId }, (tx) =>
    tx.employeeStore.findFirst({
      where: { employeeId, storeId, companyId, employee: { companyId }, store: { companyId } },
      select: { id: true },
    })
  );
  if (!row) throw new HttpError(403, "この店舗に所属していない従業員です");
}

export async function auditLog(
  db: Db,
  actor: Pick<Actor, "userId" | "companyId">,
  action: string,
  targetType: string,
  targetId: string,
  detail?: string
) {
  if (!actor.companyId) throw new HttpError(403, "この操作を行う権限がありません");
  // 個人情報・金額・口座は detail に入れない。TALMOの監査は必ず法人を持つ
  await withTenant(db, actor, (tx) =>
    tx.auditLog.create({
      data: { userId: actor.userId, companyId: actor.companyId, action, targetType, targetId, detail },
    })
  );
}

/**
 * ブロック全体を1つの原子的な単位にする(SAVEPOINT)。外側のトランザクション(法人コンテキスト)の中で使い、
 * 失敗時はこのブロックの変更だけを巻き戻す。ユニーク制約違反のあとに同じトランザクションで再照会する用途にも使う
 * (PostgreSQLはエラー後にトランザクション全体が中断するため、SAVEPOINTなしでは再照会できない)。
 */
export async function atomic<T>(db: Db, fn: (tx: Db) => Promise<T>): Promise<T> {
  const name = `sp_${randomUUID().replace(/-/g, "")}`;
  await db.$executeRawUnsafe(`SAVEPOINT ${name}`);
  try {
    const result = await fn(db);
    await db.$executeRawUnsafe(`RELEASE SAVEPOINT ${name}`);
    return result;
  } catch (e) {
    await db.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`);
    await db.$executeRawUnsafe(`RELEASE SAVEPOINT ${name}`);
    throw e;
  }
}

/**
 * 同じキーの処理を直列化する(トランザクション終了まで保持するアドバイザリロック)。
 * 「確認してから作る」型の処理(打刻の再送判定など)で、PostgreSQLのREAD COMMITTEDでも同時リクエストの確認が競合しないようにする。
 * キーには法人IDを含めること(法人をまたいで待たせない)。
 */
export async function serializeOn(db: Db, key: string): Promise<void> {
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

/** サービス関数を、Actor の法人コンテキスト(検証済み)で実行する。ルート接続で呼ばれた場合はここでトランザクションを開く */
export function scoped<A extends unknown[], R>(fn: (db: Db, actor: Actor, ...rest: A) => Promise<R>) {
  return (db: Db, actor: Actor, ...rest: A): Promise<R> => withTenant(db, actor, (tx) => fn(tx, actor, ...rest));
}

export function isUniqueViolation(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: string }).code === "P2002";
}
