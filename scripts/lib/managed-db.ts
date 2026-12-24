/**
 * マネージドPostgreSQL(Render等)向けの bootstrap と事後検証。ローカル使い捨て用の scripts/lib/local-db.ts とは別系統。
 *
 * 前提(確認済み): 管理ロールは NOSUPERUSER / CREATEROLE / NOBYPASSRLS。BYPASSRLS を持つロールは作れない。
 * 方針:
 *  - 既定は計画(読み取り専用トランザクションで現状を調べるだけ)。--apply と強い確認値が揃わない限り何も書かない。
 *  - DROP / TRUNCATE / DELETE は一切発行しない。想定外の既存テーブルがあれば止まる(空DB か 期待どおり適用済みのDBだけ許可)。
 *  - パスワードは環境変数からだけ読み、SCRAM-SHA-256 の検証子にしてからSQLへ渡す(平文はサーバに送らない)。出力・ログに出さない。
 *  - 接続URL全体は出さない(ホスト/DB名だけ)。
 *  - 既存ロールの属性は ALTER で直さない(BYPASSRLS等の変更はsuperuser限定のため)。逸脱していれば止めて人が判断する。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { Client } from "pg";
import { DEFAULT_LOCAL_APP_PASSWORD, DEFAULT_LOCAL_BATCH_PASSWORD, LOOPBACK_HOSTS } from "./local-db";

export const APP_ROLE = "talmo_app";
export const BATCH_ROLE = "talmo_batch";

/** 通知・アカウント系の表と、そのポリシー(表|ポリシー名)。書込は SECURITY DEFINER の関数と列限定のUPDATEだけ */
export const NOTIFY_ACCOUNT_TABLES = [
  "notifications", "notification_deliveries", "notification_preferences", "user_contacts", "account_invitations", "password_reset_tokens",
] as const;
export const NOTIFY_ACCOUNT_POLICIES: Array<[string, string]> = [
  ["notifications", "own_read"], ["notifications", "own_mark_read"],
  ["notification_deliveries", "payroll_read"], ["notification_deliveries", "manager_token_mail_read"],
  ["notification_preferences", "own_all"], ["user_contacts", "own_read"],
  ["account_invitations", "manage_read"], ["password_reset_tokens", "manage_read"],
];

/**
 * 2FA(TOTP秘密の暗号文・回復コードhash)と break-glass の記録。RLSは有効だが、ポリシーも表権限もどのロールにも無い。
 * 読み書きは SECURITY DEFINER の DB関数(app_auth.two_factor_* は本人の検証済みコンテキスト内の talmo_app だけ / app_auth.break_glass_execute は talmo_batch だけ)。
 */
export const FUNCTION_ONLY_TABLES = ["user_two_factor", "two_factor_recovery_codes", "break_glass_events", "trusted_devices", "user_payroll_access", "admin_passkeys", "admin_passkey_challenges", "recovery_email_proposals"] as const;

export const TENANT_TABLES = [
  "users", "employees", "stores", "store_managers", "employee_stores", "fixed_shifts",
  "store_staffing_requirements",
  // 動的QR打刻: 店舗の共用端末のQR表示セッションと、店長確認待ちの打刻(他のテナント表と同じ名前のポリシー。アプリは列限定のUPDATEだけ・DELETEなし)
  "punch_display_sessions", "punch_reviews",
  "shift_periods", "shift_preferences", "shift_assignments", "shift_publications", "shift_change_logs", "shift_cover_requests",
  "time_events", "attendance_corrections", "attendance_closes", "attendance_records",
  "pay_terms", "pay_rules", "holiday_dates", "monthly_overtime_inputs", "deduction_decisions", "commute_requests", "employee_legal_holidays",
  "payroll_runs", "payroll_run_lines", "payroll_outputs", "audit_logs",
  // 契約・課金(Stripe)。アプリ通常ロールは自法人のSELECTだけ(書込は app_billing の関数だけ)。他のテナント表と同じ名前のポリシーを持つ
  "billing_accounts", "billing_checkout_sessions",
  // 本人の個人情報・振込口座(暗号化済み)。アプリは本人/給与担当の行だけ読め、本人だけが書ける。バッチには権限もポリシーもない
  "employee_private_profiles",
  // 確定版の振込先(暗号化スナップショット)。アプリは同法人の給与担当の行だけ読め・追記できる(UPDATE/DELETEなし)。バッチには権限もポリシーもない
  "payroll_line_bank_snapshots",
  // 通知・連絡先・招待・パスワード再発行(app_notify / app_auth の関数経由で書く)。ポリシー名は表ごとに異なり、バッチには権限もポリシーもない
  ...NOTIFY_ACCOUNT_TABLES,
  // アプリ2FA・break-glass(DB関数だけが読み書きする。ポリシー・表権限なし)
  ...FUNCTION_ONLY_TABLES,
] as const;
/** 個人情報の表。ポリシー名と権限が他のテナント表と違う(SELECT=tenant_isolation / INSERT=self_insert / UPDATE=self_update。batch用なし。DELETEなし) */
export const PRIVATE_PROFILE_TABLE = "employee_private_profiles";
/** 確定版の振込先スナップショットの表。ポリシー名と権限が他のテナント表と違う(SELECT=tenant_isolation / INSERT=payroll_insert。batch用なし。UPDATE/DELETEなし) */
export const BANK_SNAPSHOT_TABLE = "payroll_line_bank_snapshots";
/** 個人情報系で、バッチに権限もポリシーもない表 */
export const BATCH_BLIND_TABLES = [PRIVATE_PROFILE_TABLE, BANK_SNAPSHOT_TABLE, ...NOTIFY_ACCOUNT_TABLES, ...FUNCTION_ONLY_TABLES] as const;
/** 契約・課金の法人所有表。アプリ通常ロールには SELECT だけを与える(INSERT/UPDATE/DELETE 権限なし。ポリシーも SELECT のみ) */
export const BILLING_TABLES = ["billing_accounts", "billing_checkout_sessions"] as const;
/** 法人を持たない処理済みWebhookイベントの台帳(app_billing)。アプリ・バッチのどちらにも表の権限を与えない */
export const BILLING_LEDGER = "app_billing.webhook_events";
/** app_billing の関数(アプリ通常ロールだけが実行できる。バッチ・PUBLICには実行権限なし) */
export const BILLING_FUNCTIONS = [
  "app_billing.begin_checkout(text)",
  "app_billing.attach_checkout(text,text)",
  "app_billing.fail_checkout(text)",
  "app_billing.is_entitled()",
  "app_billing.apply_event(text,text,timestamp with time zone,text,text,text,text,text,text,text,timestamp with time zone,boolean,integer)",
] as const;
/** 外部キーの親から子の順(読込もこの順) */
export const LEGACY_TABLES = [
  "users", "employees", "employee_monthly_deductions", "payroll_imports", "payroll_records", "payroll_snapshots", "audit_logs",
] as const;
export const PUBLIC_TABLES = ["companies", ...TENANT_TABLES];

export interface Check {
  id: string;
  ok: boolean;
  detail: string;
}

// ---------------------------------------------------------------------------
// 接続先・秘密情報の取り扱い
// ---------------------------------------------------------------------------

