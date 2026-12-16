/**
 * 旧給与アプリ(SQLite)→ PostgreSQL legacy スキーマの一回限りの移行ツールと、移行後の検証コマンドの試験。
 * ローカル使い捨てPostgreSQLの試験DBだけを使う。移行先ロールは talmo_batch(NOBYPASSRLS)。架空データのみ。
 */
import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { rawClient, resetDb } from "../testDb";
import {
  compareSummaries, convertRow, formatSummary, LEGACY_ACK_ENV, legacyAck, openSqliteReadOnly, readSource, runLegacyMigration, toTimestamp, verifyLegacyData,
  type MigrationOptions,
} from "../../scripts/lib/legacy-migration";
import { LEGACY_TABLES, parseTarget } from "../../scripts/lib/managed-db";
import { BASE_MS, buildFixture, EXPECTED_COUNTS, EXPECTED_MONTHS, NEGATIVE_BIRTH_MS, openWritable, SENTINELS, sha256Of, type Fixture } from "./legacy-fixture";

const batchUrl = process.env.TALMO_TEST_BATCH_URL!;
const appUrl = process.env.TALMO_TEST_APP_URL!;
const adminUrl = process.env.TALMO_TEST_ADMIN_URL!;
const dest = new URL(batchUrl);
const expectHost = dest.hostname;
const expectDatabase = dest.pathname.slice(1);

let fx: Fixture;
const fixtures: Fixture[] = [];
const mk = (opts?: { orphan?: boolean }) => {
  const f = buildFixture(opts);
  fixtures.push(f);
  return f;
};

beforeEach(async () => {
  await resetDb();
  fx = mk();
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => {
  for (const f of fixtures) fs.rmSync(f.dir, { recursive: true, force: true });
});

function opts(over: Partial<MigrationOptions> = {}): MigrationOptions & { lines: string[] } {
  const lines: string[] = [];
  return {
    sourcePath: fx.file,
    expectSha256: fx.sha256,
    destUrl: batchUrl,
    expectHost,
    expectDatabase,
    apply: false,
    ack: undefined,
    log: (l) => lines.push(l),
    lines,
    ...over,
  };
}
const applyOpts = (over: Partial<MigrationOptions> = {}) => {
  const target = parseTarget(batchUrl, "x", { host: expectHost, database: expectDatabase });
  return opts({ apply: true, ack: legacyAck(target, fx.sha256), ...over });
};

async function admin<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  const c = await rawClient("admin");
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}
const legacyCounts = () =>
  admin(async (c) => {
    const out: Record<string, number> = {};
    for (const t of LEGACY_TABLES) out[t] = (await c.query(`SELECT count(*)::int AS n FROM legacy."${t}"`)).rows[0].n;
    return out;
  });
const ZERO = Object.fromEntries(LEGACY_TABLES.map((t) => [t, 0]));

/** Client.query に渡されたSQL文を記録する(実行はそのまま通す) */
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

