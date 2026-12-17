/**
 * 本番の起動ラッパー(Render の startCommand)。初回は旧SQLiteの不変バックアップを移行・検証してマーカーを作り、
 * 以後は毎回、読み取り専用で起動前確認(移行元SHA・接続・migration履歴・legacy表定義)をしてから Next を起動する。失敗時は Next を起動しない(fail-closed)。
 *
 *   npx tsx scripts/talmo-start.ts               # 検証 → 起動
 *   npx tsx scripts/talmo-start.ts --check-only  # 検証・初回移行・マーカー作成まで。Next は起動しない(運用者の事前確認用)
 *
 * 必須env・手順: docs/MANAGED_POSTGRES_CUTOVER_RUNBOOK.md §7。SQLiteファイルは削除・上書きしない。
 */
import { runCutover } from "./lib/cutover";
import { formatIssues, validateRuntimeEnv } from "../src/lib/config/runtimeEnv";

async function main() {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== "--check-only");
  if (unknown.length) throw new Error(`未知の引数: ${unknown.join(" ")}`);
  // 起動前の環境検査(fail closed): 弱い秘密・TLSなしDB・captureメール・未保護の定時実行・管理URLの誤用があれば、何も実行せず停止する。値はログに出さない
  const envCheck = validateRuntimeEnv(process.env, { production: true, context: "wrapper" });
  for (const line of formatIssues(envCheck.issues)) console.error(`[startup] ${line}`);
  if (!envCheck.ok) {
    console.error("[startup] 環境変数の検査に失敗しました。移行・起動は行いません(docs/TALMO_DB_ACCESS_HARDENING_RUNBOOK.md §環境変数)");
    process.exit(2);
  }
  const r = await runCutover({ env: process.env, checkOnly: args.includes("--check-only"), log: (l) => console.log(l) });
  process.exit(r.exitCode);
}

main().catch((e) => {
  console.error(`[cutover] 失敗: ${(e instanceof Error ? e.message : String(e)).replace(/(postgres(?:ql)?:\/\/)[^\s/@]*@/gi, "$1***@")}`);
  process.exit(1);
});