export interface Target {
  url: URL;
  host: string;
  database: string;
}

/** Render のDB内部ホスト名の厳格な形式(ドットなし。例: dpg-abc123-a)。外部ホスト(*.render.com 等)・IP・類似文字列は不可 */
export const isRenderInternalHost = (h: string) => /^dpg-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(h);

/** URLを検証する。ホストとDB名は呼び出し側が明示した期待値と一致しなければ止める(取り違え防止) */
export function parseTarget(raw: string | undefined, label: string, expect: { host?: string; database?: string }): Target {
  if (!raw) throw new Error(`${label} が未設定です`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${label} はURLとして解釈できません`);
  }
  if (!/^postgres(ql)?:$/.test(url.protocol)) throw new Error(`${label} はPostgreSQLのURLではありません`);
  const host = url.hostname;
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (!database) throw new Error(`${label} にDB名がありません`);
  if (!expect.host || !expect.database) throw new Error("--expect-host と --expect-database は必須です(接続先の取り違え防止)");
  if (host !== expect.host) throw new Error(`${label} のホストが --expect-host と一致しません`);
  if (database !== expect.database) throw new Error(`${label} のDB名が --expect-database と一致しません`);
  if (!LOOPBACK_HOSTS.has(host)) {
    const mode = url.searchParams.get("sslmode");
    // 内部ホスト(Render の dpg-…)・外部ホストとも sslmode=require 以上が必須。平文(disable)の例外はない
    if (!mode || !["require", "verify-ca", "verify-full"].includes(mode)) {
      throw new Error(`${label} はローカル以外のため sslmode=require 以上が必要です(Render の内部ホストも同じ)`);
    }
  }
  return { url, host, database };
}

export const describeTarget = (t: Target) => `${t.host}/${t.database}`;

export function urlFor(t: Target, user: string, password: string): string {
  const u = new URL(t.url.toString());
  u.username = user;
  u.password = password;
  return u.toString();
}

/** 出力へ出す前に、秘密値と接続URLの資格情報を伏せる */
export function redact(text: string, secrets: Array<string | undefined>): string {
  let out = text.replace(/(postgres(?:ql)?:\/\/)[^\s/@]*@/gi, "$1***@");
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.split(s).join("***");
  }
  return out;
}

export function secretsOf(...urls: Array<string | undefined>): string[] {
  const out: string[] = [];
  for (const raw of urls) {
    if (!raw) continue;
    try {
      const u = new URL(raw);
      if (u.password) out.push(decodeURIComponent(u.password), u.password);
    } catch {
      /* ignore */
    }
  }
  return out;
}

export const BOOTSTRAP_ACK_ENV = "TALMO_MANAGED_BOOTSTRAP_ACK";
export const bootstrapAck = (t: Target) => `APPLY-TALMO-MANAGED-BOOTSTRAP:${describeTarget(t)}`;

const LOCAL_DEFAULTS = new Set([DEFAULT_LOCAL_APP_PASSWORD, DEFAULT_LOCAL_BATCH_PASSWORD]);

/** 環境変数のパスワードを検証する(値は返すが、メッセージには含めない) */
export function readRolePasswords(env: NodeJS.ProcessEnv, adminPassword: string): { app?: string; batch?: string; problems: string[] } {
  const problems: string[] = [];
  const app = env.TALMO_APP_DB_PASSWORD;
  const batch = env.TALMO_BATCH_DB_PASSWORD;
  for (const [name, v] of [["TALMO_APP_DB_PASSWORD", app], ["TALMO_BATCH_DB_PASSWORD", batch]] as const) {
    if (!v) problems.push(`${name} が未設定です`);
    else {
      if (v.length < 32) problems.push(`${name} は32文字以上にしてください`);
      if (LOCAL_DEFAULTS.has(v) || /local_only/i.test(v)) problems.push(`${name} にローカル試験用の既定値は使えません`);
      if (v === adminPassword) problems.push(`${name} が管理ロールのパスワードと同じです`);
    }
  }
  if (app && batch && app === batch) problems.push("TALMO_APP_DB_PASSWORD と TALMO_BATCH_DB_PASSWORD は別の値にしてください");
  return { app, batch, problems };
}

/** PostgreSQL の SCRAM-SHA-256 検証子。平文パスワードをサーバ(とそのログ)へ送らないために使う */
export function scramVerifier(password: string, iterations = 4096): string {
  const salt = crypto.randomBytes(16);
  const salted = crypto.pbkdf2Sync(Buffer.from(password.normalize("NFKC"), "utf8"), salt, iterations, 32, "sha256");
  const hmac = (key: Buffer, msg: string) => crypto.createHmac("sha256", key).update(msg).digest();
  const stored = crypto.createHash("sha256").update(hmac(salted, "Client Key")).digest();
  const server = hmac(salted, "Server Key");
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${stored.toString("base64")}:${server.toString("base64")}`;
}

// ---------------------------------------------------------------------------
// 現状の検査(読み取り専用)
// ---------------------------------------------------------------------------

export interface RepoMigration {
  name: string;
  checksum: string;
}

export function repoMigrations(root = process.cwd()): RepoMigration[] {
  const dir = path.join(root, "prisma", "migrations");
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => ({
      name: d.name,
      checksum: crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, d.name, "migration.sql"))).digest("hex"),
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)); // 照合順序に依存しない(DB側は COLLATE "C")
}

/** LOGINロールを作る(無ければ)/パスワードだけ更新する(あれば)。属性(BYPASSRLS等)は既定のNOのまま作り、既存ロールの属性は変更しない */
export async function ensureLoginRole(admin: Client, name: string, password: string, exists: boolean): Promise<void> {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error("不正なロール名です");
  const verifier = admin.escapeLiteral(scramVerifier(password));
  // CREATE ROLE の既定は NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS。
  // 非スーパーユーザーは ALTER ROLE でこれらの属性を(NOであっても)指定できないため、明示せず既定に任せ、事後条件で検証する
  if (exists) await admin.query(`ALTER ROLE "${name}" LOGIN PASSWORD ${verifier}`);
  else await admin.query(`CREATE ROLE "${name}" LOGIN PASSWORD ${verifier}`);
}

export interface RoleAttrs {
  rolname: string;
  rolcanlogin: boolean;
  rolsuper: boolean;
  rolcreatedb: boolean;
  rolcreaterole: boolean;
  rolreplication: boolean;
  rolbypassrls: boolean;
}

export interface Inspection {
  serverVersionNum: number;
  currentUser: string;
  admin: RoleAttrs;
  canCreateInDatabase: boolean;
  canCreateInPublic: boolean;
  userRelations: string[];
  existingHelperSchemas: string[];
  roles: Record<string, RoleAttrs | undefined>;
  history: Array<{ migration_name: string; checksum: string; finished: boolean; rolledBack: boolean }> | null;
  state: "pristine" | "migrated" | "upgradeable" | "unexpected";
  /** upgradeable のとき、未適用のmigration名(リポジトリ順) */
  pending: string[];
  blockers: string[];
}

const ROLE_COLS = "rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls";
const HELPER_SCHEMAS = ["legacy", "app_private", "app_auth", "app_guard", "app_billing", "app_notify", "app_punch"];

