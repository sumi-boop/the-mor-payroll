/**
 * 商用共用基盤 Phase B: migration の適用・ロールバック・再適用の試験(ローカル使い捨てPostgreSQLの専用DB)。
 * 空のDBへ migrate deploy → RLS等を外すロールバック → 再適用 → baselineまで戻す、を実際に実行する。
 */
import { describe, it, expect, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { assertLocalDisposableUrl, bootstrapRoles, dropDatabase, recreateDatabase, urlWith, DEFAULT_LOCAL_APP_PASSWORD, DEFAULT_LOCAL_BATCH_PASSWORD } from "../../scripts/lib/local-db";

const DB = "talmo_migration_check";
const root = process.cwd();
const sql = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
const base = () => assertLocalDisposableUrl(process.env.DATABASE_URL).toString();

async function query<T = Record<string, unknown>>(url: string, text: string): Promise<T[]> {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    return (await c.query(text)).rows as T[];
  } finally {
    await c.end();
  }
}
async function exec(url: string, text: string) {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    await c.query(text);
  } finally {
    await c.end();
  }
}

afterAll(async () => {
  await dropDatabase(base(), DB);
});

describe("migration の適用とロールバック(空のDB)", () => {
  it("空のDBへ全migrationを適用でき、ロールバックSQLでRLS・関数・権限が外れ、再適用でき、baselineまで戻せる", async () => {
    const adminUrl = urlWith(base(), { database: DB });
    await recreateDatabase(base(), DB);
    await bootstrapRoles(base(), { app: DEFAULT_LOCAL_APP_PASSWORD, batch: DEFAULT_LOCAL_BATCH_PASSWORD });
    const deploy = () => execFileSync("npx", ["prisma", "migrate", "deploy"], { env: { ...process.env, DATABASE_URL: adminUrl }, stdio: "pipe" });
    deploy();

    const state = async () => {
      const [rls] = await query<{ n: number }>(adminUrl, `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'r' AND n.nspname IN ('public','legacy') AND c.relrowsecurity`);
      const [pol] = await query<{ n: number }>(adminUrl, `SELECT count(*)::int AS n FROM pg_policy`);
      const [sch] = await query<{ n: number }>(adminUrl, `SELECT count(*)::int AS n FROM pg_namespace WHERE nspname IN ('app_auth','app_guard','app_private')`);
      const [trg] = await query<{ n: number }>(adminUrl, `SELECT count(*)::int AS n FROM pg_trigger WHERE NOT tgisinternal`);
      const [tbl] = await query<{ n: number }>(adminUrl, `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname IN ('public','legacy') AND tablename <> '_prisma_migrations'`);
      return { rls: rls.n, policies: pol.n, helperSchemas: sch.n, triggers: trg.n, tables: tbl.n };
    };

    const applied = await state();
    expect(applied.tables).toBe(32); // companies + テナント表24 + legacy 7
    expect(applied.rls).toBe(32);
    expect(applied.policies).toBe(64); // app用32 + batch用32(NOBYPASSRLSのbatchは専用ポリシーで system コンテキスト内だけ読み書き)
    expect(applied.helperSchemas).toBe(3);
    expect(applied.triggers).toBe(38); // 法人不変24 + 同法人参照12 + loginId重複2

    // ロールバック(3/3 → 2/2): batch用ポリシー、続いてRLS・トリガー・関数・権限を外す。表は残る
    await exec(adminUrl, sql("prisma/rollback/20261216000400_phase_b_migration_history_probe.down.sql"));
    await exec(adminUrl, sql("prisma/rollback/20261216000300_phase_b_batch_no_bypass.down.sql"));
    expect((await state()).policies).toBe(32);
    await exec(adminUrl, sql("prisma/rollback/20261216000200_phase_b_rls_roles.down.sql"));
    expect(await state()).toEqual({ rls: 0, policies: 0, helperSchemas: 0, triggers: 0, tables: 32 });

    // 再適用(SQLファイルそのもの)で元の状態に戻る
    await exec(adminUrl, sql("prisma/migrations/20261216000200_phase_b_rls_roles/migration.sql"));
    await exec(adminUrl, sql("prisma/migrations/20261216000300_phase_b_batch_no_bypass/migration.sql"));
    await exec(adminUrl, sql("prisma/migrations/20261216000400_phase_b_migration_history_probe/migration.sql"));
    expect(await state()).toEqual(applied);

    // baselineまで戻す(全データ削除)
    await exec(adminUrl, sql("prisma/rollback/20261216000400_phase_b_migration_history_probe.down.sql"));
    await exec(adminUrl, sql("prisma/rollback/20261216000300_phase_b_batch_no_bypass.down.sql"));
    await exec(adminUrl, sql("prisma/rollback/20261216000200_phase_b_rls_roles.down.sql"));
    await exec(adminUrl, sql("prisma/rollback/20261216000100_phase_b_postgres_baseline.down.sql"));
    expect(await state()).toEqual({ rls: 0, policies: 0, helperSchemas: 0, triggers: 0, tables: 0 });
  });

  it("ロール(talmo_app)が無いDBでは、RLS migration が分かりやすく止まる(migration用ロールにロール作成権限を要求しない設計)", () => {
    const text = sql("prisma/migrations/20261216000200_phase_b_rls_roles/migration.sql");
    expect(text).toMatch(/role talmo_app が未作成です/);
    expect(text).not.toMatch(/CREATE ROLE/i);
    expect(sql("prisma/ops/roles.sql")).toMatch(/NOBYPASSRLS/);
    const code = (rel: string) => sql(rel).split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    expect(code("prisma/ops/roles.sql")).not.toMatch(/(?<!NO)BYPASSRLS/); // どのロールにもBYPASSRLSを付与しない(コメント行を除く)
    expect(code("prisma/migrations/20261216000300_phase_b_batch_no_bypass/migration.sql")).not.toMatch(/CREATE ROLE|ALTER ROLE|BYPASSRLS/i);
    expect(sql("prisma/ops/roles.sql")).not.toMatch(/PASSWORD/i);
  });
});
