/**
 * 店長への「給与管理(TALMOの給与ワークスペース)」の付与・取消。DB管理ロール(DATABASE_URL)だけが実行できる。
 * 画面・API・アプリのロール(talmo_app / talmo_batch)には同等の機能が無い(自己付与の経路を作らない)。
 *
 *   list                                                    付与済みの一覧(利用者ID・ログインID・法人ID・付与日。氏名・秘密は出さない)
 *   grant  --login-id <id> --reason "<根拠。1〜200文字>" [--execute] [--allow-production]
 *   revoke --login-id <id> [--execute] [--allow-production]
 *
 * grant / revoke は既定で dry-run(対象の検証だけ。何も変更しない)。--execute で1トランザクションで実行する。
 * 対象は「有効な店長(role = manager)」だけ。付与・取消は対象の既存セッションを失効させる(次のログインで反映。2FAも再度必要)。
 * 変更はDBのトリガーが audit_logs に残す(個人情報なし)。本番(ループバック以外)は --allow-production も必要。
 */
import { Client } from "pg";
import { batchClientConfig, describeUrl, isEncryptedMode, LOOPBACK } from "../src/lib/config/dbConfig";
import { isProductionEnv } from "../src/lib/config/runtimeEnv";

const args = process.argv.slice(2);
const cmd = args[0];
function opt(name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined && !args[i + 1].startsWith("--") ? args[i + 1] : undefined;
}
const flag = (n: string) => args.includes(`--${n}`);

async function adminClient(): Promise<{ client: Client; production: boolean }> {
  const url = process.env.DATABASE_URL;
  const d = describeUrl(url);
  if (!url || !d) throw new Error("DATABASE_URL(DB管理ロール)が未設定または不正です");
  if (d.user === "talmo_app" || d.user === "talmo_batch") throw new Error("付与・取消には DB管理ロールが必要です(talmo_app / talmo_batch は不可)");
  if (!(LOOPBACK.has(d.host) || isEncryptedMode(d.sslmode))) throw new Error("DATABASE_URL にTLS(sslmode=require 以上)の指定がありません");
  const client = new Client(batchClientConfig(url, process.env, "batch"));
  await client.connect();
  return { client, production: isProductionEnv(process.env) || !LOOPBACK.has(d.host) };
}

async function main() {
  if (cmd !== "list" && cmd !== "grant" && cmd !== "revoke") throw new Error("使い方: list | grant --login-id <id> --reason <根拠> | revoke --login-id <id>(--execute で実行)");
  const { client, production } = await adminClient();
  try {
    if (cmd === "list") {
      const r = await client.query(`SELECT u.id AS "userId", u."loginId", g."companyId", g."grantedAt", u.role, u."isActive" FROM public.user_payroll_access g JOIN public.users u ON u.id = g."userId" AND u."companyId" = g."companyId" ORDER BY g."grantedAt"`);
      console.log(JSON.stringify(r.rows, null, 2));
      return;
    }
    const loginId = opt("login-id");
    if (!loginId) throw new Error("--login-id が必要です");
    const execute = flag("execute");
    if (execute && production && !flag("allow-production")) throw new Error("本番のDBへの実行には --allow-production が必要です");
    await client.query("BEGIN");
    try {
      // 対象の利用者行を先にロックする(役割変更・無効化と直列化)。以降の検証はロック後の現在値で行う
      const u = await client.query(`SELECT id, "companyId", role, "isActive" FROM public.users WHERE "loginId" = $1 FOR NO KEY UPDATE`, [loginId]);
      if (u.rows.length !== 1) throw new Error("対象の利用者が見つかりません");
      const user = u.rows[0] as { id: string; companyId: string; role: string; isActive: boolean };
      const has = (await client.query(`SELECT 1 FROM public.user_payroll_access WHERE "userId" = $1`, [user.id])).rows.length > 0;
      if (cmd === "grant") {
        const reason = opt("reason")?.trim();
        if (!reason || reason.length > 200) throw new Error("--reason(根拠。1〜200文字。個人情報を入れない)が必要です");
        if (user.role !== "manager" || !user.isActive) throw new Error("付与できるのは有効な店長だけです");
        if (has) throw new Error("すでに付与されています");
        const stores = (await client.query(`SELECT count(*)::int AS n FROM public.store_managers WHERE "userId" = $1 AND "companyId" = $2`, [user.id, user.companyId])).rows[0].n as number;
        console.log(`対象: 有効な店長(担当店舗 ${stores} 件)${stores === 0 ? " ※担当店舗がありません" : ""}`);
        await client.query(`INSERT INTO public.user_payroll_access ("userId", "companyId", reason) VALUES ($1, $2, $3)`, [user.id, user.companyId, reason]);
      } else {
        if (!has) throw new Error("付与されていません");
        await client.query(`DELETE FROM public.user_payroll_access WHERE "userId" = $1 AND "companyId" = $2`, [user.id, user.companyId]);
      }
      if (execute) {
        await client.query("COMMIT");
        console.log(`${cmd === "grant" ? "付与" : "取消"}しました(対象の既存セッションは失効します)`);
      } else {
        await client.query("ROLLBACK");
        console.log("dry-run: 検証のみで何も変更していません。--execute で実行します");
      }
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    }
  } finally {
    await client.end();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : "失敗しました");
  process.exit(1);
});