/**
 * baseline(20261216000100)と 20261216000200 の tenant_secret 以外で、migration が新しく作る表。
 * 追補(upgradeable)で DBの履歴が先頭一致のとき、未適用のmigrationが作る表は「まだ無くて正しい」ので期待から外す。
 * 表を追加するmigrationを足したら、ここにも書く(tests/talmo/managed-bootstrap.test.ts が migration の CREATE TABLE と突き合わせる)。
 */
export const RELATIONS_ADDED_BY: Record<string, string[]> = {
  "20261224000300_manager_payroll_access": ["public.user_payroll_access"],
  "20261223000100_employee_legal_holidays": ["public.employee_legal_holidays"],
  "20261221000100_commute_requests": ["public.commute_requests"],
  "20261219000800_shift_cover_requests": ["public.shift_cover_requests"],
  "20261217000100_weekday_time_staffing_requirements": ["public.store_staffing_requirements"],
  "20261217000300_employee_private_profile": ["public.employee_private_profiles"],
  "20261217000400_payroll_bank_snapshot": ["public.payroll_line_bank_snapshots"],
  "20261217000500_notification_outbox": ["public.notifications", "public.notification_deliveries", "public.notification_preferences", "public.user_contacts", "app_notify.scheduler_state"],
  "20261217000600_account_invitations_password_reset": ["public.account_invitations", "public.password_reset_tokens"],
  "20261217000700_two_factor_auth": ["public.user_two_factor", "public.two_factor_recovery_codes", "public.break_glass_events", "app_private.break_glass_approver"],
  "20261217000900_dynamic_qr_punch": ["public.punch_display_sessions", "public.punch_reviews"],
  "20261217001000_trusted_devices": ["public.trusted_devices"],
  "20261224000400_admin_passkeys": ["public.admin_passkeys", "public.admin_passkey_challenges"],
  "20261224000500_recovery_email_registration": ["public.recovery_email_proposals"],
  "20261217000200_billing_stripe": ["public.billing_accounts", "public.billing_checkout_sessions", "app_billing.webhook_events"],
};

export function expectedRelations(): string[] {
  return [
    ...PUBLIC_TABLES.map((t) => `public.${t}`),
    "public._prisma_migrations",
    ...LEGACY_TABLES.map((t) => `legacy.${t}`),
    "app_private.tenant_secret",
    "app_private.break_glass_approver",
    BILLING_LEDGER,
    "app_notify.scheduler_state",
  ].sort();
}

/** 読み取り専用トランザクションの中で呼ぶこと */
export async function inspectTarget(c: Client, migrations: RepoMigration[]): Promise<Inspection> {
  const blockers: string[] = [];
  const ver = Number((await c.query("SHOW server_version_num")).rows[0].server_version_num);
  const me = (await c.query(`SELECT ${ROLE_COLS} FROM pg_roles WHERE rolname = current_user`)).rows[0] as RoleAttrs;
  const priv = (
    await c.query(
      `SELECT has_database_privilege(current_user, current_database(), 'CREATE') AS db_create,
              has_schema_privilege(current_user, 'public', 'CREATE') AS pub_create`,
    )
  ).rows[0];
  const rels = (
    await c.query(
      `SELECT n.nspname || '.' || c.relname AS rel FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r','p','v','m','f','S')
         AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%'
       ORDER BY 1`,
    )
  ).rows.map((r) => r.rel as string);
  const schemas = (await c.query(`SELECT nspname FROM pg_namespace WHERE nspname = ANY($1)`, [HELPER_SCHEMAS])).rows.map((r) => r.nspname as string);
  const roleRows = (await c.query(`SELECT ${ROLE_COLS} FROM pg_roles WHERE rolname = ANY($1)`, [[APP_ROLE, BATCH_ROLE]])).rows as RoleAttrs[];
  const roles: Record<string, RoleAttrs | undefined> = {};
  for (const r of roleRows) roles[r.rolname] = r;

  let history: Inspection["history"] = null;
  if (rels.includes("public._prisma_migrations")) {
    history = (
      await c.query(
        `SELECT migration_name, checksum, finished_at IS NOT NULL AS finished, rolled_back_at IS NOT NULL AS "rolledBack"
         FROM public._prisma_migrations ORDER BY migration_name COLLATE "C"`,
      )
    ).rows;
  }

  if (ver < 150000) blockers.push(`PostgreSQL 15以上が必要です(接続先: ${ver})`);
  if (me.rolname === APP_ROLE || me.rolname === BATCH_ROLE) blockers.push("管理接続に talmo_app / talmo_batch は使えません");
  if (!me.rolsuper && !me.rolcreaterole) blockers.push("接続ロールにCREATEROLEがありません(ロールを作成・更新できません)");
  if (!priv.db_create) blockers.push("接続ロールにこのDBのCREATE権限がありません(スキーマを作れません)");
  if (!priv.pub_create) blockers.push("接続ロールにpublicスキーマのCREATE権限がありません");

  for (const name of [APP_ROLE, BATCH_ROLE]) {
    const r = roles[name];
    if (!r) continue;
    const bad = (["rolsuper", "rolcreatedb", "rolcreaterole", "rolreplication", "rolbypassrls"] as const).filter((k) => r[k]);
    if (bad.length) blockers.push(`既存ロール ${name} に想定外の属性があります(${bad.join(", ")})。自動では直しません。管理者が確認してください`);
  }

  // 状態の判定: 空 / 期待どおり適用済み / それ以外(停止)
  let state: Inspection["state"] = "unexpected";
  let pending: string[] = [];
  if (rels.length === 0 && schemas.length === 0) {
    state = "pristine";
  } else {
    const names = migrations.map((m) => m.name);
    const histOk =
      !!history &&
      history.length === migrations.length &&
      history.every((h, i) => h.migration_name === names[i] && h.checksum === migrations[i].checksum && h.finished && !h.rolledBack);
    // 追補(upgradeable): DBの履歴がリポジトリ列の「厳密な先頭一致」(順序・名前・checksum一致、完了済み、ロールバックなし)で、未適用が1件以上
    const prefixOk =
      !!history &&
      history.length > 0 &&
      history.length < migrations.length &&
      history.every((h, i) => h.migration_name === names[i] && h.checksum === migrations[i].checksum && h.finished && !h.rolledBack);
    // 追補のときは、未適用のmigrationだけが作る表を期待から外す。それ以外の表の過不足は従来どおり停止する
    const pendingNames = prefixOk ? names.slice(history!.length) : [];
    const notYet = new Set(pendingNames.flatMap((n) => RELATIONS_ADDED_BY[n] ?? []));
    const want = expectedRelations().filter((r) => !notYet.has(r));
    const extra = rels.filter((r) => !want.includes(r));
    const missing = want.filter((r) => !rels.includes(r));
    if (extra.length === 0 && missing.length === 0 && histOk) state = "migrated";
    else if (extra.length === 0 && missing.length === 0 && prefixOk) {
      state = "upgradeable";
      pending = migrations.slice(history!.length).map((m) => m.name);
    } else {
      blockers.push(
        `想定外の既存オブジェクトがあります(余分 ${extra.length} / 不足 ${missing.length} / migration履歴${histOk ? "一致" : "不一致(余分・欠落・順序違い・checksum不一致・未完了・ロールバック済み・先頭一致でない)または未適用"})。空のDB、期待どおり適用済みのDB、または履歴が厳密な先頭一致の追補可能なDBだけ許可します`,
      );
      if (extra.length) blockers.push(`余分なオブジェクト(最大10件): ${extra.slice(0, 10).join(", ")}`);
    }
  }

  return {
    serverVersionNum: ver,
    currentUser: me.rolname,
    admin: me,
    canCreateInDatabase: priv.db_create,
    canCreateInPublic: priv.pub_create,
    userRelations: rels,
    existingHelperSchemas: schemas,
    roles,
    history,
    state,
    pending,
    blockers,
  };
}

