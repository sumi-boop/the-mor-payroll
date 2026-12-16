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
    // 試験用PostgreSQL DB(globalSetupが毎回作り直す)を共有するため、ファイルは直列で実行する
    fileParallelism: false,
    globalSetup: ["./tests/global-setup.ts"],
    testTimeout: 30000,
    hookTimeout: 90000,
    include: ["src/**/*.test.ts", "tests/**/*.test.ts"],
  },
});
