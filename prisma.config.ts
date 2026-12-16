import path from "node:path";
import "dotenv/config";
import { defineConfig } from "@prisma/config";

// prisma CLI(migrate deploy / migrate diff / generate)用。接続先は DATABASE_URL(マイグレーション権限を持つ管理ロール)。
// ネイティブのschema engineを使う(driver adapter経由のmigrateは pg の `name` 型を読めず失敗するため)。
// アプリの実行時接続は src/lib/db.ts が APP_DATABASE_URL(通常ロール talmo_app)+ driver adapter で行う。両者は別のロール。
export default defineConfig({
  schema: path.join("prisma", "schema.prisma"),
  migrations: {
    path: path.join("prisma", "migrations"),
  },
});