// ---------------------------------------------------------------------------
// 事後条件(読み取り専用)
// ---------------------------------------------------------------------------

export interface PostconditionInput {
  admin: Client;
  migrations: RepoMigration[];
  /** ロール本人としてのログイン試験(接続・DDL不可・RLS)用。無ければその項目は失敗扱い */
  appUrl?: string;
  batchUrl?: string;
  /** エラー文面から伏せる値 */
  secrets?: string[];
}

const ok = (id: string, detail: string): Check => ({ id, ok: true, detail });
const ng = (id: string, detail: string): Check => ({ id, ok: false, detail });
const cmp = (id: string, cond: boolean, good: string, bad: string): Check => (cond ? ok(id, good) : ng(id, bad));

/**
 * pg は text[] を JS配列にするが、name[] などは未パースの "{a,b}" 文字列で返す。どちらも同じ文字列配列へ正規化する。
 * 解釈できない値は例外(黙って空配列にしてポリシー比較を弱めない)。
 */
export function normalizePgTextArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x)).sort();
  if (typeof v !== "string" || v.length < 2 || !v.startsWith("{") || !v.endsWith("}")) throw new Error("PostgreSQLの配列値を解釈できません");
  const body = v.slice(1, -1);
  if (body === "") return [];
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|([^,"]+)/g;
  let consumed = 0;
  for (let m = re.exec(body); m; m = re.exec(body)) {
    if (m.index !== consumed) throw new Error("PostgreSQLの配列値を解釈できません");
    out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2]);
    consumed = re.lastIndex + 1; // 区切りのカンマ
  }
  if (consumed - 1 !== body.length) throw new Error("PostgreSQLの配列値を解釈できません");
  return out.sort();
}

