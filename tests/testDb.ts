import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Client } from "pg";

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} が未設定です(tests/global-setup.ts が設定します)`);
  return v;
}

const client = (url: string, max = 10) => new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max }) });

/**
 * 管理(マイグレーション/試験データ投入)ロール。RLSの対象外。試験データの投入・削除・結果の直接確認にだけ使う。
 * サービス・API・repositoryの呼び出しには使わない(RLSを素通りしてしまうため)。
 */
export const testPrisma = client(need("TALMO_TEST_ADMIN_URL"));

/** アプリ通常ロール talmo_app。サービス・API・repositoryはこの接続で実行する(RLSが必ず効く)。 */
export const appPrisma = client(need("TALMO_TEST_APP_URL"), 20);

/** バッチ・移行ロール talmo_batch(NOBYPASSRLS。検証済みの system コンテキスト内でだけテナント表を読み書きし、legacy表は法人コンテキストの外で使う) */
export const batchPrisma = client(need("TALMO_TEST_BATCH_URL"), 4);

/** 生のSQL(RLS・権限の直接試験)用。呼び出し側が接続を閉じる */
export async function rawClient(role: "admin" | "app" | "batch" = "app") {
  const url = need(role === "admin" ? "TALMO_TEST_ADMIN_URL" : role === "batch" ? "TALMO_TEST_BATCH_URL" : "TALMO_TEST_APP_URL");
  const c = new Client({ connectionString: url });
  await c.connect();
  return c;
}

let tables: string | null = null;

/** 各テスト間で全テーブルを空にする(TALMO・旧給与アプリ・処理済みWebhookイベントの台帳とも。管理ロールで実行) */
export async function resetDb() {
  if (!tables) {
    const rows = await testPrisma.$queryRaw<{ t: string }[]>`
      SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables
      WHERE schemaname IN ('public', 'legacy', 'app_billing', 'app_notify') AND tablename <> '_prisma_migrations'
      ORDER BY 1`;
    tables = rows.map((r) => r.t).join(", ");
  }
  await testPrisma.$executeRawUnsafe(`TRUNCATE TABLE ${tables} RESTART IDENTITY CASCADE`);
}

/** 試験全体の終了時に接続を閉じる */
export async function disconnectAll() {
  await Promise.all([testPrisma.$disconnect(), appPrisma.$disconnect(), batchPrisma.$disconnect()]);
}
