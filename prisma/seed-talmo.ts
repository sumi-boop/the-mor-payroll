/**
 * TALMO先行試験用の架空データを投入する(ローカルの開発DBのみ)。
 * 実行: DATABASE_URL=postgresql://<管理ロール>@127.0.0.1:<port>/<db> npx tsx prisma/seed-talmo.ts(ループバック以外には接続しない)
 * 実在の法人・人物・口座は含まない。
 */
import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { DEMO_PASSWORD, seedDemo } from "../src/lib/talmo/demoData";
import { assertLocalDisposableUrl } from "../scripts/lib/local-db";

async function main() {
  if (process.env.NODE_ENV === "production" || process.env.RENDER === "true") {
    throw new Error("本番環境では実行できません。");
  }
  const url = assertLocalDisposableUrl(process.env.DATABASE_URL).toString();
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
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
