/**
 * 本番相当の環境変数の事前検査(何にも接続せず、何も書かない)。デプロイ前・Render設定変更後の確認用。
 *
 *   npx tsx scripts/talmo-check-env.ts                 # 現在の環境変数を検査(production 相当で)
 *   npx tsx scripts/talmo-check-env.ts --context=wrapper   # 起動ラッパー用(バッチ用URLを許す)
 *   npx tsx scripts/talmo-check-env.ts --env-file=<path>   # dotenv形式のファイルを読む(値は表示しない)
 *
 * 出力: 問題のコードと環境変数の「名前」だけ。秘密の値・接続文字列は出力しない。終了コード 0=問題なし / 1=エラーあり / 2=使い方の誤り。
 */
import fs from "node:fs";
import { parse } from "dotenv";
import { describeUrl } from "../src/lib/config/dbConfig";
import { formatIssues, validateRuntimeEnv } from "../src/lib/config/runtimeEnv";

const args = process.argv.slice(2);
let context: "runtime" | "wrapper" = "runtime";
let env: NodeJS.ProcessEnv = process.env;
for (const a of args) {
  if (a === "--context=wrapper") context = "wrapper";
  else if (a === "--context=runtime") context = "runtime";
  else if (a.startsWith("--env-file=")) env = parse(fs.readFileSync(a.slice("--env-file=".length), "utf8")) as NodeJS.ProcessEnv;
  else {
    console.error(`未知の引数: ${a.startsWith("--env-file") ? "--env-file" : a}`);
    process.exit(2);
  }
}
const r = validateRuntimeEnv(env, { production: true, context });
const app = describeUrl(env.APP_DATABASE_URL);
console.log(`検査対象: production 相当 / context=${context}`);
if (app) console.log(`APP_DATABASE_URL: host=${app.host} db=${app.database} user=${app.user} sslmode=${app.sslmode ?? "(指定なし)"}`);
for (const line of formatIssues(r.issues)) console.log(line);
console.log(r.ok ? "結果: OK(エラーなし)" : "結果: NG(エラーあり。上の項目を修正してください)");
process.exit(r.ok ? 0 : 1);
