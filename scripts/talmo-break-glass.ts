/**
 * break-glass(二者承認の緊急解除)CLI。2FA回復・管理者ロックアウト時にだけ使う。画面・APIには同等の機能は無い(固定の裏口を作らない)。
 * 手順の詳細: docs/TALMO_BREAK_GLASS.md
 *
 * 承認の検証はDBが行う(app_auth.break_glass_execute)。信頼の起点は、DB管理ロールだけが登録する承認者2名のHMAC秘密(app_private。talmo_batch は読めない)。
 * 承認者が2名登録されるまで、break-glass は無効(DBが拒否する)。
 *
 * 承認者の準備(DB管理ロールの担当。承認者とは別の担当が行うこと):
 *   keygen            --out-dir <dir> --approver-id <id>                     承認者が自分の秘密を作る(承認者の端末だけに置く)
 *   register-approver --approver-id <id> --secret-file <file> [--execute]    DB管理ロールで登録(DATABASE_URL=管理ロール)。dry-run既定
 *   deactivate-approver --approver-id <id> [--execute]                       無効化
 *   list-approvers                                                           登録状況(ID・指紋・有効)。秘密は表示しない
 * 緊急解除:
 *   request  --company-id <id> --target-user <id> --action reset_two_factor|revoke_sessions --reason "<10文字以上>" --ticket <番号> --operator <名前> --out <file> [--valid-minutes 60]
 *   sign     --request <file> --approver-id <id> --secret-file <file>        承認者が内容を確認して署名(2名が別々に)
 *   execute  --request <file> --operator <名前> --target-user <id> --reason "<依頼と同じ>" --ticket <番号> --confirm "BREAK-GLASS <id>" [--execute] [--allow-production] [--verify-db]
 *
 * execute は既定で dry-run(形式の確認のみ。DBに接続しない)。--verify-db は TALMO_BATCH_DATABASE_URL(talmo_batch)でDBに検証させ、必ず巻き戻す(何も変更しない)。
 * --execute で実行(本番は --allow-production も必要)。秘密・DB接続情報は出力しない。
 */
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { batchClientConfig, describeUrl, isEncryptedMode, LOOPBACK } from "../src/lib/config/dbConfig";
import { isProductionEnv } from "../src/lib/config/runtimeEnv";
import { ACTIONS, APPROVER_ID_RE, confirmationFor, fingerprintOfSecret, generateApproverSecret, guardExecution, newRequest, SECRET_RE, signRequest, type BreakGlassAction, type RequestFile } from "./lib/break-glass";

