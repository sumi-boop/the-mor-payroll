/**
 * TALMO先行試験用の架空データを投入する(ローカルの開発DBのみ)。
 * 実行: DATABASE_URL=file:./prisma/talmo-demo.db npx tsx prisma/seed-talmo.ts
 * 実在の法人・人物・口座は含まない。
 */
import "dotenv/config";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { PrismaBetterSQLite3 } from "@prisma/adapter-better-sqlite3";
import { DEMO_PASSWORD, seedDemo } from "../src/lib/talmo/demoData";

function resolveDbUrl(): string {
  const raw = process.env.DATABASE_URL ?? "file:./prisma/talmo-demo.db";
  const p = raw.replace(/^file:/, "");
  return path.isAbsolute(p) ? p : path.join(process.cwd(), p);
}

async function main() {
  if (process.env.NODE_ENV === "production" || process.env.RENDER === "true") {
    throw new Error("本番環境では実行できません。");
  }
  const db = new PrismaClient({ adapter: new PrismaBetterSQLite3({ url: resolveDbUrl() }) });
  if ((await db.company.count()) > 0) {
    console.log("架空データは投入済みです。スキップします。");
    return;
  }
  await seedDemo(db, { realHash: true });
  console.log("架空データを投入しました。試験ログインID: emp-a1 / mgr-a1 / pay-a ほか");
  console.log(`試験用パスワード: ${DEMO_PASSWORD}`);
  await db.$disconnect();
}

main().catch((e) => {
  console.error(e instanceof Error ? e.name : e);
  process.exit(1);
});
