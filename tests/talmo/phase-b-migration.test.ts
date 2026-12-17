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
      const [sch] = await query<{ n: number }>(adminUrl, `SELECT count(*)::int AS n FROM pg_namespace WHERE nspname IN ('app_auth','app_guard','app_private','app_billing','app_notify')`);
      const [trg] = await query<{ n: number }>(adminUrl, `SELECT count(*)::int AS n FROM pg_trigger WHERE NOT tgisinternal`);
      const [tbl] = await query<{ n: number }>(adminUrl, `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname IN ('public','legacy') AND tablename <> '_prisma_migrations'`);
      return { rls: rls.n, policies: pol.n, helperSchemas: sch.n, triggers: trg.n, tables: tbl.n };
    };

    const applied = await state();
    expect(applied.tables).toBe(43); // companies + テナント表35(契約・課金2・個人情報1・振込先スナップショット1・通知4・招待/再設定2を含む) + legacy 7。処理済みWebhookの台帳(app_billing)・定時実行の記録(app_notify)は別スキーマで数えない
    expect(applied.rls).toBe(43);
    expect(applied.policies).toBe(83); // 75 + 通知系(notifications 2 / notification_deliveries 2 / notification_preferences 1 / user_contacts 1)+ 招待・再設定(account_invitations 1 / password_reset_tokens 1)+ 店長用の配信状態の閲覧1
    expect(applied.helperSchemas).toBe(5); // app_auth / app_guard / app_private / app_billing / app_notify
    expect(applied.triggers).toBe(62); // 50 + 通知系(法人不変4 + 配信の状態ガード1)+ 招待・再設定(法人不変2 + 同法人参照2 + 消費済み不変2)+ 退職でログイン不可1

    // ロールバック(9/9): 招待・パスワード再設定。最も新しいmigrationなので最初に外す。2回流しても失敗しない
    await exec(adminUrl, sql("prisma/rollback/20261217000600_account_invitations_password_reset.down.sql"));
    await exec(adminUrl, sql("prisma/rollback/20261217000600_account_invitations_password_reset.down.sql"));
    const withoutInvites = await state();
    expect(withoutInvites).toEqual({ rls: 41, policies: 80, helperSchemas: 5, triggers: 55, tables: 41 });
    expect((await query(adminUrl, `SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'app_auth' AND p.proname IN ('create_invitation','accept_invitation','complete_password_reset','request_password_reset','issue_password_reset','_can_manage_employee')`)).length).toBe(0);
    expect((await query(adminUrl, `SELECT to_regclass('public.account_invitations') AS a, to_regclass('public.password_reset_tokens') AS b`))[0]).toEqual({ a: null, b: null });
    await exec(adminUrl, sql("prisma/migrations/20261217000600_account_invitations_password_reset/migration.sql"));
    expect(await state()).toEqual(applied); // 再適用で元に戻る
    await exec(adminUrl, sql("prisma/rollback/20261217000600_account_invitations_password_reset.down.sql"));

    // ロールバック(8/9): 通知(受信箱・配信outbox・通知設定・連絡先)と提出締切の列。2回流しても失敗しない
    await exec(adminUrl, sql("prisma/rollback/20261217000500_notification_outbox.down.sql"));
    await exec(adminUrl, sql("prisma/rollback/20261217000500_notification_outbox.down.sql"));
    const withoutNotify = await state();
    expect(withoutNotify).toEqual({ rls: 37, policies: 75, helperSchemas: 4, triggers: 50, tables: 37 });
    expect((await query(adminUrl, `SELECT 1 FROM pg_namespace WHERE nspname = 'app_notify'`)).length).toBe(0);
    expect((await query(adminUrl, `SELECT 1 FROM information_schema.columns WHERE table_name = 'shift_periods' AND column_name = 'submitDeadline'`)).length).toBe(0);
    await exec(adminUrl, sql("prisma/migrations/20261217000500_notification_outbox/migration.sql"));
    await exec(adminUrl, sql("prisma/migrations/20261217000600_account_invitations_password_reset/migration.sql"));
    expect(await state()).toEqual(applied); // 再適用で元に戻る
    await exec(adminUrl, sql("prisma/rollback/20261217000600_account_invitations_password_reset.down.sql"));
    await exec(adminUrl, sql("prisma/rollback/20261217000500_notification_outbox.down.sql"));
    expect(await state()).toEqual(withoutNotify);

    // ロールバック(7/9): 確定版の振込先スナップショット(表・列・トリガー)。最も新しいmigrationなので最初に外す。2回流しても失敗しない
    await exec(adminUrl, sql("prisma/rollback/20261217000400_payroll_bank_snapshot.down.sql"));
    await exec(adminUrl, sql("prisma/rollback/20261217000400_payroll_bank_snapshot.down.sql"));
    const withoutSnapshot = await state();
    expect(withoutSnapshot).toEqual({ rls: 36, policies: 73, helperSchemas: 4, triggers: 46, tables: 36 });
    expect((await query(adminUrl, `SELECT 1 FROM pg_proc WHERE proname IN ('bank_snapshot_guard','payroll_run_bank_guard','payroll_line_bank_guard')`)).length).toBe(0);
    expect((await query(adminUrl, `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND column_name IN ('bankSnapshotVersion','bankProfileVersion')`)).length).toBe(0);
    expect((await query(adminUrl, `SELECT to_regclass('public.payroll_line_bank_snapshots') AS t`))[0]).toEqual({ t: null });
    await exec(adminUrl, sql("prisma/migrations/20261217000400_payroll_bank_snapshot/migration.sql"));
    expect(await state()).toEqual(withoutNotify); // 再適用で元に戻る(通知・招待は上で外し済み)
    await exec(adminUrl, sql("prisma/rollback/20261217000400_payroll_bank_snapshot.down.sql"));

    // ロールバック(6/7): 本人の個人情報の表。2回流しても失敗しない
    await exec(adminUrl, sql("prisma/rollback/20261217000300_employee_private_profile.down.sql"));
    await exec(adminUrl, sql("prisma/rollback/20261217000300_employee_private_profile.down.sql"));
    const withoutPrivate = await state();
    expect(withoutPrivate).toEqual({ rls: 35, policies: 70, helperSchemas: 4, triggers: 44, tables: 35 });
    expect((await query(adminUrl, `SELECT 1 FROM pg_proc WHERE proname = 'private_profile_guard'`)).length).toBe(0);
    expect((await query(adminUrl, `SELECT to_regclass('public.employee_private_profiles') AS t`))[0]).toEqual({ t: null });
    await exec(adminUrl, sql("prisma/migrations/20261217000300_employee_private_profile/migration.sql"));
    expect(await state()).toEqual(withoutSnapshot); // 再適用で元に戻る(振込先スナップショットは上で外し済み)
    await exec(adminUrl, sql("prisma/rollback/20261217000300_employee_private_profile.down.sql"));

    // ロールバック(5/6): 契約・課金(Stripe)の保存層。最も新しいmigrationなので最初に外す。2回流しても失敗しない(IF EXISTS)
    await exec(adminUrl, sql("prisma/rollback/20261217000200_billing_stripe.down.sql"));
    await exec(adminUrl, sql("prisma/rollback/20261217000200_billing_stripe.down.sql"));
    const withoutBilling = await state();
    expect(withoutBilling).toEqual({ rls: 33, policies: 66, helperSchemas: 3, triggers: 40, tables: 33 });
    expect((await query(adminUrl, `SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'app_billing' OR p.proname LIKE 'billing\\_%\\_guard'`)).length).toBe(0);
    expect((await query(adminUrl, `SELECT to_regclass('app_billing.webhook_events') AS t, to_regclass('public.billing_accounts') AS a, to_regclass('public.billing_checkout_sessions') AS c`))[0]).toEqual({ t: null, a: null, c: null });
    await exec(adminUrl, sql("prisma/migrations/20261217000200_billing_stripe/migration.sql"));
    expect(await state()).toEqual(withoutPrivate); // 再適用で、個人情報を外した直前の状態に戻る(個人情報は上で外し済み)
    await exec(adminUrl, sql("prisma/rollback/20261217000200_billing_stripe.down.sql"));

    // ロールバック(4/5): 曜日・時間帯別の必要人数の表を外す
    await exec(adminUrl, sql("prisma/rollback/20261217000100_weekday_time_staffing_requirements.down.sql"));
    const withoutStaffing = await state();
    expect(withoutStaffing.tables).toBe(32);
    expect(withoutStaffing.triggers).toBe(38);
    expect((await query(adminUrl, `SELECT 1 FROM pg_proc WHERE proname = 'forbid_overlapping_staffing'`)).length).toBe(0);
    await exec(adminUrl, sql("prisma/migrations/20261217000100_weekday_time_staffing_requirements/migration.sql"));
    expect(await state()).toEqual(withoutBilling); // 再適用で、課金を外した直前の状態に戻る(課金は上で外し済み)
    await exec(adminUrl, sql("prisma/rollback/20261217000100_weekday_time_staffing_requirements.down.sql"));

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
    await exec(adminUrl, sql("prisma/migrations/20261217000100_weekday_time_staffing_requirements/migration.sql"));
    await exec(adminUrl, sql("prisma/migrations/20261217000200_billing_stripe/migration.sql"));
    await exec(adminUrl, sql("prisma/migrations/20261217000300_employee_private_profile/migration.sql"));
    await exec(adminUrl, sql("prisma/migrations/20261217000400_payroll_bank_snapshot/migration.sql"));
    await exec(adminUrl, sql("prisma/migrations/20261217000500_notification_outbox/migration.sql"));
    await exec(adminUrl, sql("prisma/migrations/20261217000600_account_invitations_password_reset/migration.sql"));
    expect(await state()).toEqual(applied);

    await exec(adminUrl, sql("prisma/rollback/20261217000600_account_invitations_password_reset.down.sql"));
    await exec(adminUrl, sql("prisma/rollback/20261217000500_notification_outbox.down.sql"));
    await exec(adminUrl, sql("prisma/rollback/20261217000400_payroll_bank_snapshot.down.sql"));
    await exec(adminUrl, sql("prisma/rollback/20261217000300_employee_private_profile.down.sql"));

    await exec(adminUrl, sql("prisma/rollback/20261217000200_billing_stripe.down.sql"));
    await exec(adminUrl, sql("prisma/rollback/20261217000100_weekday_time_staffing_requirements.down.sql"));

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
