/** ヘルスチェック: DB接続と、このアプリが前提にする migration の準備状態だけを返す(非機密。接続先・版・エラー文は返さない) */
import type { PrismaClient } from "@prisma/client";

export type Health = { status: "ok" | "unavailable"; db: "ok" | "error"; migrations: "ready" | "pending" | "unknown" };

export async function checkHealth(db: PrismaClient): Promise<Health> {
  try {
    // アプリ通常ロールは _prisma_migrations を読めない。アプリが前提にする最新のDB部品(課金の表と関数・法人コンテキスト)の有無で準備状態を見る
    const rows = await db.$queryRaw<{ ready: boolean }[]>`
      SELECT (to_regclass('public.billing_accounts') IS NOT NULL
          AND to_regclass('public.billing_checkout_sessions') IS NOT NULL
          AND to_regprocedure('app_billing.is_entitled()') IS NOT NULL
          AND to_regprocedure('app_auth.current_company_id()') IS NOT NULL) AS ready`;
    const ready = rows[0]?.ready === true;
    return { status: ready ? "ok" : "unavailable", db: "ok", migrations: ready ? "ready" : "pending" };
  } catch {
    return { status: "unavailable", db: "error", migrations: "unknown" };
  }
}
