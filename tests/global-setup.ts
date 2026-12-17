/**
 * vitest globalSetup: ローカル使い捨てPostgreSQL に試験専用DB(<DATABASE_URLのDB名>_test)を毎回作り直し、
 * ロール(talmo_app / talmo_batch)を整えて、本番と同じ migration を適用する。
 *
 * - 接続先がループバック(127.0.0.1 / localhost)以外なら即停止する(外部DB・クラウドDB・本番データには接続しない)。
 * - DATABASE_URL は管理(マイグレーション/試験データ投入)ロール。アプリ相当の接続は別ロール talmo_app で行い、RLSを実際に効かせる。
 * - 開発用DB(DATABASE_URLのDB)自体には触れない。
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  assertLocalDisposableUrl,
  bootstrapRoles,
  DEFAULT_LOCAL_APP_PASSWORD,
  DEFAULT_LOCAL_BATCH_PASSWORD,
  recreateDatabase,
  urlWith,
} from "../scripts/lib/local-db";

export default async function setup() {
  const base = assertLocalDisposableUrl(process.env.DATABASE_URL);
  const baseDb = base.pathname.replace(/^\//, "");
  const testDb = baseDb.endsWith("_test") ? baseDb : `${baseDb}_test`;
  const appPassword = process.env.TALMO_APP_DB_PASSWORD ?? DEFAULT_LOCAL_APP_PASSWORD;
  const batchPassword = process.env.TALMO_BATCH_DB_PASSWORD ?? DEFAULT_LOCAL_BATCH_PASSWORD;

  await recreateDatabase(base.toString(), testDb);
  await bootstrapRoles(base.toString(), { app: appPassword, batch: batchPassword });

  const adminUrl = urlWith(base.toString(), { database: testDb });
  execFileSync("npx", ["prisma", "migrate", "deploy"], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: adminUrl },
    stdio: "inherit",
    timeout: 120000,
  });

  // 試験専用の使い捨て鍵(実行ごとに生成。PII鍵とは別。値はどこにも保存しない)
  process.env.TALMO_TOTP_ENCRYPTION_KEY_V1 ||= randomBytes(32).toString("base64");
  process.env.TALMO_PII_ENCRYPTION_KEY_V1 ||= randomBytes(32).toString("base64");
  process.env.TALMO_TEST_ADMIN_URL = adminUrl;
  process.env.TALMO_TEST_APP_URL = urlWith(adminUrl, { user: "talmo_app", password: appPassword });
  process.env.TALMO_TEST_BATCH_URL = urlWith(adminUrl, { user: "talmo_batch", password: batchPassword });
  process.env.APP_DATABASE_URL = process.env.TALMO_TEST_APP_URL;
}