describe("dry-run(既定)", () => {
  it("何も書かず、7表の件数と月別合計(受入基準)を出す。氏名・ハッシュ・銀行情報・生CSVはログに出ない", async () => {
    const seen = recordStatements();
    const o = opts();
    const r = await runLegacyMigration(o);
    expect(r).toMatchObject({ mode: "plan", exitCode: 0, committed: false });
    expect(r.summary?.counts).toEqual(EXPECTED_COUNTS);
    expect(r.summary?.months).toEqual(EXPECTED_MONTHS);
    expect(await legacyCounts()).toEqual(ZERO);
    expect(seen.filter((s) => /^\s*(INSERT|UPDATE|DELETE|TRUNCATE|DROP|CREATE|ALTER|GRANT|COMMIT)\b/i.test(s))).toEqual([]);
    expect(seen).toContain("BEGIN READ ONLY");
    const text = o.lines.join("\n");
    for (const s of SENTINELS) expect(text).not.toContain(s);
    expect(text).not.toMatch(/postgres(ql)?:\/\//);
    for (const t of LEGACY_TABLES) expect(text).toContain(t);
    expect(text).toContain("2026-10 2 14400 220000 28000 192000 1 130000");
    expect(text).toContain("2026-11 2 15000 235000 30000 205000 2 205000");
  });

  it("確認値を渡しても --apply が無ければ書かない", async () => {
    const target = parseTarget(batchUrl, "x", { host: expectHost, database: expectDatabase });
    const r = await runLegacyMigration(opts({ ack: legacyAck(target, fx.sha256) }));
    expect(r.exitCode).toBe(0);
    expect(r.committed).toBe(false);
    expect(await legacyCounts()).toEqual(ZERO);
  });
});

describe("安全装置(インターロック)", () => {
  it("--apply でも確認値が無い/違う/別の移行元用なら拒否し、何も書かない(接続もしない)", async () => {
    const wrong = [undefined, "yes", "MIGRATE-TALMO-LEGACY-SQLITE:other-host/otherdb:" + fx.sha256.slice(0, 12), `MIGRATE-TALMO-LEGACY-SQLITE:${expectHost}/${expectDatabase}:000000000000`];
    for (const ack of wrong) {
      const r = await runLegacyMigration(applyOpts({ ack }));
      expect(r.exitCode).toBe(3);
      expect(r.committed).toBe(false);
    }
    expect(await legacyCounts()).toEqual(ZERO);
  });

  it("確認値は移行先のホスト/DB名と移行元ハッシュに結び付く(ツールの案内する値でだけ適用できる)", () => {
    const t = parseTarget(batchUrl, "x", { host: expectHost, database: expectDatabase });
    expect(legacyAck(t, fx.sha256)).toBe(`MIGRATE-TALMO-LEGACY-SQLITE:${expectHost}/${expectDatabase}:${fx.sha256.slice(0, 12)}`);
    expect(LEGACY_ACK_ENV).toBe("TALMO_LEGACY_MIGRATION_ACK");
  });

  it("移行元のSHA-256が違う・未指定・ファイル無しなら停止し、書かない", async () => {
    for (const sha of ["0".repeat(64), "abc", undefined]) {
      const r = await runLegacyMigration(applyOpts({ expectSha256: sha, ack: legacyAck(parseTarget(batchUrl, "x", { host: expectHost, database: expectDatabase }), "0".repeat(64)) }));
      expect([2, 3]).toContain(r.exitCode);
      expect(r.committed).toBe(false);
    }
    const missing = await runLegacyMigration(applyOpts({ sourcePath: path.join(fx.dir, "nope.sqlite") }));
    expect(missing.exitCode).toBe(2);
    const none = await runLegacyMigration(applyOpts({ sourcePath: undefined }));
    expect(none.exitCode).toBe(2);
    expect(await legacyCounts()).toEqual(ZERO);
  });

  it("接続先のホスト/DB名を明示して照合する(取り違え防止)。ローカル以外は sslmode 必須", async () => {
    await expect(runLegacyMigration(opts({ expectHost: "example.invalid" }))).rejects.toThrow(/expect-host/);
    await expect(runLegacyMigration(opts({ expectDatabase: "other_db" }))).rejects.toThrow(/DB名/);
    await expect(runLegacyMigration(opts({ expectHost: undefined }))).rejects.toThrow(/expect-host/);
    expect(() => parseTarget("postgresql://u:p@db.example.com:5432/x", "u", { host: "db.example.com", database: "x" })).toThrow(/sslmode/);
    expect(() => parseTarget("postgresql://u:p@db.example.com:5432/x?sslmode=require", "u", { host: "db.example.com", database: "x" })).not.toThrow();
  });

  it("移行先の接続ロールが talmo_batch でなければ停止(管理ロール・アプリロールでは実行しない)", async () => {
    for (const url of [adminUrl, appUrl]) {
      const r = await runLegacyMigration(applyOpts({ destUrl: url }));
      expect(r.exitCode, "talmo_batch 以外は停止").toBe(2);
      expect(r.problems.join("\n")).toMatch(/talmo_batch/);
    }
    expect(await legacyCounts()).toEqual(ZERO);
  });

  it("移行先が空でなければ停止する(追記・上書きしない)", async () => {
    await admin((c) => c.query(`INSERT INTO legacy.users (id, "loginId", name, "passwordHash", "updatedAt") VALUES ('pre', 'pre', 'pre', 'pre', now())`));
    const r = await runLegacyMigration(applyOpts());
    expect(r.exitCode).toBe(2);
    expect(r.problems.join("\n")).toMatch(/空ではありません/);
    expect(await legacyCounts()).toEqual({ ...ZERO, users: 1 });
  });

  it("移行先の legacy 以外(TALMO表)には触れない: 前後でpublic表が不変、ツールのSQLに public への書込がない", async () => {
    await admin((c) => c.query(`INSERT INTO companies (id, name) VALUES ('co-1', 'Test Co')`));
    const snapshot = () =>
      admin(async (c) => {
        const t = await c.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations' ORDER BY 1`);
        const out: Record<string, string> = {};
        for (const r of t.rows) out[r.tablename] = (await c.query(`SELECT count(*)::int AS n, coalesce(md5(string_agg(t::text, '|' ORDER BY t::text)), '') AS h FROM public."${r.tablename}" t`)).rows.map((x) => `${x.n}:${x.h}`)[0];
        return out;
      });
    const before = await snapshot();
    const seen = recordStatements();
    const r = await runLegacyMigration(applyOpts());
    expect(r.committed).toBe(true);
    expect(await snapshot()).toEqual(before);
    const writes = seen.filter((s) => /^\s*(INSERT INTO|UPDATE|DELETE FROM|LOCK TABLE|TRUNCATE|DROP|ALTER|CREATE)/i.test(s));
    expect(writes.length).toBeGreaterThan(0);
    for (const s of writes) expect(s, "書込・ロックは legacy スキーマだけ").not.toMatch(/\bpublic\b|\bcompanies\b/i);
    expect(seen.filter((s) => /^\s*(DROP|TRUNCATE|DELETE)\b/i.test(s))).toEqual([]);
  });
});

describe("適用(1トランザクション)", () => {
  it("7表すべての件数、ID・時刻、月別合計(受入基準)が一致して COMMIT される", async () => {
    const o = applyOpts();
    const r = await runLegacyMigration(o);
    expect(r).toMatchObject({ mode: "apply", exitCode: 0, committed: true });
    expect(await legacyCounts()).toEqual(EXPECTED_COUNTS);

    await admin(async (c) => {
      // ID と 時刻(ミリ秒)がそのまま保存される。1970年より前の日付・文字列の日時も
      const e1 = (await c.query(`SELECT id, to_char("birthDate",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS b, to_char("createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ca, to_char("updatedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ua FROM legacy.employees WHERE id = 'e1'`)).rows[0];
      expect(e1).toEqual({ id: "e1", b: new Date(NEGATIVE_BIRTH_MS).toISOString(), ca: new Date(BASE_MS + 1).toISOString(), ua: new Date(BASE_MS + 2).toISOString() });
      const u2 = (await c.query(`SELECT to_char("createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ca, "isActive" FROM legacy.users WHERE id = 'u2'`)).rows[0];
      expect(u2).toEqual({ ca: "2026-01-02T03:04:05.000Z", isActive: false });
      const ids = (await c.query(`SELECT string_agg(id, ',' ORDER BY id) AS ids FROM legacy.payroll_records`)).rows[0].ids;
      expect(ids).toBe("r1,r2,r3,r4");

      // 月別合計(受入基準)をPostgreSQL側のSQLで独立に確認
      const months = (
        await c.query(
          `SELECT "targetMonth" AS month, count(*)::int AS records, sum("workMinutes")::text AS "workMinutes", sum("totalPayment")::text AS "totalPayment",
                  sum("totalDeduction")::text AS "totalDeduction", sum("netPayment")::text AS "netPayment", count(*) FILTER (WHERE "isConfirmed")::int AS confirmed,
                  sum("netPayment") FILTER (WHERE "isConfirmed")::text AS "transferTotal"
           FROM legacy.payroll_records GROUP BY 1 ORDER BY 1`,
        )
      ).rows;
      expect(months).toEqual(EXPECTED_MONTHS);
    });

    // 検証出力は件数と月別合計だけ
    const text = o.lines.join("\n");
    for (const s of SENTINELS) expect(text).not.toContain(s);
    expect(text).toContain("2026-10 2 14400 220000 28000 192000 1 130000");
    expect(text).not.toMatch(/postgres(ql)?:\/\//);
  });

  it("同じ移行を再実行しても追記しない(移行先が空でないので停止)", async () => {
    expect((await runLegacyMigration(applyOpts())).committed).toBe(true);
    const again = await runLegacyMigration(applyOpts());
    expect(again.exitCode).toBe(2);
    expect(await legacyCounts()).toEqual(EXPECTED_COUNTS);
  });

  it("移行先の内容が移行元とずれたら全体を ROLLBACK する(移行先は空のまま)", async () => {
    const o = applyOpts({
      afterInsert: async (table, c) => {
        if (table === "payroll_records") await c.query(`UPDATE legacy.payroll_records SET "netPayment" = "netPayment" + 1 WHERE id = 'r1'`);
      },
    });
    const r = await runLegacyMigration(o);
    expect(r.exitCode).toBe(5);
    expect(r.committed).toBe(false);
    expect(r.problems.join("\n")).toMatch(/2026-10: netPayment/);
    expect(await legacyCounts()).toEqual(ZERO);
    expect(o.lines.join("\n")).toMatch(/ROLLBACK/);
  });

  it("途中で失敗(例外)しても、それまでに入れた表も含めて全て ROLLBACK される", async () => {
    const r = await runLegacyMigration(
      applyOpts({
        afterInsert: (table) => {
          if (table === "payroll_snapshots") throw new Error("injected failure");
        },
      }),
    );
    expect(r.exitCode).toBe(6);
    expect(r.committed).toBe(false);
    expect(await legacyCounts()).toEqual(ZERO);
  });

  it("制約違反(移行先のユニーク制約)でも ROLLBACK され、部分的には残らない", async () => {
    // public.users に同じ loginId がある → legacy.users への投入をトリガーが拒否する
    await admin(async (c) => {
      await c.query(`INSERT INTO companies (id, name) VALUES ('co-1', 'c')`);
      await c.query(`INSERT INTO users (id, "companyId", "loginId", name, "passwordHash", role, "updatedAt") VALUES ('tu', 'co-1', 'sentinel-login-id', 'x', 'x', 'payroll', now())`);
    });
    const r = await runLegacyMigration(applyOpts());
    expect(r.exitCode).toBe(6);
    expect(await legacyCounts()).toEqual(ZERO);
  });
});

describe("移行元は読み取り専用", () => {
  const listing = () => fs.readdirSync(fx.dir).sort();

  it("dry-run・適用の前後でファイルのSHA-256・更新時刻・ディレクトリの内容が変わらない(-wal/-shm/-journal も作らない)", async () => {
    const st = fs.statSync(fx.file);
    const dirBefore = listing();
    await runLegacyMigration(opts());
    await runLegacyMigration(applyOpts());
    expect(sha256Of(fx.file)).toBe(fx.sha256);
    expect(fs.statSync(fx.file).mtimeMs).toBe(st.mtimeMs);
    expect(listing()).toEqual(dirBefore);
  });

  it("読み取り専用ハンドルでは書込が拒否される", () => {
    const db = openSqliteReadOnly(fx.file);
    try {
      expect(() => db.prepare("CREATE TABLE intruder (a)").all()).toThrow(/readonly/i);
      expect(() => db.prepare(`UPDATE users SET name = 'x'`).all()).toThrow(/readonly/i);
    } finally {
      db.close();
    }
    expect(sha256Of(fx.file)).toBe(fx.sha256);
  });

  it("書込禁止(chmod 444)のファイル・ディレクトリでも読める", async () => {
    fs.chmodSync(fx.file, 0o444);
    fs.chmodSync(fx.dir, 0o555);
    try {
      const r = await runLegacyMigration(opts());
      expect(r.exitCode).toBe(0);
    } finally {
      fs.chmodSync(fx.dir, 0o755);
    }
  });

  it("-wal / -journal の残骸、シンボリックリンク、外部キー違反、想定外の列・表は拒否する", () => {
    fs.writeFileSync(`${fx.file}-wal`, "x");
    expect(() => readSource(fx.file, fx.sha256)).toThrow(/-wal/);
    fs.rmSync(`${fx.file}-wal`);

    const link = path.join(fx.dir, "link.sqlite");
    fs.symlinkSync(fx.file, link);
    expect(() => readSource(link, fx.sha256)).toThrow(/シンボリックリンク/);

    const orphan = mk({ orphan: true });
    expect(() => readSource(orphan.file, orphan.sha256)).toThrow(/外部キー違反/);

    // 余分なテーブル
    const extra = mk();
    const w = openWritable(extra.file); // 試験の中でだけ書込可能に開く(フィクスチャ加工用)
    w.exec("CREATE TABLE secret_extra (a TEXT)");
    w.close();
    expect(() => readSource(extra.file, sha256Of(extra.file))).toThrow(/7表以外/);
  });
});

describe("値の変換", () => {
  it("日時: UNIXエポックms・ISO・'YYYY-MM-DD HH:MM:SS'(UTC扱い)・null・不正値", () => {
    expect(toTimestamp(BASE_MS, "x")).toBe(new Date(BASE_MS).toISOString().replace("T", " ").replace("Z", ""));
    expect(toTimestamp(NEGATIVE_BIRTH_MS, "x")).toBe("1955-01-01 00:00:00.000");
    expect(toTimestamp("2026-01-02 03:04:05", "x")).toBe("2026-01-02 03:04:05.000");
    expect(toTimestamp("2026-01-02T03:04:05.123Z", "x")).toBe("2026-01-02 03:04:05.123");
    expect(toTimestamp("2026-01-02T12:04:05+09:00", "x")).toBe("2026-01-02 03:04:05.000");
    expect(toTimestamp(null, "x")).toBeNull();
    expect(() => toTimestamp("last tuesday", "x")).toThrow();
  });
  it("真偽値・整数・文字列の型が合わない行は拒否する", () => {
    const base = Object.fromEntries(
      ["id", "loginId", "name", "passwordHash", "role"].map((k) => [k, "a"]),
    ) as Record<string, unknown>;
    const ok = { ...base, isActive: 1, createdAt: BASE_MS, updatedAt: BASE_MS };
    expect(convertRow("users", ok)[5]).toBe(true);
    expect(() => convertRow("users", { ...ok, isActive: 7 })).toThrow(/真偽値/);
    expect(() => convertRow("users", { ...ok, name: 5 })).toThrow(/文字列/);
    expect(() => convertRow("employees", { id: "e", name: "n", nameNormalized: "n", dependentCount: 1.5 })).toThrow();
  });
});

describe("移行後の検証(読み取り専用・不一致で失敗)", () => {
  it("移行直後は一致(ok)。件数・行内容・月別合計を比較する", async () => {
    await runLegacyMigration(applyOpts());
    const v = await verifyLegacyData({ sourcePath: fx.file, expectSha256: fx.sha256, destUrl: batchUrl, expectHost, expectDatabase });
    expect(v).toMatchObject({ ok: true, diffs: [] });
    expect(v.summary?.months).toEqual(EXPECTED_MONTHS);
    expect(formatSummary(v.summary!).join("\n")).toContain("総合ダイジェスト");
  });

  it("書込をしない(読み取り専用トランザクションで SELECT のみ)", async () => {
    await runLegacyMigration(applyOpts());
    const seen = recordStatements();
    await verifyLegacyData({ sourcePath: fx.file, expectSha256: fx.sha256, destUrl: batchUrl, expectHost, expectDatabase });
    expect(seen).toContain("BEGIN READ ONLY");
    expect(seen.filter((s) => /^\s*(INSERT|UPDATE|DELETE|TRUNCATE|DROP|CREATE|ALTER|GRANT|COMMIT|LOCK)\b/i.test(s))).toEqual([]);
  });

  it("金額が1円でも違う・行が欠けている・値が書き換わっている・空の移行先は不一致になる", async () => {
    await runLegacyMigration(applyOpts());
    const check = () => verifyLegacyData({ sourcePath: fx.file, expectSha256: fx.sha256, destUrl: batchUrl, expectHost, expectDatabase });

    await admin((c) => c.query(`UPDATE legacy.payroll_records SET "totalPayment" = "totalPayment" + 1 WHERE id = 'r2'`));
    let v = await check();
    expect(v.ok).toBe(false);
    expect(v.diffs.join("\n")).toMatch(/2026-10: totalPayment/);
    await admin((c) => c.query(`UPDATE legacy.payroll_records SET "totalPayment" = "totalPayment" - 1 WHERE id = 'r2'`));
    expect((await check()).ok).toBe(true);

    await admin((c) => c.query(`UPDATE legacy.employees SET "updatedAt" = "updatedAt" + interval '1 millisecond' WHERE id = 'e3'`));
    v = await check();
    expect(v.ok).toBe(false);
    expect(v.diffs.join("\n")).toMatch(/employees: 行内容/);
    await admin((c) => c.query(`UPDATE legacy.employees SET "updatedAt" = "updatedAt" - interval '1 millisecond' WHERE id = 'e3'`));

    await admin((c) => c.query(`DELETE FROM legacy.audit_logs WHERE id = 'a1'`));
    v = await check();
    expect(v.ok).toBe(false);
    expect(v.diffs.join("\n")).toMatch(/audit_logs: 件数/);

    await resetDb();
    v = await check();
    expect(v.ok).toBe(false);
    expect(v.diffs.join("\n")).toMatch(/空/);
  });

  it("移行元のハッシュが違えば検証は失敗する", async () => {
    await runLegacyMigration(applyOpts());
    const v = await verifyLegacyData({ sourcePath: fx.file, expectSha256: "1".repeat(64), destUrl: batchUrl, expectHost, expectDatabase });
    expect(v.ok).toBe(false);
    expect(v.error).toMatch(/SHA-256/);
  });

  it("コマンド(scripts/talmo-verify-migration.ts)は一致で終了コード0、不一致で非0。出力に秘密値・URLが出ない", async () => {
    await runLegacyMigration(applyOpts());
    const run = () =>
      spawnSync(path.join(process.cwd(), "node_modules", ".bin", "tsx"), ["scripts/talmo-verify-migration.ts", "--source", fx.file, "--expect-sha256", fx.sha256, "--url-env", "TALMO_TEST_VERIFY_URL", "--expect-host", expectHost, "--expect-database", expectDatabase], {
        cwd: process.cwd(),
        env: { ...process.env, TALMO_TEST_VERIFY_URL: batchUrl },
        encoding: "utf8",
        timeout: 60000,
      });
    const good = run();
    expect(good.status, good.stdout + good.stderr).toBe(0);
    expect(good.stdout).toContain("結果: 合格");
    await admin((c) => c.query(`UPDATE legacy.payroll_records SET "netPayment" = 0 WHERE id = 'r4'`));
    const bad = run();
    expect(bad.status).not.toBe(0);
    expect(bad.stdout).toContain("結果: 不合格");
    for (const out of [good.stdout + good.stderr, bad.stdout + bad.stderr]) {
      for (const s of SENTINELS) expect(out).not.toContain(s);
      expect(out).not.toContain(new URL(batchUrl).password);
      expect(out).not.toMatch(/postgres(ql)?:\/\/[^*\s]/);
    }
  }, 120000);
});

describe("集計の比較", () => {
  it("件数・行ダイジェスト・月別の1項目でも違えば差分として返す", () => {
    const s = readSource(fx.file, fx.sha256).summary;
    expect(compareSummaries(s, s)).toEqual([]);
    const t = structuredClone(s);
    t.months[0].transferTotal = "1";
    t.counts.users = 9;
    t.digests.employees = "x";
    expect(compareSummaries(s, t).length).toBe(3);
  });
});

describe("依存と実装の静的確認", () => {
  const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), "utf8");
  it("SQLiteの実行時アダプタ(npmパッケージ)を導入していない。移行ツールは node:sqlite を読み取り専用で使う", () => {
    const pkg = JSON.parse(read("package.json")) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
    const all = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    expect(all.filter((n) => /sqlite/i.test(n))).toEqual([]);
    const src = read("scripts/lib/legacy-migration.ts");
    expect(src).toContain("node:sqlite");
    expect(src).toMatch(/readOnly:\s*true/);
    // アプリのコード(src/)は SQLite を読み込まない
    const tracked = execFileSync("git", ["ls-files", "src"], { encoding: "utf8" }).split("\n").filter((f) => /\.(ts|tsx)$/.test(f));
    for (const f of tracked) expect(read(f), f).not.toMatch(/(from|require\()\s*["'][^"']*sqlite/i);
  });
  it("ツールのSQLは legacy スキーマだけを対象にし、DROP / TRUNCATE / DELETE を持たない", () => {
    const code = read("scripts/lib/legacy-migration.ts").split("\n").filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*")).join("\n");
    expect(code).not.toMatch(/\b(DROP|TRUNCATE|DELETE)\b\s+(TABLE|FROM|SCHEMA|DATABASE|ROLE|POLICY)?/i);
    expect(code).not.toMatch(/(INSERT INTO|LOCK TABLE|UPDATE)\s+(public\.|")?(?!legacy)[a-z_]+\./i);
  });
});