const args = process.argv.slice(2);
const cmd = args[0];
function opt(name: string): string | undefined {
  const eq = args.find((x) => x.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined && !args[i + 1].startsWith("--") ? args[i + 1] : undefined;
}
const flag = (n: string) => args.includes(`--${n}`);
const need = (n: string): string => {
  const v = opt(n);
  if (!v) throw new Error(`--${n} が必要です`);
  return v;
};
const readReq = (file: string): RequestFile => JSON.parse(readFileSync(file, "utf8")) as RequestFile;

/** 秘密のファイルを読む(権限が緩ければ拒否。コマンドライン引数に秘密を渡さない) */
function readSecret(file: string): string {
  const f = path.resolve(file);
  if ((statSync(f).mode & 0o077) !== 0) throw new Error("秘密のファイルの権限が緩すぎます(chmod 600 にしてください)");
  const s = readFileSync(f, "utf8").trim();
  if (!SECRET_RE.test(s)) throw new Error("秘密のファイルの形式が不正です(64桁の16進)");
  return s;
}

function tlsOk(d: NonNullable<ReturnType<typeof describeUrl>>) {
  return LOOPBACK.has(d.host) || isEncryptedMode(d.sslmode);
}

async function adminClient(): Promise<{ client: Client; production: boolean }> {
  const url = process.env.DATABASE_URL;
  const d = describeUrl(url);
  if (!url || !d) throw new Error("DATABASE_URL(DB管理ロール)が未設定または不正です");
  if (d.user === "talmo_app" || d.user === "talmo_batch") throw new Error("承認者の登録には DB管理ロールが必要です(talmo_app / talmo_batch は不可)");
  if (!tlsOk(d)) throw new Error("DATABASE_URL にTLS(sslmode=require 以上)の指定がありません");
  const client = new Client(batchClientConfig(url, process.env, "batch"));
  await client.connect();
  return { client, production: isProductionEnv(process.env) || !LOOPBACK.has(d.host) };
}

async function main() {
  switch (cmd) {
    case "keygen": {
      const dir = path.resolve(need("out-dir"));
      const id = need("approver-id");
      if (!APPROVER_ID_RE.test(id)) throw new Error("--approver-id は英小文字・数字・ハイフンの3〜32文字です");
      const file = path.join(dir, `${id}.break-glass.secret`);
      if (existsSync(file)) throw new Error("同名の秘密が既にあります。上書きしません");
      const k = generateApproverSecret();
      writeFileSync(file, `${k.secretHex}\n`, { mode: 0o600 });
      chmodSync(file, 0o600);
      console.log(`秘密を作成しました: ${file}(承認者本人の端末だけに保管。共有・送信しない。登録のため、DB管理ロールの担当へ安全な経路で渡す)`);
      console.log(`指紋(sha256。公開してよい): ${k.fingerprint}`);
      return;
    }
    case "register-approver": {
      const id = need("approver-id");
      if (!APPROVER_ID_RE.test(id)) throw new Error("--approver-id は英小文字・数字・ハイフンの3〜32文字です");
      const secret = readSecret(need("secret-file"));
      const fp = fingerprintOfSecret(secret);
      console.log(`${flag("execute") ? "登録" : "dry-run"}: 承認者 ${id} 指紋 ${fp.slice(0, 16)}…`);
      if (!flag("execute")) {
        console.log("何も変更していません。--execute で登録します(本番は --allow-production も必要)");
        return;
      }
      const { client, production } = await adminClient();
      try {
        if (production && !flag("allow-production")) throw new Error("本番(または本番相当の接続先)では --allow-production が必要です");
        await client.query("INSERT INTO app_private.break_glass_approver (id, secret, fingerprint) VALUES ($1, decode($2, 'hex'), $3)", [id, secret, fp]);
        const n = (await client.query("SELECT count(*)::int AS n FROM app_private.break_glass_approver WHERE active")).rows[0].n as number;
        console.log(`登録しました。有効な承認者: ${n}名${n < 2 ? "(2名そろうまで break-glass は無効です)" : ""}`);
      } finally {
        await client.end();
      }
      return;
    }
    case "deactivate-approver": {
      const id = need("approver-id");
      if (!flag("execute")) {
        console.log(`dry-run: 承認者 ${id} を無効化します。何も変更していません。--execute で実行`);
        return;
      }
      const { client, production } = await adminClient();
      try {
        if (production && !flag("allow-production")) throw new Error("本番(または本番相当の接続先)では --allow-production が必要です");
        const r = await client.query("UPDATE app_private.break_glass_approver SET active = false WHERE id = $1", [id]);
        console.log(r.rowCount ? "無効化しました" : "該当の承認者がありません");
      } finally {
        await client.end();
      }
      return;
    }
    case "list-approvers": {
      const { client } = await adminClient();
      try {
        const r = await client.query("SELECT id, fingerprint, active, \"createdAt\" FROM app_private.break_glass_approver ORDER BY id");
        for (const x of r.rows) console.log(`${x.id}\t${(x.fingerprint as string).slice(0, 16)}…\t${x.active ? "有効" : "無効"}\t${(x.createdAt as Date).toISOString()}`);
        const n = r.rows.filter((x) => x.active).length;
        console.log(n >= 2 ? `有効な承認者: ${n}名` : `有効な承認者: ${n}名(2名そろうまで break-glass は無効です)`);
      } finally {
        await client.end();
      }
      return;
    }
    case "request": {
      const action = need("action") as BreakGlassAction;
      if (!ACTIONS.includes(action)) throw new Error(`--action は ${ACTIONS.join(" / ")} のいずれかです`);
      const req = newRequest({ companyId: need("company-id"), targetUserId: need("target-user"), action, reason: need("reason"), ticket: need("ticket"), operator: need("operator"), validityMinutes: Number(opt("valid-minutes") ?? "60") });
      const out = path.resolve(need("out"));
      if (existsSync(out)) throw new Error("出力先が既にあります。上書きしません");
      writeFileSync(out, JSON.stringify(req, null, 2), { mode: 0o600 });
      console.log(`依頼を作成しました: ${out}(期限 ${req.payload.expiresAt})`);
      console.log("承認者2名が、内容(対象・操作・理由・チケット・実行者)を確認したうえで、それぞれ sign を実行してください");
      return;
    }
    case "sign": {
      const file = path.resolve(need("request"));
      const req = readReq(file);
      const p = req.payload;
      console.log(`対象利用者: ${p.targetUserId} / 法人: ${p.companyId} / 操作: ${p.action} / チケット: ${p.ticket} / 実行者: ${p.operator}\n理由: ${p.reason}\n期限: ${p.expiresAt}`);
      const signed = signRequest(req, need("approver-id"), readSecret(need("secret-file")));
      writeFileSync(file, JSON.stringify(signed, null, 2), { mode: 0o600 });
      console.log(`承認を追加しました(現在の承認数: ${signed.approvals.length})`);
      return;
    }
    case "execute": {
      const req = readReq(path.resolve(need("request")));
      const url = process.env.TALMO_BATCH_DATABASE_URL;
      const d = describeUrl(url);
      const production = isProductionEnv(process.env) || !d || !LOOPBACK.has(d.host);
      const g = guardExecution({
        req,
        flags: { execute: flag("execute"), allowProduction: flag("allow-production"), targetUser: opt("target-user"), reason: opt("reason"), ticket: opt("ticket"), confirm: opt("confirm"), operator: opt("operator") },
        production,
      });
      if (!g.ok) {
        for (const p of g.problems) console.error(`[NG] ${p}`);
        process.exit(2);
      }
      const p = req.payload;
      const verifyDb = flag("verify-db");
      console.log(`${g.dryRun ? (verifyDb ? "DB検証(変更しない)" : "dry-run") : "実行"}: ${p.action} 対象=${p.targetUserId} 法人=${p.companyId} チケット=${p.ticket} 承認者=${g.approvals.map((a) => a.approverId).join(", ")}`);
      if (g.dryRun && !verifyDb) {
        console.log("形式の確認は通りました。承認(署名)の検証はDBが行います。--verify-db で、変更せずにDBへ検証させられます。");
        console.log(`実行するには --execute --confirm "${confirmationFor(p.targetUserId)}"${production ? " --allow-production" : ""} を付けてください(何も変更していません)`);
        return;
      }
      if (!url || !d || d.user !== "talmo_batch") throw new Error("TALMO_BATCH_DATABASE_URL(talmo_batch)が未設定、またはユーザーが talmo_batch ではありません");
      if (!tlsOk(d)) throw new Error("TALMO_BATCH_DATABASE_URL にTLS(sslmode=require 以上)の指定がありません");
      const client = new Client(batchClientConfig(url, process.env, "batch"));
      await client.connect();
      try {
        await client.query("BEGIN");
        const r = await client.query<{ id: string }>("SELECT app_auth.break_glass_execute($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) AS id", [
          p.companyId, p.targetUserId, p.action, p.reason, p.ticket, p.operator, p.nonce, p.expiresAt,
          g.approvals[0].approverId, g.approvals[0].signature, g.approvals[1].approverId, g.approvals[1].signature,
        ]);
        if (g.dryRun) {
          await client.query("ROLLBACK");
          console.log("DBが承認を検証しました(承認者2名・署名・期限・nonce)。何も変更していません(巻き戻しました)。");
          return;
        }
        await client.query("COMMIT");
        console.log(`実行しました。証跡ID: ${r.rows[0]?.id}(break_glass_events と監査ログに記録)`);
        console.log("次の作業: 本人へ新しい2FA設定を案内(再ログインで設定ページへ誘導されます) / チケットへ証跡IDを記録 / 事後レビュー");
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        // DBの拒否理由(承認者未登録・署名不一致・期限・再実行など)は短い定型文のみ。秘密・署名は含まれない
        throw new Error(`DBが実行を拒否しました: ${(e as Error).message.split("\n")[0]}`);
      } finally {
        await client.end();
      }
      return;
    }
    default:
      console.error("使い方: talmo-break-glass.ts keygen|register-approver|deactivate-approver|list-approvers|request|sign|execute (詳細は docs/TALMO_BREAK_GLASS.md)");
      process.exit(2);
  }
}

main().catch((e) => {
  console.error(`[break-glass] 失敗: ${(e instanceof Error ? e.message : String(e)).replace(/(postgres(?:ql)?:\/\/)[^\s/@]*@/gi, "$1***@")}`);
  process.exit(1);
});
