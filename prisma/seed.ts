/**
 * 初期管理者ユーザーを作成するシードスクリプト。
 * 実行: npm run db:seed
 *
 * 環境変数 ADMIN_LOGIN_ID / ADMIN_PASSWORD が指定されていればそれを使用し、
 * ローカル開発で指定がなければ既定値を使用する。本番環境では両方必須。
 * 本番運用前に必ずパスワードを変更すること。
 */
import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import bcrypt from "bcryptjs";

// 旧給与アプリの初期管理者(legacy.users)を作る。オンボーディング相当の操作なので、管理ロールの DATABASE_URL で接続する
// (アプリ通常ロール talmo_app の APP_DATABASE_URL ではない)。
async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL が未設定です");
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });

  if (
    (process.env.NODE_ENV === "production" || process.env.RENDER === "true") &&
    (!process.env.ADMIN_LOGIN_ID || !process.env.ADMIN_PASSWORD)
  ) {
    throw new Error("本番環境では ADMIN_LOGIN_ID と ADMIN_PASSWORD の設定が必須です。");
  }

  const loginId = process.env.ADMIN_LOGIN_ID ?? "admin";
  const password = process.env.ADMIN_PASSWORD ?? "ChangeMe123!";
  const name = process.env.ADMIN_NAME ?? "管理者";

  const existing = await prisma.legacyUser.findUnique({ where: { loginId } });
  if (existing) {
    console.log(`ユーザー "${loginId}" は既に存在します。スキップします。`);
    await prisma.$disconnect();
    return;
  }

  const passwordHash = await bcrypt.hash(password, 12);
  await prisma.legacyUser.create({
    data: {
      loginId,
      name,
      passwordHash,
      role: "admin",
    },
  });

  console.log("========================================");
  console.log("初期管理者ユーザーを作成しました。");
  console.log(`  ログインID: ${loginId}`);
  console.log(`  パスワード: ${password}`);
  console.log("  ログイン後、必ずパスワードを変更してください。");
  console.log("========================================");

  await prisma.$disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
