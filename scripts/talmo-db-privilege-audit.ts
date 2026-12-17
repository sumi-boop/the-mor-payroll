/**
 * DB権限の点検(読み取りのみ)。最小権限の方針からのずれを一覧にする。値や行は読まない。
 *   npx tsx scripts/talmo-db-privilege-audit.ts [--strict]
 * 環境変数: TALMO_AUDIT_DATABASE_URL(カタログを読める管理ロール。本番ならTLS必須)。--strict は注意(warn)も失敗にする。
 * 終了コード: 0=問題なし / 1=問題あり / 2=使い方
 */
import { Client } from "pg";
import { batchClientConfig, describeUrl, isEncryptedMode, LOOPBACK } from "../src/lib/config/dbConfig";
import { auditPrivileges } from "./lib/privilege-audit";

async function main() {
  const url = process.env.TALMO_AUDIT_DATABASE_URL;
  const d = describeUrl(url);
  if (!url || !d) { console.error("TALMO_AUDIT_DATABASE_URL が未設定または不正です"); process.exit(2); }
  if (!LOOPBACK.has(d.host) && !isEncryptedMode(d.sslmode)) { console.error("TALMO_AUDIT_DATABASE_URL にTLS(sslmode=require 以上)の指定がありません"); process.exit(2); }
  const c = new Client(batchClientConfig(url, process.env, "batch"));
  await c.connect();
  try {
    await c.query("SET default_transaction_read_only = on");
    const f = await auditPrivileges(c);
    for (const x of f) console.log(`[${x.level === "error" ? "NG" : "注意"}] ${x.code}: ${x.message}`);
    const bad = f.filter((x) => x.level === "error" || process.argv.includes("--strict"));
    console.log(bad.length ? `結果: 要対応 ${bad.length}件` : f.length ? "結果: 重大な問題なし(注意あり)" : "結果: 問題なし");
    process.exit(bad.length ? 1 : 0);
  } finally {
    await c.end();
  }
}
main().catch((e) => { console.error(`[db-audit] 失敗: ${(e instanceof Error ? e.message : String(e)).replace(/(postgres(?:ql)?:\/\/)[^\s/@]*@/gi, "$1***@")}`); process.exit(2); });
