import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
      "server-only": path.resolve(__dirname, "tests/shims/server-only.ts"),
    },
  },
  test: {
    environment: "node",
    // 既存の業務API試験は契約なしで動かす(明示的な false。本番は未設定=制限する(fail closed))。制限の試験は個別に true を指定する
    env: { TALMO_ENFORCE_SUBSCRIPTION: "false" },
    // 試験用PostgreSQL DB(globalSetupが毎回作り直す)を共有するため、ファイルは直列で実行する
    fileParallelism: false,
    globalSetup: ["./tests/global-setup.ts"],
    testTimeout: 30000,
    hookTimeout: 90000,
    include: ["src/**/*.test.ts", "tests/**/*.test.ts"],
  },
});