export async function checkPostconditions(input: PostconditionInput): Promise<Check[]> {
  const { admin, migrations } = input;
  const checks: Check[] = [];
  const q = async (text: string, params: unknown[] = []) => (await admin.query(text, params)).rows;

  // 1. migration履歴
  {
    let rows: Array<{ migration_name: string; checksum: string; finished: boolean; rolledBack: boolean }> = [];
    try {
      rows = await q(`SELECT migration_name, checksum, finished_at IS NOT NULL AS finished, rolled_back_at IS NOT NULL AS "rolledBack" FROM public._prisma_migrations ORDER BY migration_name COLLATE "C"`);
    } catch {
      /* 表が無い */
    }
    const good =
      rows.length === migrations.length && rows.every((h, i) => h.migration_name === migrations[i].name && h.checksum === migrations[i].checksum && h.finished && !h.rolledBack);
    checks.push(cmp("migration-history", good, `${rows.length}件すべて完了・checksum一致`, `履歴がリポジトリと一致しません(DB ${rows.length}件 / リポジトリ ${migrations.length}件)`));
  }

  // 2. 表の構成と所有者
  const me = (await q(`SELECT current_user AS u`))[0].u as string;
  {
    const rels = await q(
      `SELECT n.nspname || '.' || c.relname AS rel, pg_get_userbyid(c.relowner) AS owner FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r','p') AND n.nspname IN ('public','legacy','app_private','app_auth','app_guard','app_billing','app_notify') ORDER BY 1`,
    );
    const names = rels.map((r) => r.rel as string).sort();
    checks.push(cmp("tables", JSON.stringify(names) === JSON.stringify(expectedRelations()), `${names.length}表が期待どおり`, "表の構成が期待と一致しません"));
    const wrongOwner = rels.filter((r) => r.owner !== me).length;
    checks.push(cmp("table-ownership", wrongOwner === 0, `全${rels.length}表の所有者は管理ロール(${me})`, `${wrongOwner}表の所有者が管理ロールではありません`));
    const procs = await q(
      `SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname IN ('app_auth','app_guard','app_private','app_billing','app_notify','app_punch') AND pg_get_userbyid(p.proowner) <> current_user`,
    );
    checks.push(cmp("function-ownership", procs[0].n === 0, "補助スキーマの関数の所有者は管理ロール", `${procs[0].n}個の関数の所有者が管理ロールではありません`));
    const owned = await q(
      `SELECT (SELECT count(*) FROM pg_class WHERE relowner IN (SELECT oid FROM pg_roles WHERE rolname = ANY($1)))
            + (SELECT count(*) FROM pg_namespace WHERE nspowner IN (SELECT oid FROM pg_roles WHERE rolname = ANY($1)))
            + (SELECT count(*) FROM pg_proc WHERE proowner IN (SELECT oid FROM pg_roles WHERE rolname = ANY($1))) AS n`,
      [[APP_ROLE, BATCH_ROLE]],
    );
    checks.push(cmp("app-batch-own-nothing", Number(owned[0].n) === 0, "talmo_app / talmo_batch は何も所有しない", "アプリ/バッチのロールがオブジェクトを所有しています"));
  }

  // 3. ロール属性
  {
    const rows = (await q(`SELECT ${ROLE_COLS} FROM pg_roles WHERE rolname = ANY($1) ORDER BY rolname`, [[APP_ROLE, BATCH_ROLE]])) as RoleAttrs[];
    for (const name of [APP_ROLE, BATCH_ROLE]) {
      const r = rows.find((x) => x.rolname === name);
      if (!r) {
        checks.push(ng(`role:${name}`, "ロールがありません"));
        continue;
      }
      const flags = (["rolsuper", "rolcreatedb", "rolcreaterole", "rolreplication", "rolbypassrls"] as const).filter((k) => r[k]);
      checks.push(cmp(`role:${name}`, r.rolcanlogin && flags.length === 0, "LOGIN / NOSUPERUSER / NOCREATEDB / NOCREATEROLE / NOREPLICATION / NOBYPASSRLS", `属性が不正です(login=${r.rolcanlogin}, ${flags.join(",") || "-"})`));
    }
    const mem = await q(`SELECT count(*)::int AS n FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = ANY($1)`, [[APP_ROLE, BATCH_ROLE]]);
    checks.push(cmp("role-memberships", mem[0].n === 0, "talmo_app / talmo_batch は他ロールのメンバーではない", "他のロールのメンバーになっています"));
  }

  // 4. RLS とポリシー
  {
    const rls = await q(
      `SELECT n.nspname || '.' || c.relname AS rel, c.relrowsecurity AS on, c.relforcerowsecurity AS forced FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind = 'r' AND n.nspname IN ('public','legacy') AND c.relname <> '_prisma_migrations' ORDER BY 1`,
    );
    const off = rls.filter((r) => !r.on).length;
    checks.push(cmp("rls-enabled", rls.length === PUBLIC_TABLES.length + LEGACY_TABLES.length && off === 0, `全${rls.length}表でRLS有効`, `RLS無効の表が${off}、または表の数が不一致(${rls.length})`));
    const pol = await q(
      `SELECT n.nspname || '.' || c.relname AS rel, p.polname, p.polcmd, 0 = ANY(p.polroles) AS pub,
              ARRAY(SELECT rolname::text FROM pg_roles WHERE oid = ANY(p.polroles) ORDER BY rolname) AS roles
       FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace ORDER BY 1, 2`,
    );
    const expected: Array<[string, string, string]> = [];
    for (const t of TENANT_TABLES) {
      if ((BATCH_BLIND_TABLES as readonly string[]).includes(t) || t === "commute_requests" || t === "employee_legal_holidays") continue;
      expected.push([`public.${t}`, "tenant_isolation", APP_ROLE], [`public.${t}`, "tenant_isolation_batch", BATCH_ROLE]);
    }
    for (const [t, n] of NOTIFY_ACCOUNT_POLICIES) expected.push([`public.${t}`, n, APP_ROLE]);
    expected.push(
      [`public.${PRIVATE_PROFILE_TABLE}`, "tenant_isolation", APP_ROLE],
      [`public.${PRIVATE_PROFILE_TABLE}`, "self_insert", APP_ROLE],
      [`public.${PRIVATE_PROFILE_TABLE}`, "self_update", APP_ROLE],
      [`public.${BANK_SNAPSHOT_TABLE}`, "tenant_isolation", APP_ROLE],
      [`public.${BANK_SNAPSHOT_TABLE}`, "payroll_insert", APP_ROLE],
      ["public.commute_requests", "commute_select", APP_ROLE],
      ["public.commute_requests", "commute_submit", APP_ROLE],
      ["public.commute_requests", "commute_decide", APP_ROLE],
      ["public.commute_requests", "tenant_isolation_batch", BATCH_ROLE],
      ["public.employee_legal_holidays", "legal_holiday_select", APP_ROLE],
      ["public.employee_legal_holidays", "legal_holiday_insert", APP_ROLE],
      ["public.employee_legal_holidays", "legal_holiday_delete", APP_ROLE],
      ["public.employee_legal_holidays", "tenant_isolation_batch", BATCH_ROLE],
    );
    expected.push(["public.companies", "tenant_isolation", APP_ROLE], ["public.companies", "tenant_isolation_batch", BATCH_ROLE]);
    for (const t of LEGACY_TABLES) expected.push([`legacy.${t}`, "legacy_only_outside_tenant", APP_ROLE], [`legacy.${t}`, "legacy_batch_outside_tenant", BATCH_ROLE]);
    const got = pol.map((p) => `${p.rel}|${p.polname}|${normalizePgTextArray(p.roles).join(",")}`).sort();
    const want = expected.map(([r, n, role]) => `${r}|${n}|${role}`).sort();
    checks.push(cmp("rls-policies", JSON.stringify(got) === JSON.stringify(want), `ポリシー${got.length}件が期待どおり(各表 app用+batch用)`, `ポリシーが期待と一致しません(DB ${got.length}件 / 期待 ${want.length}件)`));
    checks.push(cmp("rls-no-public-policy", pol.every((p) => !p.pub), "PUBLIC向けのポリシーなし", "PUBLIC向けのポリシーがあります"));
    const companies = pol.filter((p) => p.rel === "public.companies").every((p) => p.polcmd === "r");
    checks.push(cmp("rls-companies-select-only", companies, "companiesのポリシーはSELECTのみ", "companiesに書込ポリシーがあります"));
    const billingApp = pol.filter((p) => (BILLING_TABLES as readonly string[]).includes(String(p.rel).replace("public.", "")) && normalizePgTextArray(p.roles).join(",") === APP_ROLE);
    checks.push(cmp("rls-billing-app-select-only", billingApp.length === BILLING_TABLES.length && billingApp.every((p) => p.polcmd === "r"), "契約・課金表のアプリ用ポリシーはSELECTのみ", "契約・課金表のアプリ用ポリシーがSELECTのみではありません"));
  }

  // 5. 権限(最小権限・DDL不可・バイパス不可)
  {
    const assertions: Array<[string, string, boolean]> = [];
    for (const r of [APP_ROLE, BATCH_ROLE]) {
      assertions.push(
        [`${r}: DBにCREATE不可`, `has_database_privilege('${r}', current_database(), 'CREATE')`, false],
        [`${r}: public にCREATE不可`, `has_schema_privilege('${r}', 'public', 'CREATE')`, false],
        [`${r}: legacy にCREATE不可`, `has_schema_privilege('${r}', 'legacy', 'CREATE')`, false],
        [`${r}: app_private に触れない`, `has_schema_privilege('${r}', 'app_private', 'USAGE') OR has_table_privilege('${r}', 'app_private.tenant_secret', 'SELECT')`, false],
        [`${r}: migration履歴に触れない`, `has_table_privilege('${r}', 'public._prisma_migrations', 'SELECT,INSERT,UPDATE,DELETE')`, false],
        [`${r}: tenant_proof を実行不可`, `has_function_privilege('${r}', 'app_auth.tenant_proof(text)', 'EXECUTE')`, false],
        [`${r}: companiesを変更不可`, `has_table_privilege('${r}', 'public.companies', 'INSERT,UPDATE,DELETE')`, false],
      );
    }
    assertions.push(
      ["app: migration_history を実行不可", `has_function_privilege('${APP_ROLE}', 'app_auth.migration_history()', 'EXECUTE')`, false],
      ["batch: migration_history を実行可(読み取り専用の履歴確認)", `has_function_privilege('${BATCH_ROLE}', 'app_auth.migration_history()', 'EXECUTE')`, true],
      ["app: user_proof を実行不可", `has_function_privilege('${APP_ROLE}', 'app_auth.user_proof(text,text)', 'EXECUTE')`, false],
      ["batch: user_proof を実行不可", `has_function_privilege('${BATCH_ROLE}', 'app_auth.user_proof(text,text)', 'EXECUTE')`, false],
      ["app: current_user_id を実行可", `has_function_privilege('${APP_ROLE}', 'app_auth.current_user_id()', 'EXECUTE')`, true],
      ["batch: current_user_id を実行不可", `has_function_privilege('${BATCH_ROLE}', 'app_auth.current_user_id()', 'EXECUTE')`, false],
      ["app: enter_tenant_system を実行不可", `has_function_privilege('${APP_ROLE}', 'app_auth.enter_tenant_system(text)', 'EXECUTE')`, false],
      ["batch: enter_tenant_system を実行可", `has_function_privilege('${BATCH_ROLE}', 'app_auth.enter_tenant_system(text)', 'EXECUTE')`, true],
      ["app: 監査ログは追記のみ", `has_table_privilege('${APP_ROLE}', 'public.audit_logs', 'UPDATE,DELETE')`, false],
      ["app: 通勤手当申請を読み取り・追加できる", `has_table_privilege('${APP_ROLE}', 'public.commute_requests', 'SELECT,INSERT')`, true],
      ["app: 通勤手当申請の決裁列のみ更新可",
        `NOT has_table_privilege('${APP_ROLE}', 'public.commute_requests', 'UPDATE,DELETE')
          AND (SELECT array_agg(attname::text ORDER BY attname::text) FROM pg_attribute
            WHERE attrelid = 'public.commute_requests'::regclass AND attnum > 0 AND NOT attisdropped
              AND has_column_privilege('${APP_ROLE}', attrelid, attnum, 'UPDATE'))
          = ARRAY['decidedAt', 'decidedById', 'status']`, true],
      ["app: 従業員ごとの法定休日は読み取り・追加・削除のみ(更新不可)", `has_table_privilege('${APP_ROLE}', 'public.employee_legal_holidays', 'SELECT,INSERT,DELETE') AND NOT has_any_column_privilege('${APP_ROLE}', 'public.employee_legal_holidays', 'UPDATE')`, true],
    );
    // 契約・課金: アプリは自法人のSELECTだけ。台帳には誰も直接触れない。関数はアプリだけが実行できる
    for (const t of BILLING_TABLES) {
      assertions.push(
        [`app: ${t} はSELECTのみ`, `has_table_privilege('${APP_ROLE}', 'public.${t}', 'SELECT') AND NOT has_table_privilege('${APP_ROLE}', 'public.${t}', 'INSERT,UPDATE,DELETE')`, true],
      );
    }
    for (const r of [APP_ROLE, BATCH_ROLE]) {
      assertions.push(
        [`${r}: 台帳 webhook_events に直接触れない`, `has_table_privilege('${r}', '${BILLING_LEDGER}', 'SELECT,INSERT,UPDATE,DELETE')`, false],
        [`${r}: 台帳に触れる列の権限もない`, `has_any_column_privilege('${r}', '${BILLING_LEDGER}', 'SELECT,INSERT,UPDATE')`, false],
      );
    }
    // 個人情報: アプリは SELECT/INSERT/UPDATE だけ(DELETEなし)。バッチは何も触れない
    assertions.push(
      [`app: ${PRIVATE_PROFILE_TABLE} は SELECT/INSERT/UPDATE のみ`, `has_table_privilege('${APP_ROLE}', 'public.${PRIVATE_PROFILE_TABLE}', 'SELECT,INSERT,UPDATE') AND NOT has_table_privilege('${APP_ROLE}', 'public.${PRIVATE_PROFILE_TABLE}', 'DELETE')`, true],
      [`batch: ${PRIVATE_PROFILE_TABLE} に触れない`, `has_any_column_privilege('${BATCH_ROLE}', 'public.${PRIVATE_PROFILE_TABLE}', 'SELECT,INSERT,UPDATE') OR has_table_privilege('${BATCH_ROLE}', 'public.${PRIVATE_PROFILE_TABLE}', 'DELETE')`, false],
      // 確定版の振込先スナップショット: アプリは SELECT/INSERT だけ(UPDATE/DELETEなし=追記のみ)。バッチは何も触れない
      [`app: ${BANK_SNAPSHOT_TABLE} は SELECT/INSERT のみ`, `has_table_privilege('${APP_ROLE}', 'public.${BANK_SNAPSHOT_TABLE}', 'SELECT,INSERT') AND NOT has_table_privilege('${APP_ROLE}', 'public.${BANK_SNAPSHOT_TABLE}', 'UPDATE,DELETE')`, true],
      [`batch: ${BANK_SNAPSHOT_TABLE} に触れない`, `has_any_column_privilege('${BATCH_ROLE}', 'public.${BANK_SNAPSHOT_TABLE}', 'SELECT,INSERT,UPDATE') OR has_table_privilege('${BATCH_ROLE}', 'public.${BANK_SNAPSHOT_TABLE}', 'DELETE')`, false],
    );
    // 2FA・break-glass: 表にはどのロールも触れない。関数は本人の2FA操作=talmo_appだけ、緊急解除=talmo_batchだけ
    for (const t of FUNCTION_ONLY_TABLES) {
      for (const r of [APP_ROLE, BATCH_ROLE]) {
        assertions.push([`${r}: ${t} に直接触れない`, `has_any_column_privilege('${r}', 'public.${t}', 'SELECT,INSERT,UPDATE') OR has_table_privilege('${r}', 'public.${t}', 'DELETE')`, false]);
      }
    }
    assertions.push(
      ["app: two_factor_succeed を実行可", `has_function_privilege('${APP_ROLE}', 'app_auth.two_factor_succeed(text,bigint,text,timestamptz)', 'EXECUTE')`, true],
      ["batch: two_factor_succeed を実行不可", `has_function_privilege('${BATCH_ROLE}', 'app_auth.two_factor_succeed(text,bigint,text,timestamptz)', 'EXECUTE')`, false],
      ["app: trusted_device_authenticate を実行可", `has_function_privilege('${APP_ROLE}', 'app_auth.trusted_device_authenticate(text,timestamptz)', 'EXECUTE')`, true],
      ["batch: trusted_device_authenticate を実行不可", `has_function_privilege('${BATCH_ROLE}', 'app_auth.trusted_device_authenticate(text,timestamptz)', 'EXECUTE')`, false],
      ["app: trusted_device_session_valid を実行可", `has_function_privilege('${APP_ROLE}', 'app_auth.trusted_device_session_valid(text,text,text,timestamptz)', 'EXECUTE')`, true],
      ["batch: trusted_device_session_valid を実行不可", `has_function_privilege('${BATCH_ROLE}', 'app_auth.trusted_device_session_valid(text,text,text,timestamptz)', 'EXECUTE')`, false],
      ["app: break_glass_execute を実行不可", `has_function_privilege('${APP_ROLE}', 'app_auth.break_glass_execute(text,text,text,text,text,text,text,text,text,text,text,text)', 'EXECUTE')`, false],
      ["batch: break_glass_execute を実行可", `has_function_privilege('${BATCH_ROLE}', 'app_auth.break_glass_execute(text,text,text,text,text,text,text,text,text,text,text,text)', 'EXECUTE')`, true],
      ["batch: 変更関数 break_glass_mutate を直接実行不可", `has_function_privilege('${BATCH_ROLE}', 'app_private.break_glass_mutate(text,text,text,text,text,text,text,text,text,timestamptz)', 'EXECUTE') OR has_function_privilege('${APP_ROLE}', 'app_private.break_glass_mutate(text,text,text,text,text,text,text,text,text,timestamptz)', 'EXECUTE')`, false],
      ["app/batch: 承認者の秘密表に触れない", `has_schema_privilege('${BATCH_ROLE}', 'app_private', 'USAGE') OR has_schema_privilege('${APP_ROLE}', 'app_private', 'USAGE') OR has_any_column_privilege('${BATCH_ROLE}', 'app_private.break_glass_approver', 'SELECT,INSERT,UPDATE,REFERENCES') OR has_any_column_privilege('${APP_ROLE}', 'app_private.break_glass_approver', 'SELECT,INSERT,UPDATE,REFERENCES') OR has_table_privilege('${BATCH_ROLE}', 'app_private.break_glass_approver', 'DELETE')`, false],
      // 最小権限: アプリは勤怠・確定済み給与期間・打刻・変更履歴を削除できない / バッチも監査ログを更新できない
      ["app: 確定済みの給与期間を削除不可", `has_table_privilege('${APP_ROLE}', 'public.payroll_runs', 'DELETE')`, false],
      ["app: 打刻・勤怠を削除不可", `has_table_privilege('${APP_ROLE}', 'public.time_events', 'DELETE') OR has_table_privilege('${APP_ROLE}', 'public.attendance_records', 'DELETE')`, false],
      ["batch: 監査ログを更新不可", `has_table_privilege('${BATCH_ROLE}', 'public.audit_logs', 'UPDATE')`, false],
    );
    for (const f of BILLING_FUNCTIONS) {
      assertions.push(
        [`app: ${f} を実行可`, `has_function_privilege('${APP_ROLE}', '${f}', 'EXECUTE')`, true],
        [`batch: ${f} を実行不可`, `has_function_privilege('${BATCH_ROLE}', '${f}', 'EXECUTE')`, false],
      );
    }
    assertions.push(
      ["batch: app_billing スキーマを使えない", `has_schema_privilege('${BATCH_ROLE}', 'app_billing', 'USAGE')`, false],
      ["app: app_billing に CREATE 不可", `has_schema_privilege('${APP_ROLE}', 'app_billing', 'CREATE')`, false],
    );
    const failed: string[] = [];
    for (const [label, expr, want] of assertions) {
      const v = (await q(`SELECT (${expr}) AS v`))[0].v as boolean;
      if (v !== want) failed.push(label);
    }
    checks.push(cmp("privileges", failed.length === 0, `権限${assertions.length}項目が最小権限どおり`, `権限の逸脱: ${failed.join(" / ")}`));
    const bad = await q(
      `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       CROSS JOIN unnest(ARRAY['talmo_app','talmo_batch']) AS r(rolname) CROSS JOIN unnest(ARRAY['TRUNCATE','REFERENCES','TRIGGER']) AS p(priv)
       WHERE c.relkind IN ('r','p') AND n.nspname IN ('public','legacy') AND has_table_privilege(r.rolname, c.oid, p.priv)`,
    );
    checks.push(cmp("no-truncate-references-trigger", bad[0].n === 0, "どの表にも TRUNCATE / REFERENCES / TRIGGER 権限なし", `${bad[0].n}件の権限が過剰です`));
  }

  // 5b. app_billing の関数: PUBLICに実行権限なし、SECURITY DEFINER は search_path 固定(is_entitled だけは呼び出し側の権限=INVOKER)
  {
    const fns = await q(
      `SELECT p.oid::regprocedure::text AS sig, p.prosecdef AS definer, coalesce(p.proconfig, '{}') AS cfg,
              EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE x.grantee = 0) AS public_exec
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'app_billing' ORDER BY 1`,
    );
    const bad: string[] = [];
    for (const f of fns) {
      const cfg = normalizePgTextArray(f.cfg);
      if (f.public_exec) bad.push(`${f.sig}: PUBLICが実行できる`);
      if (!cfg.includes("search_path=pg_catalog")) bad.push(`${f.sig}: search_path が固定されていない`);
      if (String(f.sig).startsWith("app_billing.is_entitled") ? f.definer : !f.definer) bad.push(`${f.sig}: SECURITY ${f.definer ? "DEFINER" : "INVOKER"} が想定と違う`);
    }
    checks.push(cmp("app-billing-functions", fns.length === BILLING_FUNCTIONS.length && bad.length === 0, `app_billing の関数${fns.length}個: PUBLIC実行なし・search_path固定`, `app_billing の関数が期待と一致しません(${fns.length}個): ${bad.join(" / ")}`));
  }

  // 6. ロール本人としての接続試験
  for (const [name, url] of [[APP_ROLE, input.appUrl], [BATCH_ROLE, input.batchUrl]] as const) {
    if (!url) {
      checks.push(ng(`login:${name}`, "接続URL(パスワード)が与えられていません"));
      continue;
    }
    const c = new Client({ connectionString: url, connectionTimeoutMillis: 15000 });
    try {
      await c.connect();
      const who = (await c.query(`SELECT current_user AS u, (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypass`)).rows[0];
      checks.push(cmp(`login:${name}`, who.u === name && who.bypass === false, `${name} として接続でき、RLSを迂回しない`, `接続ロールが想定と違うか、RLSを迂回できます(${who.u})`));

      await c.query("BEGIN");
      let ddlBlocked = false;
      try {
        await c.query("CREATE TABLE public.talmo_ddl_probe (x int)");
      } catch (e) {
        ddlBlocked = (e as { code?: string }).code === "42501";
      }
      await c.query("ROLLBACK");
      checks.push(cmp(`no-ddl:${name}`, ddlBlocked, "CREATE TABLE は permission denied", "DDLが実行できてしまいます(または想定外のエラー)"));

      // 法人コンテキストが無ければ、テナント表は0行(バイパスしていないこと)
      let visible = 0;
      // バッチには個人情報の表の権限を与えていない(読めない)ので、その表は数えない。権限が無いこと自体は 5. で検査する
      for (const t of PUBLIC_TABLES) if (!(FUNCTION_ONLY_TABLES as readonly string[]).includes(t) && !(name === BATCH_ROLE && (BATCH_BLIND_TABLES as readonly string[]).includes(t))) visible += Number((await c.query(`SELECT count(*)::int AS n FROM public."${t}"`)).rows[0].n);
      checks.push(cmp(`rls-fail-closed:${name}`, visible === 0, "法人コンテキスト無しではテナント表が0行", `法人コンテキスト無しで${visible}行が見えます`));

      if (name === BATCH_ROLE) {
        await c.query("BEGIN");
        let rejected = false;
        try {
          await c.query(`SELECT app_auth.enter_tenant_system('talmo-nonexistent-company')`);
        } catch (e) {
          rejected = (e as { code?: string }).code === "42501";
        }
        await c.query("ROLLBACK");
        checks.push(cmp("batch-system-context-verified", rejected, "存在しない法人へは system コンテキストに入れない", "存在しない法人でもsystemコンテキストに入れてしまいます"));
      }
    } catch (e) {
      checks.push(ng(`login:${name}`, `接続または試験に失敗: ${redact(e instanceof Error ? e.message : String(e), input.secrets ?? [])}`));
    } finally {
      await c.end().catch(() => undefined);
    }
  }

  return checks;
}

