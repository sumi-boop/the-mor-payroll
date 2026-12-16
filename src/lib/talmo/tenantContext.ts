/**
 * DBの法人コンテキスト(Phase B)。
 *
 * - すべてのTALMOのDBアクセスは、トランザクションの先頭で app_auth.enter_tenant(companyId, userId) を呼んでから行う。
 *   これがDB側で(1)法人が存在し (2)その利用者が「実在・有効・同じ法人」であることを検証し、(3)検証済みの設定(app.company_id と証明)を
 *   そのトランザクションの間だけ有効にする。RLS(`companyId = app_auth.current_company_id()`)はこの検証済みの値だけを信用する。
 * - 設定が無い接続・偽造された設定(set_config で app.company_id だけを書いた等)では、テナント表は0行・書込は拒否になる(fail-closed)。
 * - 同じトランザクションで別の法人へ切り替えることはできない(DB関数とここの WeakMap の二重で拒否)。
 * - URL・query・body の法人IDはここへ渡さない。渡してよいのは loadActor がDBから引いた Actor か、そこから作った TenantContext だけ。
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { HttpError } from "./httpError";

type Db = Prisma.TransactionClient;
export type TenantRef = Readonly<{ companyId: string; userId?: string }>;

/** 法人コンテキストを設定済みのトランザクションクライアント → 法人ID */
const boundTx = new WeakMap<object, string>();

export const TENANT_TX_OPTIONS = { maxWait: 10_000, timeout: 60_000 } as const;

function isRootClient(db: Db | PrismaClient): db is PrismaClient {
  return typeof (db as { $transaction?: unknown }).$transaction === "function";
}

/** 法人が確定していないものは通さない(空・null・未指定は403) */
export function assertTenantRef(who: unknown): TenantRef {
  const companyId = (who as { companyId?: unknown } | null | undefined)?.companyId;
  if (typeof companyId !== "string" || companyId.length === 0) {
    throw new HttpError(403, "この操作を行う権限がありません");
  }
  const userId = (who as { userId?: unknown }).userId;
  return { companyId, userId: typeof userId === "string" && userId.length > 0 ? userId : undefined };
}

async function enter(tx: Db, ref: TenantRef) {
  try {
    await tx.$queryRaw`SELECT app_auth.enter_tenant(${ref.companyId}, ${ref.userId ?? ""})`;
  } catch {
    // 法人が無い・利用者が別法人/無効・別法人への切替。詳細(存在有無)は返さない
    throw new HttpError(403, "この操作を行う権限がありません");
  }
  boundTx.set(tx, ref.companyId);
}

/**
 * fn を、検証済みの法人コンテキストの中で実行する。
 * - ルート接続(PrismaClient)なら新しいトランザクションを開いて設定する。
 * - すでにその法人で設定済みのトランザクションなら再利用する。別の法人で設定済みなら403。
 */
export async function withTenant<T>(db: Db | PrismaClient, who: unknown, fn: (tx: Db) => Promise<T>): Promise<T> {
  const ref = assertTenantRef(who);
  if (isRootClient(db)) {
    // アプリ通常ロールは、実在・有効・同じ法人の「利用者」を伴ってしか法人に入れない(DBも同じ検査をする)
    if (!ref.userId) throw new HttpError(403, "この操作を行う権限がありません");
    return db.$transaction(async (tx) => {
      await enter(tx, ref);
      return fn(tx);
    }, TENANT_TX_OPTIONS);
  }
  const bound = boundTx.get(db);
  if (bound !== undefined) {
    // 設定済みのトランザクションの再利用。利用者なしの TenantContext もここでは使える(同じ法人に限る)
    if (bound !== ref.companyId) throw new HttpError(403, "この操作を行う権限がありません");
    return fn(db);
  }
  if (!ref.userId) throw new HttpError(403, "この操作を行う権限がありません");
  await enter(db, ref);
  return fn(db);
}
