/**
 * 切替マーカーの schemaMigrations 更新(追加migration適用後)。既定は plan(ファイル変更なし)。
 *
 *   npx tsx scripts/talmo-marker-upgrade.ts            # plan: 読み取り専用で検証し、確認値を表示
 *   TALMO_MARKER_UPGRADE_ACK='<planが表示した値>' npx tsx scripts/talmo-marker-upgrade.ts --apply
 *
 * 必須env: TALMO_BATCH_DATABASE_URL / TALMO_SOURCE_SQLITE_PATH / TALMO_SOURCE_SHA256 / TALMO_EXPECT_DB_HOST / TALMO_EXPECT_DB_NAME / TALMO_CUTOVER_MARKER_PATH
 * DBへは書かない。手順: docs/MANAGED_POSTGRES_CUTOVER_RUNBOOK.md §7-A
 */
import { runMarkerUpgrade } from "./lib/marker-upgrade";

async function main() {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== "--apply");
  if (unknown.length) throw new Error(`未知の引数: ${unknown.join(" ")}`);
  const r = await runMarkerUpgrade({ env: process.env, apply: args.includes("--apply"), log: (l) => console.log(l) });
  process.exit(r.exitCode);
}

main().catch((e) => {
  console.error(`[marker-upgrade] 失敗: ${(e instanceof Error ? e.message : String(e)).replace(/(postgres(?:ql)?:\/\/)[^\s/@]*@/gi, "$1***@")}`);
  process.exit(1);
});
