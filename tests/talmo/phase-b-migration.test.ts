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
      const [sch] = await query<{ n: number }>(adminUrl, `SELECT count(*)::int AS n FROM pg_namespace WHERE nspname IN ('app_auth','app_guard','app_private','app_billing','app_notify','app_punch')`);
      const [trg] = await query<{ n: number }>(adminUrl, `SELECT count(*)::int AS n FROM pg_trigger WHERE NOT tgisinternal`);
      const [tbl] = await query<{ n: number }>(adminUrl, `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname IN ('public','legacy') AND tablename <> '_prisma_migrations'`);
      return { rls: rls.n, policies: pol.n, helperSchemas: sch.n, triggers: trg.n, tables: tbl.n };
    };

    // 2026-12-24 の後半4件(店長の給与管理付与・パスキー・兼用メール登録・店舗の並び順)。最も新しいmigrationなので最初に新しい順で外す。
    // 外した後の状態は、このmigration群が無かった時点(下の固定件数の試験が前提にしてきた状態)と一致する。2回流しても失敗しない。再適用で元に戻る
    const latest = ["20261225000100_company_user_contact", "20261224000600_store_staff_order", "20261224000500_recovery_email_registration", "20261224000400_admin_passkeys", "20261224000300_manager_payroll_access"];
    const fullState = await state();
    for (const m of latest) {
      await exec(adminUrl, sql(`prisma/rollback/${m}.down.sql`));
      await exec(adminUrl, sql(`prisma/rollback/${m}.down.sql`));
    }
    const latestPresence = () => query(adminUrl, `SELECT
      to_regclass('public.user_payroll_access') IS NOT NULL AS payroll_access,
      to_regclass('public.admin_passkeys') IS NOT NULL AS passkeys,
      to_regclass('public.admin_passkey_challenges') IS NOT NULL AS passkey_challenges,
      to_regclass('public.recovery_email_proposals') IS NOT NULL AS recovery_email,
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'stores' AND column_name = 'staffOrder') AS staff_order,
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'user_contacts' AND column_name = 'profileLinkedAt') AS profile_linked`);
    const allGone = { payroll_access: false, passkeys: false, passkey_challenges: false, recovery_email: false, staff_order: false, profile_linked: false };
    expect((await latestPresence())[0]).toEqual(allGone);
    const withoutLatest = await state();
    expect(withoutLatest.tables).toBeLessThan(fullState.tables);
    for (const m of [...latest].reverse()) await exec(adminUrl, sql(`prisma/migrations/${m}/migration.sql`));
    expect((await latestPresence())[0]).toEqual({ payroll_access: true, passkeys: true, passkey_challenges: true, recovery_email: true, staff_order: true, profile_linked: true });
    expect(await state()).toEqual(fullState); // 再適用で元に戻る
    for (const m of latest) await exec(adminUrl, sql(`prisma/rollback/${m}.down.sql`));
    expect(await state()).toEqual(withoutLatest);

    // 未公開の下書き: 下書きが残る間はロールバックが何も変えずに失敗し、無くなれば列が外れ、再適用で既定 false の列が戻る
    const draftRollback = sql("prisma/rollback/20261224000200_shift_assignment_drafts.down.sql");
    const draftColumn = () => query(adminUrl, `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'shift_assignments' AND column_name = 'isDraft'`);
    expect((await draftColumn())[0]).toEqual({ n: 1 });
    // 試験専用のダミー下書き(親の行は作らないので外部キーは一時的に無効にして挿入・削除する)
    const draftFixture = async (stmt: string) => {
      const c = new Client({ connectionString: adminUrl });
      await c.connect();
      try {
        await c.query("SET session_replication_role = replica");
        await c.query(stmt);
      } finally {
        await c.end();
      }
    };
    const draftRows = () => query(adminUrl, `SELECT id, "isDraft" FROM public.shift_assignments ORDER BY id`);
    await draftFixture(`INSERT INTO public.shift_assignments (id, "companyId", "periodId", "storeId", "employeeId", date, slot, "startAt", "endAt", "isDraft", "updatedAt") VALUES ('rollback-dummy-draft', 'c', 'p', 's', 'e', '2026-12-24', 1, now(), now() + interval '1 hour', true, now())`);
    await expect(exec(adminUrl, draftRollback)).rejects.toThrow(/rollback aborted/);
    expect((await draftColumn())[0]).toEqual({ n: 1 });
    expect(await draftRows()).toEqual([{ id: "rollback-dummy-draft", isDraft: true }]);
    await draftFixture(`DELETE FROM public.shift_assignments WHERE id = 'rollback-dummy-draft'`);
    await exec(adminUrl, draftRollback);
    await exec(adminUrl, draftRollback);
    expect((await draftColumn())[0]).toEqual({ n: 0 });
    await exec(adminUrl, sql("prisma/migrations/20261224000200_shift_assignment_drafts/migration.sql"));
    expect((await draftColumn())[0]).toEqual({ n: 1 });
    await exec(adminUrl, draftRollback);

    // 勤務時間の刻み: 列とCHECK制約はロールバックで外れ、再適用で戻る(4値以外は拒否、nullは許可)
    const stepRollback = sql("prisma/rollback/20261224000100_store_shift_time_step.down.sql");
    const stepColumn = () => query(adminUrl, `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'stores' AND column_name = 'shiftTimeStepMinutes'`);
    const stepCheck = () => query(adminUrl, `SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'stores_shift_time_step_check'`);
    expect([(await stepColumn())[0], (await stepCheck())[0]]).toEqual([{ n: 1 }, { n: 1 }]);
    await exec(adminUrl, stepRollback);
    await exec(adminUrl, stepRollback);
    expect([(await stepColumn())[0], (await stepCheck())[0]]).toEqual([{ n: 0 }, { n: 0 }]);
    await exec(adminUrl, sql("prisma/migrations/20261224000100_store_shift_time_step/migration.sql"));
    expect([(await stepColumn())[0], (await stepCheck())[0]]).toEqual([{ n: 1 }, { n: 1 }]);
    await exec(adminUrl, stepRollback);

    const holidayRollback = sql("prisma/rollback/20261223000100_employee_legal_holidays.down.sql");
    const holidayExists = () => query(adminUrl, "SELECT to_regclass('public.employee_legal_holidays') IS NOT NULL AS present");
    expect((await holidayExists())[0]).toEqual({ present: true });
    await exec(adminUrl, holidayRollback);
    expect((await holidayExists())[0]).toEqual({ present: false });
    await exec(adminUrl, sql("prisma/migrations/20261223000100_employee_legal_holidays/migration.sql"));
    expect((await holidayExists())[0]).toEqual({ present: true });
    await exec(adminUrl, holidayRollback);

    const commuteRollback = sql("prisma/rollback/20261221000100_commute_requests.down.sql");
    const commuteGuardRollback = sql("prisma/rollback/20261221000200_commute_company_guard.down.sql");
    const commuteExists = () => query(adminUrl, "SELECT to_regclass('public.commute_requests') IS NOT NULL AS present");
    expect((await commuteExists())[0]).toEqual({ present: true });
    await exec(adminUrl, commuteGuardRollback);
    await exec(adminUrl, commuteRollback);
    expect((await commuteExists())[0]).toEqual({ present: false });
    await exec(adminUrl, sql("prisma/migrations/20261221000100_commute_requests/migration.sql"));
    await exec(adminUrl, sql("prisma/migrations/20261221000200_commute_company_guard/migration.sql"));
    expect((await commuteExists())[0]).toEqual({ present: true });
    await exec(adminUrl, commuteGuardRollback);
    await exec(adminUrl, commuteRollback);

    await exec(adminUrl, sql("prisma/rollback/20261219000900_slot_punch_corrections.down.sql"));
    const coverRollback = sql("prisma/rollback/20261219000800_shift_cover_requests.down.sql");
    const coverExists = () => query(adminUrl, "SELECT to_regclass('public.shift_cover_requests') IS NOT NULL AS present");
    expect((await coverExists())[0]).toEqual({ present: true });
    await exec(adminUrl, coverRollback);
    expect((await coverExists())[0]).toEqual({ present: false });
    await exec(adminUrl, sql("prisma/migrations/20261219000800_shift_cover_requests/migration.sql"));
    expect((await coverExists())[0]).toEqual({ present: true });
    await exec(adminUrl, coverRollback);
    await exec(adminUrl, sql("prisma/rollback/20261219000700_multiple_same_day_shifts.down.sql"));

    // 予定休憩と支給方法は既存の表への列追加だけ。ロールバックを繰り返しても安全。
    const plannedColumns = () => query(adminUrl, `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public'
      AND table_name IN ('shift_assignments', 'fixed_shifts', 'pay_terms')
      AND column_name IN ('plannedBreakMinutes', 'plannedBreakStartTime', 'previewPaymentMethod')`);
    expect(await plannedColumns()).toHaveLength(5);
    const plannedRollback = sql("prisma/rollback/20261219000100_planned_shift_breaks.down.sql");
    await exec(adminUrl, plannedRollback);
    await exec(adminUrl, plannedRollback);
    expect(await plannedColumns()).toHaveLength(0);
    await exec(adminUrl, sql("prisma/migrations/20261219000100_planned_shift_breaks/migration.sql"));
    expect(await plannedColumns()).toHaveLength(5);
    await exec(adminUrl, plannedRollback);

    // 本人宛て再設定では、DB関数の追加・権限とロールバックを確認する。
    const ownReset = "app_auth.request_own_password_reset(text,text,timestamptz,text,text,text,integer)";
    const ownResetExists = () => query<{ present: boolean }>(adminUrl, `SELECT to_regprocedure('${ownReset}') IS NOT NULL AS present`);
    expect((await ownResetExists())[0]?.present).toBe(true);
    expect((await query(adminUrl, `SELECT
      has_function_privilege('talmo_app','${ownReset}','EXECUTE') AS app,
      has_function_privilege('talmo_batch','${ownReset}','EXECUTE') AS batch,
      EXISTS (SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
        WHERE p.oid = to_regprocedure('${ownReset}') AND a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public`
    ))[0]).toEqual({ app: true, batch: false, public: false });
    await exec(adminUrl, sql("prisma/rollback/20261217001100_own_password_reset_request.down.sql"));
    await exec(adminUrl, sql("prisma/rollback/20261217001100_own_password_reset_request.down.sql"));
    expect((await ownResetExists())[0]?.present).toBe(false);
    await exec(adminUrl, sql("prisma/migrations/20261217001100_own_password_reset_request/migration.sql"));
    expect((await ownResetExists())[0]?.present).toBe(true);
    await exec(adminUrl, sql("prisma/rollback/20261217001100_own_password_reset_request.down.sql"));

    // 端末保持(20261217001000)までの表、RLS、トリガーを確認する。
    const appliedWithDevices = await state();
    expect(appliedWithDevices).toEqual({ rls: 49, policies: 87, helperSchemas: 6, triggers: 77, tables: 49 });
    const deviceFns = () => query(adminUrl, `SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'app_auth' AND proname LIKE 'trusted_device_%' ORDER BY 1`);
    expect((await deviceFns()).map((r) => r.proname)).toEqual(["trusted_device_authenticate", "trusted_device_issue", "trusted_device_revoke", "trusted_device_session_valid"]);

    // ロールバック(端末保持): 最も新しいmigrationなので最初に外す。2回流しても失敗しない。再適用で元に戻る
    await exec(adminUrl, sql("prisma/rollback/20261217001000_trusted_devices.down.sql"));
    await exec(adminUrl, sql("prisma/rollback/20261217001000_trusted_devices.down.sql"));
    expect((await deviceFns()).length).toBe(0);
    expect((await query(adminUrl, `SELECT to_regclass('public.trusted_devices') AS t`))[0]).toEqual({ t: null });
    await exec(adminUrl, sql("prisma/migrations/20261217001000_trusted_devices/migration.sql"));
    expect(await state()).toEqual(appliedWithDevices);
    await exec(adminUrl, sql("prisma/rollback/20261217001000_trusted_devices.down.sql"));

    // 動的QR打刻(20261217000900)まで。表2(punch_display_sessions / punch_reviews)・ポリシー4(app・batch)・補助スキーマ1(app_punch)・トリガー7
    // (法人不変2・同一法人参照2・表示セッションの発行者/期間の検査1・打刻のDB拒否1・店長確認の更新検査1)
    const appliedWithQr = await state();
    expect(appliedWithQr).toEqual({ rls: 48, policies: 87, helperSchemas: 6, triggers: 76, tables: 48 });

    // ロールバック(QR打刻): 最も新しいmigrationなので最初に外す。2回流しても失敗しない。招待0850以前の状態へ戻り、再適用で元に戻る
    await exec(adminUrl, sql("prisma/rollback/20261217000900_dynamic_qr_punch.down.sql"));
    await exec(adminUrl, sql("prisma/rollback/20261217000900_dynamic_qr_punch.down.sql"));
    const appliedWithVisibility = await state();
    expect(appliedWithVisibility).toEqual({ rls: 46, policies: 83, helperSchemas: 5, triggers: 69, tables: 46 }); // 2FA・break-glassの関数専用3表(RLS有効・ポリシーなし)+ トリガー6(users版数1・回復コード1・追記専用1・法人不変3)+ 店舗の公開範囲の変更権限トリガー1
    expect((await query(adminUrl, `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'time_events' AND column_name = 'deviceSessionId'`)).length).toBe(0);
    expect((await query(adminUrl, `SELECT 1 FROM pg_proc WHERE proname IN ('time_event_punch_guard','punch_review_guard','punch_display_guard','session_state','authenticate_display')`)).length).toBe(0);
    expect((await query(adminUrl, `SELECT 1 FROM pg_tables WHERE tablename IN ('punch_display_sessions','punch_reviews')`)).length).toBe(0);
    await exec(adminUrl, sql("prisma/migrations/20261217000900_dynamic_qr_punch/migration.sql"));
    expect(await state()).toEqual(appliedWithQr); // 再適用で元に戻る
    await exec(adminUrl, sql("prisma/rollback/20261217000900_dynamic_qr_punch.down.sql"));
    expect(await state()).toEqual(appliedWithVisibility);

    // 招待の従業員番号の正規化(関数の差し替えのみ。表・ポリシー・トリガーの数は変わらない)。down で 20261217000600 の定義に戻り、再適用で戻る
    const acceptDef = async () => (await query<{ d: string }>(adminUrl, `SELECT pg_get_functiondef('app_auth.accept_invitation(text,timestamptz,text,text,text,text,boolean)'::regprocedure) AS d`))[0].d;
    const acceptAcl = async () => (await query<{ a: string }>(adminUrl, `SELECT proacl::text AS a FROM pg_proc WHERE oid = 'app_auth.accept_invitation(text,timestamptz,text,text,text,text,boolean)'::regprocedure`))[0].a;
    expect(await acceptDef()).toContain("normalize(");
    const normalizedAcl = await acceptAcl();
    await exec(adminUrl, sql("prisma/rollback/20261217000850_invitation_employee_number_normalization.down.sql"));
    await exec(adminUrl, sql("prisma/rollback/20261217000850_invitation_employee_number_normalization.down.sql"));
    expect(await acceptDef()).not.toContain("normalize(");
    expect(await state()).toEqual(appliedWithVisibility);
    await exec(adminUrl, sql("prisma/migrations/20261217000850_invitation_employee_number_normalization/migration.sql"));
    expect(await acceptDef()).toContain("normalize(");
    expect(await acceptAcl()).toBe(normalizedAcl); // EXECUTE の権限は変わらない
    expect(await state()).toEqual(appliedWithVisibility);

    // ロールバック(11/11): 従業員向けシフト公開範囲(列・CHECK・変更権限トリガー)。最も新しいmigrationなので最初に外す。2回流しても失敗しない
    await exec(adminUrl, sql("prisma/rollback/20261217000800_employee_shift_visibility.down.sql"));
    await exec(adminUrl, sql("prisma/rollback/20261217000800_employee_shift_visibility.down.sql"));
    const appliedWith2fa = await state();
    expect(appliedWith2fa).toEqual({ rls: 46, policies: 83, helperSchemas: 5, triggers: 68, tables: 46 });
    expect((await query(adminUrl, `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'stores' AND column_name = 'employeeShiftVisibility'`)).length).toBe(0);
    expect((await query(adminUrl, `SELECT 1 FROM pg_proc WHERE proname = 'store_shift_visibility_guard'`)).length).toBe(0);
    expect((await query(adminUrl, `SELECT 1 FROM pg_constraint WHERE conname = 'stores_employee_shift_visibility_check'`)).length).toBe(0);
    await exec(adminUrl, sql("prisma/migrations/20261217000800_employee_shift_visibility/migration.sql"));
    expect(await state()).toEqual(appliedWithVisibility); // 再適用で元に戻る
    expect((await query<{ v: string }>(adminUrl, `SELECT "employeeShiftVisibility" AS v FROM stores LIMIT 1`)).length).toBe(0); // 空のDB。既定値は own_only(下の試験で確認)
    expect((await query<{ d: string }>(adminUrl, `SELECT column_default AS d FROM information_schema.columns WHERE table_name = 'stores' AND column_name = 'employeeShiftVisibility'`))[0].d).toContain("own_only");
    await exec(adminUrl, sql("prisma/rollback/20261217000800_employee_shift_visibility.down.sql"));
    expect(await state()).toEqual(appliedWith2fa);

    // ロールバック(10/10): アプリ2FA・セッション失効用バージョン・break-glass。最も新しいmigrationなので最初に外す。2回流しても失敗しない
    await exec(adminUrl, sql("prisma/rollback/20261217000700_two_factor_auth.down.sql"));
    await exec(adminUrl, sql("prisma/rollback/20261217000700_two_factor_auth.down.sql"));
    const applied = await state();
    expect(applied).toEqual({ rls: 43, policies: 83, helperSchemas: 5, triggers: 62, tables: 43 });
    expect((await query(adminUrl, `SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'app_auth' AND (p.proname LIKE 'two_factor_%' OR p.proname IN ('break_glass_execute','_tf_company','_tf_audit','_tf_replace_recovery'))`)).length).toBe(0);
    expect((await query(adminUrl, `SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'app_private' AND p.proname LIKE 'break_glass%' OR to_regclass('app_private.break_glass_approver') IS NOT NULL AND false`)).length).toBe(0);
    expect((await query(adminUrl, `SELECT to_regclass('public.user_two_factor') AS a, to_regclass('public.two_factor_recovery_codes') AS b, to_regclass('public.break_glass_events') AS c`))[0]).toEqual({ a: null, b: null, c: null });
    expect((await query(adminUrl, `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'users' AND column_name IN ('sessionVersion', 'twoFactorVersion')`)).length).toBe(0);
    // 認証用関数は元の列構成(8列)へ戻り、最小権限化(DELETE権限の剥奪)も元に戻る
    expect((await query<{ n: number }>(adminUrl, `SELECT count(*)::int AS n FROM information_schema.parameters WHERE specific_schema = 'app_auth' AND parameter_mode = 'OUT' AND specific_name LIKE 'find_user_by_id%'`))[0].n).toBe(8);
    expect((await query<{ p: boolean }>(adminUrl, `SELECT has_table_privilege('talmo_app', 'public.payroll_runs', 'DELETE') AS p`))[0].p).toBe(true);
    // 再適用で元に戻る → 再び外す
    await exec(adminUrl, sql("prisma/migrations/20261217000700_two_factor_auth/migration.sql"));
    expect(await state()).toEqual(appliedWith2fa);
    expect((await query<{ p: boolean }>(adminUrl, `SELECT has_table_privilege('talmo_app', 'public.payroll_runs', 'DELETE') AS p`))[0].p).toBe(false);
    await exec(adminUrl, sql("prisma/rollback/20261217000700_two_factor_auth.down.sql"));
    expect(await state()).toEqual(applied);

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
    await exec(adminUrl, sql("prisma/migrations/20261217000700_two_factor_auth/migration.sql"));
    expect(await state()).toEqual(appliedWith2fa);

    await exec(adminUrl, sql("prisma/rollback/20261217000700_two_factor_auth.down.sql"));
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
