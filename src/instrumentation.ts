/**
 * Next の起動時フック。本番(NODE_ENV=production)では、環境変数の安全性を検査し、不備があればサーバーを起動させない(fail closed)。
 * ビルド時(next build)は実行しない。検査の中身・理由は src/lib/config/runtimeEnv.ts。秘密の値はログに出さない。
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  const { isProductionEnv, validateRuntimeEnv, formatIssues, RuntimeEnvError } = await import("@/lib/config/runtimeEnv");
  if (!isProductionEnv(process.env)) return;
  const r = validateRuntimeEnv(process.env, { context: "runtime" });
  for (const line of formatIssues(r.issues)) console.error(`[startup] ${line}`);
  if (!r.ok) throw new RuntimeEnvError(r.issues);
}
