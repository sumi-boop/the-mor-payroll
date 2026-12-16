import "server-only";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

/**
 * アプリ実行時のDB接続(PostgreSQL)。
 *
 * 接続先は APP_DATABASE_URL: アプリ通常ロール talmo_app(RLSが必ず効く・DDL不可・BYPASSRLSなし)。
 * DATABASE_URL はマイグレーション/管理用のロール(prisma migrate deploy)で、アプリのリクエスト処理では使わない。
 * APP_DATABASE_URL が無い場合は起動しない(管理ロールで黙って動くとRLSが効かないため)。
 *
 * TALMOのテナント表へのアクセスは、必ず src/lib/talmo/tenantContext.ts の withTenant() 経由(トランザクションの先頭で法人を検証つきで設定)。
 */
function createClient() {
  const connectionString = process.env.APP_DATABASE_URL;
  if (!connectionString) {
    throw new Error("APP_DATABASE_URL が設定されていません(アプリ通常ロール talmo_app の接続先)。DATABASE_URL(管理ロール)では起動しません。");
  }
  const adapter = new PrismaPg({ connectionString, max: Number(process.env.DB_POOL_MAX ?? 10) });
  return new PrismaClient({ adapter });
}

declare global {
  var __prisma: PrismaClient | undefined;
}

function getClient(): PrismaClient {
  globalThis.__prisma ??= createClient();
  return globalThis.__prisma;
}

/**
 * 接続は最初に使われるときに作る(ビルド時のモジュール読込でDB設定を要求しないため)。
 * 本番でも同じクライアントを再利用する(接続プールはプロセスに1つ)。
 */
export const prisma: PrismaClient = new Proxy({} as PrismaClient, {
  get(_target, prop) {
    const client = getClient();
    const value = Reflect.get(client, prop, client);
    return typeof value === "function" ? value.bind(client) : value;
  },
});
