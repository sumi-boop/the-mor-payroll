/**
 * マネージドPostgreSQL(Render等)の bootstrap。ローカル使い捨て用の talmo-db-bootstrap.ts とは別物。
 * 既定は計画(書込なし)。適用には --apply と 確認値の環境変数 TALMO_MANAGED_BOOTSTRAP_ACK が必要。
 *
 *   # 計画(何も書かない)
 *   DATABASE_URL=... TALMO_APP_DB_PASSWORD=... TALMO_BATCH_DB_PASSWORD=... \
 *     npx tsx scripts/talmo-managed-bootstrap.ts --url-env DATABASE_URL --expect-host <host> --expect-database <db>
 *   # 適用
 *     ... TALMO_MANAGED_BOOTSTRAP_ACK='APPLY-TALMO-MANAGED-BOOTSTRAP:<host>/<db>' ... --apply
 *
 * 手順書: docs/MANAGED_POSTGRES_CUTOVER_RUNBOOK.md。このスクリプトはデプロイも本番切替も行わない。
 */
import { BOOTSTRAP_ACK_ENV, runManagedBootstrap } from "./lib/managed-db";

function parseArgs(argv: string[]) {
  const out = { apply: false, urlEnv: undefined as string | undefined, expectHost: undefined as string | undefined, expectDatabase: undefined as string | undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") out.apply = true;
    else if (a === "--url-env") out.urlEnv = argv[++i];
    else if (a === "--expect-host") out.expectHost = argv[++i];
    else if (a === "--expect-database") out.expectDatabase = argv[++i];
    else throw new Error(`未知の引数: ${a}`);
  }
  if (!out.urlEnv) throw new Error("--url-env <管理接続URLを入れた環境変数名> は必須です(URLを引数に直接書かない)");
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = await runManagedBootstrap({
    adminUrl: process.env[args.urlEnv!],
    expectHost: args.expectHost,
    expectDatabase: args.expectDatabase,
    apply: args.apply,
    ack: process.env[BOOTSTRAP_ACK_ENV],
    env: process.env,
    log: (l) => console.log(l),
  });
  process.exit(result.exitCode);
}

main().catch((e) => {
  console.error(`[managed-bootstrap] 失敗: ${(e instanceof Error ? e.message : String(e)).replace(/(postgres(?:ql)?:\/\/)[^\s/@]*@/gi, "$1***@")}`);
  process.exit(1);
});