// ---------------------------------------------------------------------------
// bootstrap 本体
// ---------------------------------------------------------------------------

export interface BootstrapOptions {
  adminUrl: string | undefined;
  expectHost: string | undefined;
  expectDatabase: string | undefined;
  apply: boolean;
  ack: string | undefined;
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  /** prisma migrate deploy の実行(試験で差し替え可)。標準出力は返さず、秘密値を含めない要約だけ返す */
  migrate?: (adminUrl: string) => Promise<string>;
  root?: string;
}

export interface BootstrapResult {
  mode: "plan" | "apply";
  exitCode: number;
  state?: Inspection["state"];
  blockers: string[];
  checks: Check[];
}

export function runPrismaMigrateDeploy(root: string, secrets: string[]) {
  return (adminUrl: string) =>
    new Promise<string>((resolve, reject) => {
      execFile("npx", ["prisma", "migrate", "deploy"], { cwd: root, env: { ...process.env, DATABASE_URL: adminUrl }, timeout: 300000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
        const text = redact(`${stdout}\n${stderr}`, secrets);
        const summary = text
          .split("\n")
          .filter((l) => /migration|applied|No pending|Error|error/i.test(l) && !/Datasource|postgres(ql)?:\/\//i.test(l))
          .slice(-12)
          .join("\n");
        if (err) reject(new Error(`prisma migrate deploy が失敗しました\n${summary}`));
        else resolve(summary);
      });
    });
}

export async function runManagedBootstrap(o: BootstrapOptions): Promise<BootstrapResult> {
  const root = o.root ?? process.cwd();
  const target = parseTarget(o.adminUrl, "管理接続URL", { host: o.expectHost, database: o.expectDatabase });
  const adminPassword = decodeURIComponent(target.url.password);
  const pw = readRolePasswords(o.env, adminPassword);
  const secrets = [...secretsOf(o.adminUrl), pw.app, pw.batch, adminPassword].filter((x): x is string => !!x);
  const migrations = repoMigrations(root);
  const mode = o.apply ? "apply" : "plan";
  const log = (l: string) => o.log(redact(l, secrets));
  const result: BootstrapResult = { mode, exitCode: 0, blockers: [], checks: [] };

  log(`[managed-bootstrap] モード: ${mode === "plan" ? "計画(書込なし)" : "適用"} / 接続先: ${describeTarget(target)}`);

  if (o.apply) {
    const want = bootstrapAck(target);
    if (o.ack !== want) {
      log(`[managed-bootstrap] 拒否: ${BOOTSTRAP_ACK_ENV} が必要です。値は「${want}」(接続先に結び付いています)`);
      result.blockers.push("確認値が未設定または不一致");
      result.exitCode = 3;
      return result;
    }
  }

  const admin = new Client({ connectionString: o.adminUrl, connectionTimeoutMillis: 20000 });
  await admin.connect();
  try {
    // 読み取り専用で現状を調べる
    await admin.query("BEGIN READ ONLY");
    const insp = await inspectTarget(admin, migrations);
    await admin.query("ROLLBACK");
    result.state = insp.state;
    result.blockers = [...insp.blockers, ...pw.problems];

    log(`[managed-bootstrap] サーバ: PostgreSQL ${Math.floor(insp.serverVersionNum / 10000)} / 管理ロール: ${insp.currentUser}`);
    log(`[managed-bootstrap] 管理ロール属性: superuser=${insp.admin.rolsuper} createrole=${insp.admin.rolcreaterole} bypassrls=${insp.admin.rolbypassrls}(BYPASSRLSは不要・使わない)`);
    log(`[managed-bootstrap] DB状態: ${insp.state}(ユーザーテーブル ${insp.userRelations.length})`);
    if (insp.state === "upgradeable") log(`[managed-bootstrap] 未適用のmigration(${insp.pending.length}件): ${insp.pending.join(", ")}`);
    for (const r of [APP_ROLE, BATCH_ROLE]) log(`[managed-bootstrap] ロール ${r}: ${insp.roles[r] ? "既存(パスワードのみ更新)" : "未作成(LOGIN, NOBYPASSRLS で作成)"}`);
    log(`[managed-bootstrap] パスワード環境変数: ${pw.problems.length ? "不備あり" : "OK(値は表示しません)"}`);

    if (result.blockers.length) {
      for (const b of result.blockers) log(`[managed-bootstrap] 停止要因: ${b}`);
      result.exitCode = 2;
      return result;
    }

    const steps = [
      "ロール talmo_app / talmo_batch を作成または更新(LOGIN・NOBYPASSRLS・パスワードはSCRAM検証子)",
      insp.state === "pristine"
        ? `prisma migrate deploy(${migrations.length}件)`
        : insp.state === "upgradeable"
          ? `prisma migrate deploy(未適用 ${insp.pending.length}件のみ: ${insp.pending.join(", ")})`
          : "migrationは適用済みのためスキップ",
      "事後条件の検証(履歴・所有者・ロール属性・RLS/ポリシー・権限・接続)",
    ];
    steps.forEach((s, i) => log(`[managed-bootstrap] 手順${i + 1}: ${s}`));

    if (!o.apply) {
      log("[managed-bootstrap] 計画のみ。何も変更していません。適用するには --apply と確認値を指定してください");
      return result;
    }

    // 適用。同時実行を防ぐロック(セッション)。DROP/TRUNCATE/DELETE は発行しない
    const got = (await admin.query(`SELECT pg_try_advisory_lock(hashtext('talmo_managed_bootstrap')) AS l`)).rows[0].l;
    if (!got) throw new Error("別のbootstrapが実行中です");
    for (const [name, password] of [[APP_ROLE, pw.app!], [BATCH_ROLE, pw.batch!]] as const) {
      await ensureLoginRole(admin, name, password, !!insp.roles[name]);
      log(`[managed-bootstrap] ロール ${name}: ${insp.roles[name] ? "パスワード更新" : "作成"}`);
    }
    if (insp.state === "pristine" || insp.state === "upgradeable") {
      const migrate = o.migrate ?? runPrismaMigrateDeploy(root, secrets);
      const out = await migrate(o.adminUrl!);
      log(`[managed-bootstrap] migrate deploy 完了\n${out}`);
    }

    result.checks = await verifyTarget(target, o.adminUrl!, pw.app!, pw.batch!, migrations, secrets);
    for (const c of result.checks) log(`[managed-bootstrap] ${c.ok ? "OK  " : "NG  "} ${c.id}: ${c.detail}`);
    if (result.checks.some((c) => !c.ok)) {
      result.exitCode = 4;
      log("[managed-bootstrap] 事後条件に失敗がありました。アプリを接続しないでください(DBは変更したまま。削除はしません)");
    } else {
      log("[managed-bootstrap] 事後条件はすべて合格");
    }
    return result;
  } finally {
    await admin.query("ROLLBACK").catch(() => undefined);
    await admin.end().catch(() => undefined);
  }
}

/** 管理ロールの読み取り専用トランザクション + ロール本人の接続で事後条件を調べる */
export async function verifyTarget(target: Target, adminUrl: string, appPassword: string | undefined, batchPassword: string | undefined, migrations: RepoMigration[], secrets: string[]): Promise<Check[]> {
  const admin = new Client({ connectionString: adminUrl, connectionTimeoutMillis: 20000 });
  await admin.connect();
  try {
    await admin.query("BEGIN READ ONLY");
    const checks = await checkPostconditions({
      admin,
      migrations,
      appUrl: appPassword ? urlFor(target, APP_ROLE, appPassword) : undefined,
      batchUrl: batchPassword ? urlFor(target, BATCH_ROLE, batchPassword) : undefined,
      secrets,
    });
    await admin.query("ROLLBACK");
    return checks;
  } finally {
    await admin.end().catch(() => undefined);
  }
}
