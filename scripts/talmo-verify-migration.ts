/**
 * 移行後の検証(読み取り専用)。1つでも不一致・失敗があれば終了コード1。何も書かない。
 *  1. データ: 移行元SQLite(SHA-256固定)と移行先 legacy スキーマを、件数・行内容ダイジェスト・月別給与合計で厳密比較
 *  2. 構成(任意。--admin-url-env を付けたとき): migration履歴・所有者・ロール属性・RLS/ポリシー・権限・アプリ/バッチの接続と最小権限
 *
 *   TALMO_BATCH_DATABASE_URL=... [TALMO_ADMIN_DATABASE_URL=... TALMO_APP_DB_PASSWORD=... TALMO_BATCH_DB_PASSWORD=...] \
 *   npx tsx scripts/talmo-verify-migration.ts --source <db> --expect-sha256 <64hex> --url-env TALMO_BATCH_DATABASE_URL \
 *     --expect-host <host> --expect-database <db> [--admin-url-env TALMO_ADMIN_DATABASE_URL]
 */
import { formatSummary, verifyLegacyData } from "./lib/legacy-migration";
import { parseTarget, redact, repoMigrations, secretsOf, verifyTarget } from "./lib/managed-db";

function parseArgs(argv: string[]) {
  const o: Record<string, string | undefined> = {};
  const valued = new Set(["--source", "--expect-sha256", "--url-env", "--admin-url-env", "--expect-host", "--expect-database"]);
  for (let i = 0; i < argv.length; i++) {
    if (!valued.has(argv[i])) throw new Error(`未知の引数: ${argv[i]}`);
    o[argv[i].slice(2)] = argv[++i];
  }
  if (!o["url-env"]) throw new Error("--url-env は必須です");
  return o;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const destUrl = process.env[a["url-env"]!];
  const adminUrl = a["admin-url-env"] ? process.env[a["admin-url-env"]] : undefined;
  const secrets = [...secretsOf(destUrl, adminUrl), process.env.TALMO_APP_DB_PASSWORD, process.env.TALMO_BATCH_DB_PASSWORD].filter((x): x is string => !!x);
  let failed = false;
  const out = (l: string) => console.log(redact(l, secrets));

  const data = await verifyLegacyData({ sourcePath: a.source, expectSha256: a["expect-sha256"], destUrl, expectHost: a["expect-host"], expectDatabase: a["expect-database"] });
  if (data.error) out(`[verify] NG データ: ${data.error}`);
  data.diffs.forEach((d) => out(`[verify] NG データ不一致: ${d}`));
  if (data.ok && data.summary) {
    out("[verify] OK データ: 移行元と移行先が完全に一致");
    formatSummary(data.summary).forEach((l) => out(`[verify] ${l}`));
  }
  if (!data.ok) failed = true;

  if (adminUrl) {
    const target = parseTarget(adminUrl, "管理接続URL", { host: a["expect-host"], database: a["expect-database"] });
    const checks = await verifyTarget(target, adminUrl, process.env.TALMO_APP_DB_PASSWORD, process.env.TALMO_BATCH_DB_PASSWORD, repoMigrations(), secrets);
    for (const c of checks) {
      out(`[verify] ${c.ok ? "OK" : "NG"} ${c.id}: ${c.detail}`);
      if (!c.ok) failed = true;
    }
  } else {
    out("[verify] 注意: --admin-url-env が無いため、構成(履歴・所有者・ロール・RLS・権限)の検証は行っていません");
  }

  out(failed ? "[verify] 結果: 不合格" : "[verify] 結果: 合格");
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(`[verify] 失敗: ${(e instanceof Error ? e.message : String(e)).replace(/(postgres(?:ql)?:\/\/)[^\s/@]*@/gi, "$1***@")}`);
  process.exit(1);
});
