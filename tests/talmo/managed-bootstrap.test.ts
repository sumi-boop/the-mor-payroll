/**
 * マネージドPostgreSQL(Render等)向け bootstrap の試験。ローカル使い捨てPostgreSQLの中に、Renderと同じ制約の管理ロール
 * (NOSUPERUSER / CREATEROLE / NOBYPASSRLS)と空のDBを作って実行する。外部サービスには接続しない。
 * ロール talmo_app / talmo_batch はクラスタ共通なので、終了時にローカル試験用の状態へ戻す。
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";
import {
  assertLocalDisposableUrl, DEFAULT_LOCAL_APP_PASSWORD, DEFAULT_LOCAL_BATCH_PASSWORD, dropDatabase, recreateDatabase, urlWith,
} from "../../scripts/lib/local-db";
import {
  BOOTSTRAP_ACK_ENV, RELATIONS_ADDED_BY, bootstrapAck, ensureLoginRole, isRenderInternalHost, normalizePgTextArray, parseTarget, readRolePasswords, redact, repoMigrations, runManagedBootstrap, scramVerifier, verifyTarget,
  type BootstrapOptions, type BootstrapResult,
} from "../../scripts/lib/managed-db";

const base = () => assertLocalDisposableUrl(process.env.DATABASE_URL).toString(); // ローカル使い捨てクラスタの管理(スーパーユーザー)接続
const ADMIN_ROLE = "talmo_render_admin";
const DB = "talmo_managed_check";
const DIRTY_DB = "talmo_managed_dirty";
const UPG_DB = "talmo_managed_upgrade";
const strong = () => crypto.randomBytes(24).toString("hex"); // 48文字
const adminPassword = strong();
const appPassword = strong();
const batchPassword = strong();
const host = () => new URL(base()).hostname;
const urlOf = (db: string) => urlWith(base(), { database: db, user: ADMIN_ROLE, password: adminPassword });

async function su<T>(fn: (c: Client) => Promise<T>, database?: string): Promise<T> {
  const c = new Client({ connectionString: database ? urlWith(base(), { database }) : base() });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

function options(db: string, over: Partial<BootstrapOptions> = {}): BootstrapOptions & { lines: string[] } {
  const lines: string[] = [];
  const url = urlOf(db);
  return {
    adminUrl: url,
    expectHost: host(),
    expectDatabase: db,
    apply: false,
    ack: undefined,
    env: { TALMO_APP_DB_PASSWORD: appPassword, TALMO_BATCH_DB_PASSWORD: batchPassword },
    log: (l) => lines.push(l),
    lines,
    ...over,
  };
}
const applyOptions = (db: string, over: Partial<BootstrapOptions> = {}) =>
  options(db, { apply: true, ack: bootstrapAck(parseTarget(urlOf(db), "x", { host: host(), database: db })), ...over });

const verifiers = async () =>
  su(async (c) => (await c.query(`SELECT rolname, rolpassword FROM pg_authid WHERE rolname IN ('talmo_app','talmo_batch') ORDER BY rolname`)).rows);
const relations = (db: string) =>
  su(async (c) => (await c.query(`SELECT n.nspname || '.' || c.relname AS r FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r','p','v','m','S') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%' ORDER BY 1`)).rows.map((r) => r.r as string), db);

function recordStatements() {
  const seen: string[] = [];
  const orig = Client.prototype.query as unknown as (...a: unknown[]) => unknown;
  vi.spyOn(Client.prototype, "query").mockImplementation(function (this: Client, ...args: unknown[]) {
    const a = args[0];
    seen.push(typeof a === "string" ? a : String((a as { text?: string })?.text ?? ""));
    return orig.apply(this, args);
  } as never);
  return seen;
}

const noSecrets = (lines: string[]) => {
  const text = lines.join("\n");
  for (const s of [adminPassword, appPassword, batchPassword]) expect(text).not.toContain(s);
  expect(text).not.toMatch(/postgres(ql)?:\/\//);
  expect(text).not.toMatch(/SCRAM-SHA-256\$/);
};

beforeAll(async () => {
  // Renderと同じ制約の管理ロール: NOSUPERUSER / CREATEROLE / NOBYPASSRLS(DB作成権限も無し)
  await su(async (c) => {
    await c.query(`DROP ROLE IF EXISTS ${ADMIN_ROLE}`).catch(() => undefined);
    await c.query(`CREATE ROLE ${ADMIN_ROLE} LOGIN PASSWORD '${adminPassword}' NOSUPERUSER CREATEROLE NOBYPASSRLS NOCREATEDB NOREPLICATION`);
    // 既存ロール(globalSetupがローカル試験用に作成済み)を、このロールが管理できるようにする(PostgreSQL 16+ の CREATEROLE の仕様)
    for (const r of ["talmo_app", "talmo_batch"]) await c.query(`GRANT ${r} TO ${ADMIN_ROLE} WITH ADMIN OPTION`);
  });
  for (const db of [DB, DIRTY_DB, UPG_DB]) {
    await recreateDatabase(base(), db);
    await su((c) => c.query(`ALTER DATABASE ${db} OWNER TO ${ADMIN_ROLE}`));
  }
}, 120000);

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  await dropDatabase(base(), DB);
  await dropDatabase(base(), DIRTY_DB);
  await dropDatabase(base(), UPG_DB);
  await su(async (c) => {
    // ローカル試験用の状態へ戻す(他の試験ファイルが使う既定パスワード)
    await c.query(`ALTER ROLE talmo_app NOSUPERUSER NOBYPASSRLS PASSWORD '${DEFAULT_LOCAL_APP_PASSWORD}'`);
    await c.query(`ALTER ROLE talmo_batch NOSUPERUSER NOBYPASSRLS PASSWORD '${DEFAULT_LOCAL_BATCH_PASSWORD}'`);
    await c.query(`DROP ROLE IF EXISTS ${ADMIN_ROLE}`);
  });
}, 60000);

describe("前提: 管理ロールは Render と同じ制約", () => {
  it("CREATEROLE あり・SUPERUSER なし・BYPASSRLS なし(よって BYPASSRLS ロールは作れない)", async () => {
    const r = await su(async (c) => (await c.query(`SELECT rolsuper, rolcreaterole, rolbypassrls, rolcreatedb FROM pg_roles WHERE rolname = '${ADMIN_ROLE}'`)).rows[0]);
    expect(r).toEqual({ rolsuper: false, rolcreaterole: true, rolbypassrls: false, rolcreatedb: false });
    const c = new Client({ connectionString: urlOf(DB) });
    await c.connect();
    try {
      await expect(c.query(`CREATE ROLE talmo_bypass_probe BYPASSRLS`)).rejects.toThrow(/permission denied|BYPASSRLS/i);
    } finally {
      await c.end();
    }
  });
});

describe("計画(既定)は何も書かない", () => {
  it("空のDBに対する計画: 終了コード0・状態 pristine・DBもロールも変更しない・秘密値と接続URLを出さない", async () => {
    const before = { roles: await verifiers(), rel: await relations(DB) };
    const seen = recordStatements();
    const o = options(DB);
    const r = await runManagedBootstrap(o);
    expect(r).toMatchObject({ mode: "plan", exitCode: 0, state: "pristine", blockers: [] });
    expect(await verifiers()).toEqual(before.roles);
    expect(await relations(DB)).toEqual([]);
    expect(seen.filter((s) => /^\s*(CREATE|ALTER|DROP|GRANT|REVOKE|INSERT|UPDATE|DELETE|TRUNCATE|COMMIT)\b/i.test(s))).toEqual([]);
    expect(seen).toContain("BEGIN READ ONLY");
    noSecrets(o.lines);
    expect(o.lines.join("\n")).toContain("計画のみ");
    expect(o.lines.join("\n")).toContain("createrole=true");
    expect(o.lines.join("\n")).toContain("bypassrls=false");
  });

  it("確認値を渡しても --apply が無ければ書かない", async () => {
    const o = options(DB, { ack: bootstrapAck(parseTarget(urlOf(DB), "x", { host: host(), database: DB })) });
    const r = await runManagedBootstrap(o);
    expect(r.mode).toBe("plan");
    expect(await relations(DB)).toEqual([]);
  });
});

describe("安全装置", () => {
  it("--apply でも確認値が無い・違う・別DB用なら拒否し、何も書かない(接続もしない)", async () => {
    const before = await verifiers();
    for (const ack of [undefined, "yes", "APPLY-TALMO-MANAGED-BOOTSTRAP", bootstrapAck(parseTarget(urlOf(DIRTY_DB), "x", { host: host(), database: DIRTY_DB }))]) {
      const o = applyOptions(DB, { ack });
      const r = await runManagedBootstrap(o);
      expect(r.exitCode).toBe(3);
      noSecrets(o.lines);
    }
    expect(await verifiers()).toEqual(before);
    expect(await relations(DB)).toEqual([]);
    expect(BOOTSTRAP_ACK_ENV).toBe("TALMO_MANAGED_BOOTSTRAP_ACK");
  });

  it("接続先のホスト/DB名の明示が必須で、一致しなければ接続前に停止する。ローカル以外は sslmode 必須", async () => {
    await expect(runManagedBootstrap(options(DB, { expectDatabase: DIRTY_DB }))).rejects.toThrow(/DB名/);
    await expect(runManagedBootstrap(options(DB, { expectHost: "other.example.com" }))).rejects.toThrow(/ホスト/);
    await expect(runManagedBootstrap(options(DB, { expectHost: undefined }))).rejects.toThrow(/expect-host/);
    await expect(runManagedBootstrap(options(DB, { adminUrl: undefined }))).rejects.toThrow(/未設定/);
    await expect(runManagedBootstrap(options(DB, { adminUrl: "mysql://u:p@h/db" }))).rejects.toThrow(/PostgreSQL/);
    expect(() => parseTarget("postgresql://a:b@x.render.com/db", "u", { host: "x.render.com", database: "db" })).toThrow(/sslmode/);
  });

  it("パスワードは環境変数から。未設定・短い・同一・ローカル既定値・管理者と同じ、は適用前に停止し、何も書かない", async () => {
    const bad: Array<Record<string, string>> = [
      {},
      { TALMO_APP_DB_PASSWORD: appPassword },
      { TALMO_APP_DB_PASSWORD: "short", TALMO_BATCH_DB_PASSWORD: batchPassword },
      { TALMO_APP_DB_PASSWORD: appPassword, TALMO_BATCH_DB_PASSWORD: appPassword },
      { TALMO_APP_DB_PASSWORD: DEFAULT_LOCAL_APP_PASSWORD, TALMO_BATCH_DB_PASSWORD: batchPassword },
      { TALMO_APP_DB_PASSWORD: adminPassword, TALMO_BATCH_DB_PASSWORD: batchPassword },
    ];
    for (const env of bad) {
      const o = applyOptions(DB, { env });
      const r = await runManagedBootstrap(o);
      expect(r.exitCode, JSON.stringify(Object.keys(env))).toBe(2);
      expect(r.blockers.length).toBeGreaterThan(0);
      noSecrets(o.lines);
    }
    expect(await relations(DB)).toEqual([]);
    expect(readRolePasswords({ TALMO_APP_DB_PASSWORD: appPassword, TALMO_BATCH_DB_PASSWORD: batchPassword }, adminPassword).problems).toEqual([]);
  });

  it("想定外の既存テーブルがあるDBは、計画でも適用でも停止し、何も変更しない(削除もしない)", async () => {
    await su((c) => c.query(`CREATE TABLE public.surprise (id int)`), DIRTY_DB);
    const before = await verifiers();
    for (const apply of [false, true]) {
      const o = apply ? applyOptions(DIRTY_DB) : options(DIRTY_DB);
      const r = await runManagedBootstrap(o);
      expect(r.exitCode).toBe(2);
      expect(r.state).toBe("unexpected");
      expect(r.blockers.join("\n")).toMatch(/想定外の既存オブジェクト/);
      expect(o.lines.join("\n")).toContain("public.surprise");
      noSecrets(o.lines);
    }
    expect(await relations(DIRTY_DB)).toEqual(["public.surprise"]);
    expect(await verifiers()).toEqual(before);
  });

  it("既存ロールに想定外の属性(BYPASSRLS等)があれば、自動で直さず停止する", async () => {
    await su((c) => c.query(`ALTER ROLE talmo_batch BYPASSRLS`));
    try {
      const o = applyOptions(DB);
      const r = await runManagedBootstrap(o);
      expect(r.exitCode).toBe(2);
      expect(r.blockers.join("\n")).toMatch(/talmo_batch.*rolbypassrls/);
      expect(await relations(DB)).toEqual([]);
    } finally {
      await su((c) => c.query(`ALTER ROLE talmo_batch NOBYPASSRLS`));
    }
  });
});

describe("sslmode=disable は Render 内部ホストを期待ホストと完全一致で指定した場合だけ", () => {
  const url = (h: string, mode = "disable") => `postgresql://talmo_app:pw-value-123@${h}:5432/talmo?sslmode=${mode}`;
  const parse = (h: string, expectHost = h, mode = "disable") => parseTarget(url(h, mode), "u", { host: expectHost, database: "talmo" });

  it("内部ホスト(dpg-...、ドットなし)でも disable は拒否(平文の例外なし)。require 以上は合格し、ホスト・DB名は従来どおり照合される", () => {
    for (const h of ["dpg-abc123-a", "dpg-d1a2b3c4d5e6f7g8-a", "dpg-xyz"]) {
      expect(() => parse(h), h).toThrow(/sslmode/);
      expect(parse(h, h, "require").host).toBe(h);
    }
    expect(() => parse("dpg-abc123-a", "dpg-abc123-b", "require")).toThrow(/expect-host/); // 期待ホスト不一致
    expect(() => parseTarget(url("dpg-abc123-a", "require"), "u", { host: "dpg-abc123-a", database: "other" })).toThrow(/DB名/);
    expect(() => parseTarget(url("dpg-abc123-a"), "u", { host: undefined, database: "talmo" })).toThrow(/expect-host/);
  });

  it("外部ホスト・一般ホスト・IP・類似/不正な名前では disable を拒否する", () => {
    const bad = [
      "dpg-abc123-a.singapore-postgres.render.com", // 外部ホスト(ドットあり)
      "dpg-abc123-a.internal", // ドットあり
      "db.example.com",
      "10.0.0.5",
      "[2001:db8::1]",
      "dpg-", // 不完全
      "dpg--a", // 連続ハイフン
      "dpg-abc_123-a", // 不正文字
      "dpg-abc123-a-", // 末尾ハイフン
      "xdpg-abc123-a", // 前方に余分
      "dpg.abc123-a",
      "dpgabc123-a",
      "internal-host",
    ];
    for (const h of bad) expect(() => parse(h), h).toThrow(/sslmode/);
    expect(isRenderInternalHost("dpg-abc123-a")).toBe(true);
    for (const h of ["dpg-abc123-a.x", "Dpg-abc", "dpg-", ""]) expect(isRenderInternalHost(h), h).toBe(false);
  });

  it("disable 以外(未指定・prefer・allow など)は内部ホストでも拒否。require 以上は従来どおり合格", () => {
    for (const mode of ["prefer", "allow", "no-verify", ""]) expect(() => parse("dpg-abc123-a", "dpg-abc123-a", mode), mode).toThrow(/sslmode/);
    expect(() => parseTarget("postgresql://u:p@dpg-abc123-a/talmo", "u", { host: "dpg-abc123-a", database: "talmo" })).toThrow(/sslmode/);
    for (const mode of ["require", "verify-ca", "verify-full"]) expect(parse("db.example.com", "db.example.com", mode).host).toBe("db.example.com");
  });
});

describe("ロールの作成と更新(Render相当の管理ロール)", () => {
  it("新規ロールは LOGIN・NOBYPASSRLS 等で作られ(BYPASSRLSを要求しない)、2回目はパスワードだけ更新する(冪等)", async () => {
    const name = "talmo_ctest_role";
    const c = new Client({ connectionString: urlOf(DB) });
    await c.connect();
    try {
      await ensureLoginRole(c, name, strong(), false);
      const attrs = () => su(async (s) => (await s.query(`SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolpassword FROM pg_authid WHERE rolname = '${name}'`)).rows[0]);
      const a = await attrs();
      expect(a).toMatchObject({ rolcanlogin: true, rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false });
      expect(a.rolpassword).toMatch(/^SCRAM-SHA-256\$/);
      await ensureLoginRole(c, name, strong(), true);
      const b = await attrs();
      expect(b).toMatchObject({ rolcanlogin: true, rolbypassrls: false });
      expect(b.rolpassword).not.toBe(a.rolpassword);
      await expect(ensureLoginRole(c, 'x"; DROP ROLE y; --', strong(), false)).rejects.toThrow(/不正なロール名/);
    } finally {
      await c.end();
      await su((s) => s.query(`DROP ROLE IF EXISTS ${name}`));
    }
  });
});

describe("適用(Render相当: CREATEROLEあり・BYPASSRLSなし)", () => {
  let first: BootstrapResult;
  let firstLines: string[];

  it("空のDBへ ロール作成 → migration → 事後条件 まで通る。DROP / TRUNCATE / DELETE は発行しない", async () => {
    const seen = recordStatements();
    const o = applyOptions(DB);
    first = await runManagedBootstrap(o);
    firstLines = o.lines;
    expect(first.exitCode, o.lines.join("\n")).toBe(0);
    expect(first.checks.length).toBeGreaterThan(15);
    expect(first.checks.filter((c) => !c.ok)).toEqual([]);
    expect(seen.filter((s) => /^\s*(DROP|TRUNCATE|DELETE)\b/i.test(s))).toEqual([]);
    noSecrets(o.lines);
    // 平文パスワードはサーバへ送らない(SCRAM検証子だけ)
    for (const s of seen) for (const p of [appPassword, batchPassword]) expect(s).not.toContain(p);
  }, 180000);

  it("事後条件: 履歴・所有者・ロール属性・RLS/ポリシー・アプリのDDL不可/バイパス不可・接続", async () => {
    const ids = first.checks.map((c) => c.id);
    for (const id of [
      "migration-history", "tables", "table-ownership", "function-ownership", "app-batch-own-nothing", "role:talmo_app", "role:talmo_batch", "role-memberships",
      "rls-enabled", "rls-policies", "rls-no-public-policy", "rls-companies-select-only", "privileges", "no-truncate-references-trigger",
      "login:talmo_app", "login:talmo_batch", "no-ddl:talmo_app", "no-ddl:talmo_batch", "rls-fail-closed:talmo_app", "rls-fail-closed:talmo_batch", "batch-system-context-verified",
    ]) expect(ids, id).toContain(id);

    // 独立にSQLでも確認する
    await su(async (c) => {
      const roles = (await c.query(`SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls FROM pg_roles WHERE rolname IN ('talmo_app','talmo_batch') ORDER BY 1`)).rows;
      expect(roles).toEqual([
        { rolname: "talmo_app", rolcanlogin: true, rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false },
        { rolname: "talmo_batch", rolcanlogin: true, rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false },
      ]);
    });
    await su(async (c) => {
      const owners = (await c.query(`SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname IN ('public','legacy','app_private')`)).rows.map((r) => r.tableowner);
      expect(owners).toEqual([ADMIN_ROLE]);
      expect((await c.query(`SELECT count(*)::int AS n FROM pg_policy`)).rows[0].n).toBe(87); // 66 + 契約・課金4 + 個人情報3(SELECT/INSERT/UPDATE。batch用なし) + 振込先スナップショット2(SELECT/INSERT。batch用なし) + QR打刻の表示セッション・店長確認の2表×(app・batch)=4
      const hist = (await c.query(`SELECT migration_name FROM _prisma_migrations ORDER BY 1`)).rows.map((r) => r.migration_name);
      expect(hist).toEqual(repoMigrations().map((m) => m.name));
    }, DB);

    // 本人の接続: アプリは DDL できず、RLSを越えられない(法人コンテキスト無しで0行)。バッチもバイパスしない
    for (const [user, password] of [["talmo_app", appPassword], ["talmo_batch", batchPassword]] as const) {
      const c = new Client({ connectionString: urlWith(base(), { database: DB, user, password }) });
      await c.connect();
      try {
        await expect(c.query(`CREATE TABLE public.evil (a int)`)).rejects.toThrow(/permission denied/);
        await expect(c.query(`ALTER ROLE ${user} BYPASSRLS`)).rejects.toThrow(/permission denied|must be/i);
        expect((await c.query(`SELECT count(*)::int AS n FROM companies`)).rows[0].n).toBe(0);
      } finally {
        await c.end();
      }
    }
  });

  it("冪等: 2回目の適用は migrate を呼ばず(状態 migrated)、ロールのパスワードだけ更新し、全事後条件が通る", async () => {
    const migrate = vi.fn(async () => {
      throw new Error("migrate は呼ばれてはならない");
    });
    const before = await relations(DB);
    const verifiersBefore = await verifiers();
    const rotated = strong();
    const o = applyOptions(DB, { migrate, env: { TALMO_APP_DB_PASSWORD: rotated, TALMO_BATCH_DB_PASSWORD: batchPassword } });
    const r = await runManagedBootstrap(o);
    expect(r.exitCode, o.lines.join("\n")).toBe(0);
    expect(r.state).toBe("migrated");
    expect(migrate).not.toHaveBeenCalled();
    expect(await relations(DB)).toEqual(before);
    const after = await verifiers();
    expect(after.find((x) => x.rolname === "talmo_app")?.rolpassword).not.toBe(verifiersBefore.find((x) => x.rolname === "talmo_app")?.rolpassword);
    // ローテーション後の新パスワードで接続でき、古いパスワードでは接続できない
    const ok = new Client({ connectionString: urlWith(base(), { database: DB, user: "talmo_app", password: rotated }) });
    await ok.connect();
    await ok.end();
    const old = new Client({ connectionString: urlWith(base(), { database: DB, user: "talmo_app", password: appPassword }) });
    await expect(old.connect()).rejects.toThrow(/password authentication failed/);
    noSecrets(o.lines);
    // 後続の試験のために元のパスワードへ戻す
    const o2 = applyOptions(DB, { migrate });
    expect((await runManagedBootstrap(o2)).exitCode).toBe(0);
  }, 120000);

  it("適用済みDBでも、想定外のテーブルが増えていれば停止する(自動で直さない)", async () => {
    await su((c) => c.query(`CREATE TABLE public.surprise_after (id int)`), DB);
    try {
      const r = await runManagedBootstrap(applyOptions(DB));
      expect(r.exitCode).toBe(2);
      expect(r.state).toBe("unexpected");
    } finally {
      await su((c) => c.query(`DROP TABLE public.surprise_after`), DB);
    }
  });

  it("事後条件の検証コマンド相当(verifyTarget)は、権限が逸脱したら失敗を返す", async () => {
    const target = parseTarget(urlOf(DB), "x", { host: host(), database: DB });
    const good = await verifyTarget(target, urlOf(DB), appPassword, batchPassword, repoMigrations(), []);
    expect(good.filter((c) => !c.ok)).toEqual([]);

    // アプリロールに過剰な権限を与えた状態を作って、検出されることを確認する(終了後に必ず戻す)
    await su((c) => c.query(`GRANT TRUNCATE ON public.employees TO talmo_app`), DB);
    try {
      const bad = await verifyTarget(target, urlOf(DB), appPassword, batchPassword, repoMigrations(), []);
      expect(bad.find((c) => c.id === "no-truncate-references-trigger")?.ok).toBe(false);
    } finally {
      await su((c) => c.query(`REVOKE TRUNCATE ON public.employees FROM talmo_app`), DB);
    }
    await su((c) => c.query(`ALTER TABLE public.employees DISABLE ROW LEVEL SECURITY`), DB);
    try {
      const bad = await verifyTarget(target, urlOf(DB), appPassword, batchPassword, repoMigrations(), []);
      expect(bad.find((c) => c.id === "rls-enabled")?.ok).toBe(false);
    } finally {
      await su((c) => c.query(`ALTER TABLE public.employees ENABLE ROW LEVEL SECURITY`), DB);
    }
    // パスワードを与えなければ接続試験は失敗扱い(省略で合格にならない)
    const noLogin = await verifyTarget(target, urlOf(DB), undefined, undefined, repoMigrations(), []);
    expect(noLogin.find((c) => c.id === "login:talmo_app")?.ok).toBe(false);
  }, 120000);

  it("初回実行のログ: 手順と結果が分かり、パスワード・接続URL・検証子を含まない", () => {
    const text = firstLines.join("\n");
    expect(text).toContain("DB状態: pristine");
    expect(text).toContain("migrate deploy 完了");
    expect(text).toContain("事後条件はすべて合格");
    noSecrets(firstLines);
  });
});

describe("既存DBへの追補(upgradeable): 履歴が厳密な先頭一致で、未適用が1件以上のときだけ", () => {
  const last = repoMigrations()[repoMigrations().length - 1].name;
  const first = repoMigrations()[0].name;
  const q = (sql: string) => su((c) => c.query(sql), UPG_DB);
  const history = () => su(async (c) => (await c.query(`SELECT migration_name, checksum, finished_at, rolled_back_at FROM _prisma_migrations ORDER BY migration_name COLLATE "C"`)).rows, UPG_DB);

  /** 最後のmigrationだけ未適用の状態にする(試験用の準備。そのmigrationのロールバックSQLを流し、履歴の行を消す) */
  const downgrade = async () => {
    await q(fs.readFileSync(path.join(process.cwd(), "prisma", "rollback", `${last}.down.sql`), "utf8"));
    await q(`DELETE FROM _prisma_migrations WHERE migration_name = '${last}'`);
  };
  /** 履歴表を丸ごと退避して、tamper後に元へ戻す */
  const withTamper = async (tamper: string, fn: () => Promise<void>) => {
    const rows = await su(async (c) => (await c.query(`SELECT * FROM _prisma_migrations`)).rows, UPG_DB);
    await q(tamper);
    try {
      await fn();
    } finally {
      await su(async (c) => {
        await c.query(`DELETE FROM _prisma_migrations`);
        for (const r of rows) {
          await c.query(`INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name, logs, rolled_back_at, started_at, applied_steps_count) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [r.id, r.checksum, r.finished_at, r.migration_name, r.logs, r.rolled_back_at, r.started_at, r.applied_steps_count]);
        }
      }, UPG_DB);
    }
  };

  beforeAll(async () => {
    const r = await runManagedBootstrap(applyOptions(UPG_DB));
    expect(r.exitCode).toBe(0);
  }, 180000);

  it("計画: 先頭一致なら upgradeable。未適用名を表示し、書込は0(履歴もロールも変わらない)", async () => {
    await downgrade();
    const beforeHist = await history();
    const beforeRoles = await verifiers();
    const seen = recordStatements();
    const o = options(UPG_DB);
    const r = await runManagedBootstrap(o);
    expect(r).toMatchObject({ mode: "plan", exitCode: 0, state: "upgradeable", blockers: [] });
    expect(o.lines.join("\n")).toContain(last);
    expect(o.lines.join("\n")).toContain("未適用のmigration(1件)");
    expect(seen.filter((s) => /^\s*(CREATE|ALTER|DROP|GRANT|REVOKE|INSERT|UPDATE|DELETE|TRUNCATE|COMMIT)\b/i.test(s))).toEqual([]);
    expect(await history()).toEqual(beforeHist);
    expect(await verifiers()).toEqual(beforeRoles);
    noSecrets(o.lines);
  });

  it("適用: 既存ロールのパスワードを更新し、未適用だけを migrate deploy で適用し、全事後条件を再検証する", async () => {
    await downgrade();
    const before = await history();
    const o = applyOptions(UPG_DB);
    const r = await runManagedBootstrap(o);
    expect(r.exitCode, o.lines.join("\n")).toBe(0);
    expect(r.state).toBe("upgradeable");
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    const after = await history();
    expect(after.map((x) => x.migration_name)).toEqual(repoMigrations().map((m) => m.name));
    // 既に適用済みの行は再適用されていない(同じ checksum・完了時刻)
    expect(after.slice(0, before.length)).toEqual(before);
    expect(o.lines.join("\n")).toContain("ロール talmo_app: パスワード更新");
    noSecrets(o.lines);
    // 追補後は fully applied として扱われる(冪等)
    const again = await runManagedBootstrap(applyOptions(UPG_DB, { migrate: vi.fn(async () => { throw new Error("呼ばれてはならない"); }) }));
    expect(again).toMatchObject({ exitCode: 0, state: "migrated" });
  }, 180000);

  it("追補: 未適用が2件以上(履歴は先頭一致)でも、未適用のmigrationが作る表の不在は許可され、適用で全件済みになる", async () => {
    const all = repoMigrations().map((m) => m.name);
    const rollbackOf = (name: string) => fs.readFileSync(path.join(process.cwd(), "prisma", "rollback", `${name}.down.sql`), "utf8");
    await q(`SELECT 1`); // 接続確認
    // 表を追加した端末保持までを新しい順に戻す。
    const nextMigrations = all.slice(all.indexOf("20261217001000_trusted_devices"));
    for (const name of [...nextMigrations].reverse()) {
      await q(rollbackOf(name));
      await q(`DELETE FROM _prisma_migrations WHERE migration_name = '${name}'`);
    }
    const o = options(UPG_DB);
    const plan = await runManagedBootstrap(o);
    expect(plan, o.lines.join("\n")).toMatchObject({ mode: "plan", exitCode: 0, state: "upgradeable", blockers: [] });
    expect(o.lines.join("\n")).toContain(`未適用のmigration(${nextMigrations.length}件)`);
    const applied = await runManagedBootstrap(applyOptions(UPG_DB));
    expect(applied.exitCode).toBe(0);
    expect((await history()).map((x) => x.migration_name)).toEqual(all);
    expect(await runManagedBootstrap(options(UPG_DB))).toMatchObject({ exitCode: 0, state: "migrated" });
  }, 180000);

  it("RELATIONS_ADDED_BY は、baseline以外のmigrationが CREATE TABLE する表と過不足なく一致する(表を足したのに追補の期待から外し忘れない)", () => {
    const dir = path.join(process.cwd(), "prisma", "migrations");
    const created: string[] = [];
    for (const m of repoMigrations().slice(1)) {
      const text = fs.readFileSync(path.join(dir, m.name, "migration.sql"), "utf8").split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
      for (const hit of text.matchAll(/CREATE TABLE\s+(?:IF NOT EXISTS\s+)?(?:(\w+)\.)?"?(\w+)"?/gi)) {
        if (hit[1] === "app_private" && hit[2] === "tenant_secret") continue; // 秘密値の表は期待の固定部分(expectedRelations)に含まれる(break_glass_approver は追補対象のため含める)
        created.push(`${hit[1] ?? "public"}.${hit[2]}`);
      }
    }
    expect(created.sort()).toEqual(Object.values(RELATIONS_ADDED_BY).flat().sort());
    for (const name of Object.keys(RELATIONS_ADDED_BY)) expect(repoMigrations().map((m) => m.name)).toContain(name);
  });

  const cases: Array<[string, () => string]> = [
    ["checksum不一致", () => `UPDATE _prisma_migrations SET checksum = repeat('0', 64) WHERE migration_name = '${first}'`],
    ["未完了", () => `UPDATE _prisma_migrations SET finished_at = NULL WHERE migration_name = '${first}'`],
    ["rolled_back", () => `UPDATE _prisma_migrations SET rolled_back_at = now() WHERE migration_name = '${first}'`],
    ["余分なmigration", () => `INSERT INTO _prisma_migrations (id, checksum, migration_name, started_at, finished_at, applied_steps_count) VALUES ('x-extra', repeat('1', 64), '99999999999999_extra', now(), now(), 1)`],
    ["途中欠落・順序違い(先頭一致でない)", () => `DELETE FROM _prisma_migrations WHERE migration_name = '${repoMigrations()[1].name}'`],
    ["既存テーブルの余分", () => `CREATE TABLE public.surprise_upgrade (id int)`],
    ["既存テーブルの不足", () => `ALTER TABLE legacy.audit_logs RENAME TO audit_logs_x`],
  ];
  it.each(cases)("拒否: %s は計画も適用も停止し、何も変更しない(自動修復しない)", async (label, tamper) => {
    await downgrade();
    const isDdl = /^(CREATE|ALTER)/.test(tamper());
    const restore = label === "既存テーブルの余分" ? `DROP TABLE public.surprise_upgrade` : label === "既存テーブルの不足" ? `ALTER TABLE legacy.audit_logs_x RENAME TO audit_logs` : null;
    const run = async () => {
      const beforeRoles = await verifiers();
      const beforeHist = await history();
      for (const apply of [false, true]) {
        const migrate = vi.fn(async () => "");
        const o = apply ? applyOptions(UPG_DB, { migrate }) : options(UPG_DB);
        const r = await runManagedBootstrap(o);
        expect(r.exitCode, label).toBe(2);
        expect(r.state, label).toBe("unexpected");
        expect(migrate, label).not.toHaveBeenCalled();
        noSecrets(o.lines);
      }
      expect(await verifiers()).toEqual(beforeRoles);
      expect(await history()).toEqual(beforeHist);
    };
    if (isDdl) {
      await q(tamper());
      try {
        await run();
      } finally {
        await q(restore!);
      }
    } else {
      await withTamper(tamper(), run);
    }
  });

  it("拒否: 既存ロールの属性逸脱(BYPASSRLS)があれば、先頭一致でも停止する", async () => {
    await downgrade();
    await su((c) => c.query(`ALTER ROLE talmo_batch BYPASSRLS`));
    try {
      const r = await runManagedBootstrap(applyOptions(UPG_DB));
      expect(r.exitCode).toBe(2);
      expect(r.blockers.join("\n")).toMatch(/talmo_batch.*rolbypassrls/);
    } finally {
      await su((c) => c.query(`ALTER ROLE talmo_batch NOBYPASSRLS`));
    }
  });

  it("全件適用済み(migrated)・空(pristine)は従来どおり: 追補の対象にならない", async () => {
    // 追補を適用して全件済みにした後は migrated(upgradeable ではない)
    await downgrade();
    expect((await runManagedBootstrap(applyOptions(UPG_DB))).exitCode).toBe(0);
    const full = await runManagedBootstrap(options(UPG_DB));
    expect(full).toMatchObject({ exitCode: 0, state: "migrated", blockers: [] });
    // 空のDBは pristine のまま(追補判定は履歴が1件以上ある場合だけ)
    expect(await relations(DIRTY_DB)).not.toContain("public._prisma_migrations");
  });
});

describe("補助関数", () => {
  it("normalizePgTextArray: pg が実際に返す表現(name[] は未パースの文字列)と JS配列の両方を同じ配列へ。解釈不能は例外", async () => {
    // 実際のpgの戻り値: name[] は文字列 "{...}"、text[] はJS配列
    const rows = await su(async (c) => (await c.query(`SELECT ARRAY(SELECT rolname FROM pg_roles WHERE rolname IN ('talmo_batch','talmo_app') ORDER BY rolname) AS as_name, ARRAY(SELECT rolname::text FROM pg_roles WHERE rolname IN ('talmo_batch','talmo_app') ORDER BY rolname) AS as_text, ARRAY(SELECT rolname::text FROM pg_roles WHERE false) AS empty`)).rows[0]);
    expect(typeof rows.as_name).toBe("string");
    expect(Array.isArray(rows.as_text)).toBe(true);
    expect(normalizePgTextArray(rows.as_name)).toEqual(["talmo_app", "talmo_batch"]);
    expect(normalizePgTextArray(rows.as_text)).toEqual(["talmo_app", "talmo_batch"]);
    expect(normalizePgTextArray(rows.empty)).toEqual([]);
    expect(normalizePgTextArray("{}")).toEqual([]);
    expect(normalizePgTextArray(["b", "a"])).toEqual(["a", "b"]);
    expect(normalizePgTextArray('{"a b","c\\"d",e}')).toEqual(['a b', 'c"d', "e"]);
    for (const bad of [null, undefined, 5, "talmo_app", "{a,,b}", "{a,b", '{"a}']) expect(() => normalizePgTextArray(bad), String(bad)).toThrow(/配列値/);
  });

  it("SCRAM-SHA-256 検証子の形式(平文を含まない)", () => {
    const v = scramVerifier("correct horse battery staple");
    expect(v).toMatch(/^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
    expect(v).not.toContain("horse");
    expect(scramVerifier("x")).not.toBe(scramVerifier("x")); // ソルトが毎回違う
  });
  it("redact は接続URLの資格情報と秘密値を伏せる", () => {
    const out = redact("failed postgresql://user:p%40ss@host/db using sekret-value-1234", ["sekret-value-1234"]);
    expect(out).toBe("failed postgresql://***@host/db using ***");
  });
});
