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

async function main() {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== "--check-only");
  if (unknown.length) throw new Error(`未知の引数: ${unknown.join(" ")}`);
  const r = await runCutover({ env: process.env, checkOnly: args.includes("--check-only"), log: (l) => console.log(l) });
  process.exit(r.exitCode);
}

main().catch((e) => {
  console.error(`[cutover] 失敗: ${(e instanceof Error ? e.message : String(e)).replace(/(postgres(?:ql)?:\/\/)[^\s/@]*@/gi, "$1***@")}`);
  process.exit(1);
});
