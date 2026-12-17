import "server-only";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { buildPgConfig, DbConfigError, readDbLimits } from "@/lib/config/dbConfig";

/**
 * アプリ実行時のDB接続(PostgreSQL)。
 *
 * 接続先は APP_DATABASE_URL だけ: アプリ通常ロール talmo_app(RLSが必ず効く・DDL不可・BYPASSRLSなし)。
 * DATABASE_URL / TALMO_BATCH_DATABASE_URL(マイグレーション・管理・バッチ用のロール)へは、無い場合でも「フォールバックしない」
 * (管理ロールで黙って動くとRLSが効かないため)。APP_DATABASE_URL が無ければ起動しない。
 *
 * 接続プール上限・statement/lock/idle-in-transaction の各タイムアウト・application_name は環境変数で変えられる(src/lib/config/dbConfig.ts。
 * 不正値は黙って既定にせずエラー)。TLSはURLの sslmode を明示的に解釈する(本番は起動時検査 src/lib/config/runtimeEnv.ts で require 以上を強制)。
 *
 * TALMOのテナント表へのアクセスは、必ず src/lib/talmo/tenantContext.ts の withTenant() 経由(トランザクションの先頭で法人を検証つきで設定)。
 */
function createClient() {
  const connectionString = process.env.APP_DATABASE_URL;
  if (!connectionString) {
    throw new Error("APP_DATABASE_URL が設定されていません(アプリ通常ロール talmo_app の接続先)。DATABASE_URL(管理ロール)では起動しません。");
  }
  const { limits, problems } = readDbLimits(process.env, "web");
  if (problems.length) throw new DbConfigError(problems);
  const caPem = process.env.TALMO_DB_SSL_CA_PEM?.trim() || undefined;
  const adapter = new PrismaPg(buildPgConfig(connectionString, limits, { caPem }));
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
