/**
 * DB権限の点検(読み取りのみ)。実DBのロール・権限が最小権限の方針に沿っているかを、種類ごとに報告する。
 * 接続先: 管理ロール(カタログを読めるロール)。値・行は読まない(権限とカタログだけ)。
 */
import type { Client } from "pg";

export type Finding = { level: "error" | "warn"; code: string; message: string };

const APP = "talmo_app";
const BATCH = "talmo_batch";
/**
 * アプリが実際に行を削除する表(これ以外は DELETE を持たない)。migration 20261217000700 §13
 * employee_legal_holidays: migration 20261223000100 が、従業員の指定取消のために限定的な DELETE を付与する
 * (給与担当/主所属店舗の管理者向けの専用 RLS ポリシーと監査ログ付き)。
 */
export const APP_DELETE_ALLOWED = new Set(["employee_legal_holidays", "holiday_dates", "payroll_run_lines", "shift_assignments", "store_staffing_requirements"]);
const FUNCTION_ONLY = ["user_two_factor", "two_factor_recovery_codes", "break_glass_events", "trusted_devices", "user_payroll_access", "admin_passkeys", "admin_passkey_challenges", "recovery_email_proposals"];
const q = async <T extends Record<string, unknown>>(c: Client, sql: string, params: unknown[] = []) => (await c.query(sql, params)).rows as T[];

