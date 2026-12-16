/**
 * 旧給与アプリ(SQLite)→ PostgreSQL legacy スキーマ の一回限りの移行。既定は dry-run(書込なし)。
 * 移行先の接続ロールは talmo_batch(NOBYPASSRLS)。URLは環境変数に入れ、--url-env で名前だけ渡す。
 *
 *   TALMO_BATCH_DATABASE_URL=... npx tsx scripts/talmo-legacy-migrate.ts \
 *     --source /path/to/immutable-backup.db --expect-sha256 <64hex> \
 *     --url-env TALMO_BATCH_DATABASE_URL --expect-host <host> --expect-database <db> [--apply]
 *   適用には TALMO_LEGACY_MIGRATION_ACK='MIGRATE-TALMO-LEGACY-SQLITE:<host>/<db>:<sha256先頭12桁>' が必要。
 *
 * 手順書: docs/MANAGED_POSTGRES_CUTOVER_RUNBOOK.md。このスクリプトは切替・デプロイを行わない。
 */
import { LEGACY_ACK_ENV, runLegacyMigration } from "./lib/legacy-migration";

function parseArgs(argv: string[]) {
  const o: Record<string, string | boolean | undefined> = { apply: false };
  const valued = new Set(["--source", "--expect-sha256", "--url-env", "--expect-host", "--expect-database"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") o.apply = true;
    else if (valued.has(a)) o[a.slice(2)] = argv[++i];
    else throw new Error(`未知の引数: ${a}`);
  }
  if (!o["url-env"]) throw new Error("--url-env <移行先URLを入れた環境変数名> は必須です");
  return o;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const r = await runLegacyMigration({
    sourcePath: a.source as string | undefined,
    expectSha256: a["expect-sha256"] as string | undefined,
    destUrl: process.env[a["url-env"] as string],
    expectHost: a["expect-host"] as string | undefined,
    expectDatabase: a["expect-database"] as string | undefined,
    apply: a.apply === true,
    ack: process.env[LEGACY_ACK_ENV],
    log: (l) => console.log(l),
  });
  process.exit(r.exitCode);
}

main().catch((e) => {
  console.error(`[legacy-migrate] 失敗: ${(e instanceof Error ? e.message : String(e)).replace(/(postgres(?:ql)?:\/\/)[^\s/@]*@/gi, "$1***@")}`);
  process.exit(1);
});
