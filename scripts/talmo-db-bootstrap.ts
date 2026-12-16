/**
 * ローカル使い捨てPostgreSQL にロールを作り、マイグレーションを適用する。
 *
 * 使い方(ローカルDBのみ):
 *   DATABASE_URL=postgresql://<管理ロール>@127.0.0.1:<port>/<db> npx tsx scripts/talmo-db-bootstrap.ts
 *
 * DATABASE_URL は DDL を実行できる管理(マイグレーション)ロール。アプリ実行時は別ロール talmo_app の APP_DATABASE_URL を使う。
 * 接続先がループバック以外なら実行しない。
 */
import "dotenv/config";
import { execFileSync } from "node:child_process";
import { assertLocalDisposableUrl, bootstrapRoles, DEFAULT_LOCAL_APP_PASSWORD, DEFAULT_LOCAL_BATCH_PASSWORD, urlWith } from "./lib/local-db";

async function main() {
  const adminUrl = assertLocalDisposableUrl(process.env.DATABASE_URL).toString();
  await bootstrapRoles(adminUrl, {
    app: process.env.TALMO_APP_DB_PASSWORD ?? DEFAULT_LOCAL_APP_PASSWORD,
    batch: process.env.TALMO_BATCH_DB_PASSWORD ?? DEFAULT_LOCAL_BATCH_PASSWORD,
  });
  execFileSync("npx", ["prisma", "migrate", "deploy"], { stdio: "inherit", env: { ...process.env, DATABASE_URL: adminUrl } });
  const appUrl = urlWith(adminUrl, { user: "talmo_app", password: process.env.TALMO_APP_DB_PASSWORD ?? DEFAULT_LOCAL_APP_PASSWORD });
  console.log("ロール作成とmigrationが完了しました。アプリ用の接続先(パスワードは出力しません):");
  console.log(`  APP_DATABASE_URL = ${new URL(appUrl).protocol}//talmo_app:***@${new URL(appUrl).host}${new URL(appUrl).pathname}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