export async function auditPrivileges(c: Client): Promise<Finding[]> {
  const out: Finding[] = [];
  const err = (code: string, message: string) => out.push({ level: "error", code, message });
  const warn = (code: string, message: string) => out.push({ level: "warn", code, message });

  // 1) ロール属性
  const roles = await q<{ rolname: string; rolsuper: boolean; rolcreatedb: boolean; rolcreaterole: boolean; rolbypassrls: boolean; rolreplication: boolean; rolconnlimit: number; rolcanlogin: boolean; rolconfig: string[] | null }>(
    c, `SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolreplication, rolconnlimit, rolcanlogin, rolconfig FROM pg_roles WHERE rolname = ANY($1)`, [[APP, BATCH]]);
  for (const name of [APP, BATCH]) {
    const r = roles.find((x) => x.rolname === name);
    if (!r) { err("role_missing", `${name} ロールがありません`); continue; }
    if (r.rolsuper || r.rolcreatedb || r.rolcreaterole || r.rolbypassrls || r.rolreplication) err("role_attributes", `${name} に過剰なロール属性があります(SUPERUSER/CREATEDB/CREATEROLE/BYPASSRLS/REPLICATION は不可)`);
    if (r.rolconnlimit < 0) warn("role_conn_limit", `${name} に接続数の上限(CONNECTION LIMIT)がありません(prisma/ops/role-limits.sql)`);
    const cfg = r.rolconfig ?? [];
    for (const k of ["statement_timeout", "lock_timeout", "idle_in_transaction_session_timeout"]) if (!cfg.some((x) => x.startsWith(`${k}=`))) warn("role_timeouts", `${name} に ${k} の設定がありません(prisma/ops/role-limits.sql)`);
  }
  // 2) 他のロールの所属(アプリのロールが特権ロールのメンバーでない)
  const member = await q<{ role: string; member_of: string }>(c, `SELECT r.rolname AS role, g.rolname AS member_of FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member JOIN pg_roles g ON g.oid = m.roleid WHERE r.rolname = ANY($1)`, [[APP, BATCH]]);
  for (const m of member) err("role_membership", `${m.role} が ${m.member_of} のメンバーです(権限が過剰になります)`);

  // 3) スキーマ: アプリ・バッチは DDL(CREATE)不可
  for (const role of [APP, BATCH]) {
    const s = await q<{ nspname: string }>(c, `SELECT nspname FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema' AND has_schema_privilege($1, oid, 'CREATE')`, [role]);
    if (s.length) err("schema_create", `${role} が次のスキーマに CREATE 権限を持っています: ${s.map((x) => x.nspname).join(", ")}`);
  }
  // 4) TRUNCATE / REFERENCES / TRIGGER は誰にも不要
  for (const role of [APP, BATCH]) {
    const t = await q<{ t: string }>(c, `SELECT n.nspname || '.' || c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r','p') AND n.nspname IN ('public','legacy','app_billing','app_notify') AND (has_table_privilege($1, c.oid, 'TRUNCATE') OR has_table_privilege($1, c.oid, 'TRIGGER') OR has_table_privilege($1, c.oid, 'REFERENCES'))`, [role]);
    if (t.length) err("table_ddl_like", `${role} が TRUNCATE/TRIGGER/REFERENCES 権限を持つ表があります: ${t.slice(0, 5).map((x) => x.t).join(", ")}`);
  }
  // 5) アプリの DELETE は許可リストの表だけ(public)
  const del = await q<{ relname: string }>(c, `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r','p') AND n.nspname = 'public' AND has_table_privilege($1, c.oid, 'DELETE') ORDER BY 1`, [APP]);
  const extra = del.map((x) => x.relname).filter((n) => !APP_DELETE_ALLOWED.has(n));
  if (extra.length) warn("app_delete_extra", `talmo_app が DELETE できる表が許可リスト外にあります: ${extra.join(", ")}`);
  // 6) 追記専用であるべき表
  // バッチは法人単位の削除・エクスポートで audit_logs を消す運用があるため DELETE は許すが、内容の書き換え(UPDATE)はさせない
  const au = await q<{ ok: boolean }>(c, `SELECT has_table_privilege($1, 'public.audit_logs', 'UPDATE') AS ok`, [BATCH]);
  if (au[0]?.ok) err("audit_mutable", "talmo_batch が audit_logs を更新できます(追記専用のはずです)");
  const au2 = await q<{ ok: boolean }>(c, `SELECT (has_table_privilege($1, 'public.audit_logs', 'UPDATE') OR has_table_privilege($1, 'public.audit_logs', 'DELETE')) AS ok`, [APP]);
  if (au2[0]?.ok) err("audit_mutable", "talmo_app が audit_logs を更新・削除できます");
  // 7) 2FA・break-glass の表はどのロールにも表権限なし
  for (const role of [APP, BATCH]) for (const t of FUNCTION_ONLY) {
    const x = await q<{ ok: boolean | null }>(c, `SELECT CASE WHEN to_regclass($2) IS NULL THEN NULL ELSE (has_table_privilege($1, $2, 'SELECT') OR has_table_privilege($1, $2, 'INSERT') OR has_table_privilege($1, $2, 'UPDATE') OR has_table_privilege($1, $2, 'DELETE')) END AS ok`, [role, `public.${t}`]);
    if (x[0]?.ok) err("function_only_table", `${role} が ${t} を直接読み書きできます(関数経由のみのはずです)`);
  }
  // 8) app_auth の関数: PUBLIC に実行権限を与えない。break_glass_execute は batch のみ。承認者の秘密・変更関数は app/batch から不可視
  const pub = await q<{ f: string }>(c, `SELECT p.oid::regprocedure::text AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'app_auth' AND has_function_privilege('public', p.oid, 'EXECUTE')`);
  if (pub.length) err("function_public", `PUBLIC が実行できる app_auth の関数があります: ${pub.slice(0, 3).map((x) => x.f).join(", ")}`);
  const bg = await q<{ app: boolean; batch: boolean }>(c, `SELECT has_function_privilege($1, p.oid, 'EXECUTE') AS app, has_function_privilege($2, p.oid, 'EXECUTE') AS batch FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'app_auth' AND p.proname = 'break_glass_execute'`, [APP, BATCH]);
  if (bg.length && (bg[0].app || !bg[0].batch)) err("break_glass_grant", "break_glass_execute は talmo_batch だけが実行できる状態ではありません");
  const bgp = await q<{ bad: boolean }>(c, `SELECT (has_schema_privilege($1, 'app_private', 'USAGE') OR has_schema_privilege($2, 'app_private', 'USAGE') OR has_any_column_privilege($1, 'app_private.break_glass_approver', 'SELECT,INSERT,UPDATE,REFERENCES') OR has_any_column_privilege($2, 'app_private.break_glass_approver', 'SELECT,INSERT,UPDATE,REFERENCES') OR has_table_privilege($1, 'app_private.break_glass_approver', 'DELETE,TRUNCATE') OR has_table_privilege($2, 'app_private.break_glass_approver', 'DELETE,TRUNCATE')) AS bad`, [APP, BATCH]).catch(() => []);
  if (bgp.length && bgp[0].bad) err("break_glass_secret_access", "app/batch が app_private(承認者の秘密)に触れる状態です");
  const bgm = await q<{ bad: boolean }>(c, `SELECT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'app_private' AND p.proname IN ('break_glass_mutate','hmac_sha256','break_glass_canonical') AND (has_function_privilege($1, p.oid, 'EXECUTE') OR has_function_privilege($2, p.oid, 'EXECUTE'))) AS bad`, [APP, BATCH]);
  if (bgm.length && bgm[0].bad) err("break_glass_mutate_grant", "break_glass の変更関数を app/batch が直接実行できる状態です");
  // 9) RLS: companyId を持つ表は RLS 有効・FORCE ではなくても所有者以外に効く
  const norls = await q<{ relname: string }>(c, `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'companyId' AND NOT a.attisdropped WHERE c.relkind = 'r' AND n.nspname = 'public' AND NOT c.relrowsecurity`);
  if (norls.length) err("rls_disabled", `RLSが無効の法人別の表があります: ${norls.map((x) => x.relname).join(", ")}`);
  // 10) _prisma_migrations(アプリ・バッチは変更不可)
  for (const role of [APP, BATCH]) {
    const m = await q<{ ok: boolean }>(c, `SELECT (has_table_privilege($1, 'public._prisma_migrations', 'INSERT') OR has_table_privilege($1, 'public._prisma_migrations', 'UPDATE') OR has_table_privilege($1, 'public._prisma_migrations', 'DELETE')) AS ok`, [role]);
    if (m[0]?.ok) err("migrations_writable", `${role} が _prisma_migrations を変更できます`);
  }
  return out;
}
