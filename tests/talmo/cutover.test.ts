/**
 * 本番の起動ラッパー(scripts/lib/cutover.ts)と render.yaml の試験。ローカル使い捨てPostgreSQLの試験DBだけを使う。
 * Next は起動しない(startNext を差し替えて呼出しだけを確認する)。架空データのみ。
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "pg";
import { rawClient, resetDb } from "../testDb";
import { legacyAck, verifyLegacyData, runLegacyMigration } from "../../scripts/lib/legacy-migration";
import { LEGACY_TABLES, parseTarget, repoMigrations } from "../../scripts/lib/managed-db";
import { childEnv, readMarker, REQUIRED_ENV, runCutover, verifyRestartReadiness, writeMarkerAtomic, type CutoverDeps, type Marker } from "../../scripts/lib/cutover";
import { buildFixture, sha256Of, type Fixture } from "./legacy-fixture";

const batchUrl = process.env.TALMO_TEST_BATCH_URL!;
const appUrl = process.env.TALMO_TEST_APP_URL!;
const host = new URL(batchUrl).hostname;
const database = new URL(batchUrl).pathname.slice(1);
const NOW = new Date("2026-12-16T12:00:00.000Z");

let fx: Fixture;
let markerDir: string;
let marker: string;
const dirs: string[] = [];

beforeEach(async () => {
  await resetDb();
  fx = buildFixture();
  markerDir = fs.mkdtempSync(path.join(os.tmpdir(), "talmo-marker-"));
  dirs.push(fx.dir, markerDir);
  marker = path.join(markerDir, "talmo-cutover-complete.json");
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const ackFor = (sha: string) => legacyAck(parseTarget(batchUrl, "x", { host, database }), sha);
const mkEnv = (over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
  APP_DATABASE_URL: appUrl,
  TALMO_BATCH_DATABASE_URL: batchUrl,
  TALMO_SOURCE_SQLITE_PATH: fx.file,
  TALMO_SOURCE_SHA256: fx.sha256,
  TALMO_EXPECT_DB_HOST: host,
  TALMO_EXPECT_DB_NAME: database,
  TALMO_CUTOVER_MARKER_PATH: marker,
  TALMO_LEGACY_MIGRATION_ACK: ackFor(fx.sha256),
  SESSION_SECRET: "s".repeat(40),
  ...over,
});

function spies() {
  return {
    migrate: vi.fn(runLegacyMigration),
    verify: vi.fn(verifyLegacyData),
    verifyRestart: vi.fn(verifyRestartReadiness),
    startNext: vi.fn<CutoverDeps["startNext"]>(async () => 0),
    now: () => NOW,
  } satisfies CutoverDeps;
}
async function run(env: NodeJS.ProcessEnv, deps: Partial<CutoverDeps> = {}, checkOnly = true) {
  const lines: string[] = [];
  const r = await runCutover({ env, checkOnly, log: (l) => lines.push(l), deps });
  return { r, lines };
}
async function legacyCounts() {
  const c = await rawClient("admin");
  try {
    let n = 0;
    for (const t of LEGACY_TABLES) n += (await c.query(`SELECT count(*)::int AS n FROM legacy."${t}"`)).rows[0].n;
    return n;
  } finally {
    await c.end();
  }
}
const admin = async (sql: string) => {
  const c: Client = await rawClient("admin");
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
};

describe("初回起動", () => {
  it("移行 → 読み取り専用検証 → 原子的なマーカー作成。--check-only では Next を起動しない", async () => {
    const d = spies();
    const before = { sha: sha256Of(fx.file), listing: fs.readdirSync(fx.dir) };
    const { r, lines } = await run(mkEnv(), d);
    expect(r).toMatchObject({ exitCode: 0, migrated: true, verified: true, markerWritten: true, started: false });
    expect(d.migrate).toHaveBeenCalledTimes(1);
    expect(d.verify).toHaveBeenCalledTimes(1);
    expect(d.startNext).not.toHaveBeenCalled();
    expect(await legacyCounts()).toBe(2 + 3 + 3 + 2 + 4 + 3 + 5);

    const m = readMarker(marker) as Marker;
    expect(m).toMatchObject({ version: 1, sourceSha256: fx.sha256, destHost: host, destDatabase: database, completedAt: NOW.toISOString() });
    expect(m.schemaMigrations).toEqual(repoMigrations().map((x) => x.name));
    expect(m.evidenceDigest).toMatch(/^[0-9a-f]{64}$/);
    // 非秘密: キーは固定、パスワード・URL・確認値・SESSION_SECRETを含まない
    const text = fs.readFileSync(marker, "utf8");
    expect(Object.keys(JSON.parse(text)).sort()).toEqual(["completedAt", "destDatabase", "destHost", "evidenceDigest", "schemaMigrations", "sourceSha256", "version"]);
    for (const secret of [new URL(batchUrl).password, new URL(appUrl).password, "s".repeat(40), "MIGRATE-TALMO", "postgres://"]) expect(text).not.toContain(secret);
    expect(fs.readdirSync(markerDir)).toEqual(["talmo-cutover-complete.json"]);

    // SQLiteは変更されない
    expect(sha256Of(fx.file)).toBe(before.sha);
    expect(fs.readdirSync(fx.dir)).toEqual(before.listing);
    expect(lines.join("\n")).not.toContain(new URL(batchUrl).password);
  });

  it("通常起動では検証合格後にだけ Next を起動し、子プロセスへ移行用の資格情報・管理URLを渡さない", async () => {
    const d = spies();
    const { r } = await run(mkEnv({ UNRELATED: "keep" }), d, false);
    expect(r).toMatchObject({ exitCode: 0, started: true });
    expect(d.startNext).toHaveBeenCalledTimes(1);
    const env = d.startNext.mock.calls[0][0];
    expect(env.APP_DATABASE_URL).toBe(appUrl);
    expect(env.SESSION_SECRET).toBeDefined();
    expect(env.UNRELATED).toBe("keep");
    for (const k of ["TALMO_BATCH_DATABASE_URL", "TALMO_LEGACY_MIGRATION_ACK", "TALMO_SOURCE_SQLITE_PATH", "TALMO_SOURCE_SHA256", "DATABASE_URL"]) expect(env[k], k).toBeUndefined();
    expect(childEnv({ DATABASE_URL: "x", A: "1" })).toEqual({ A: "1" });
  });
});

describe("失敗時はマーカーを作らず、Nextも起動しない", () => {
  const expectNothing = async (d: ReturnType<typeof spies>) => {
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readdirSync(markerDir)).toEqual([]);
    expect(d.startNext).not.toHaveBeenCalled();
  };

  it("移行の失敗(SHA不一致・確認値不一致・外部キー違反のあるバックアップ)", async () => {
    const wrongSha = "0".repeat(64);
    const orphan = buildFixture({ orphan: true });
    dirs.push(orphan.dir);
    const cases: Array<NodeJS.ProcessEnv> = [
      mkEnv({ TALMO_SOURCE_SHA256: wrongSha, TALMO_LEGACY_MIGRATION_ACK: ackFor(wrongSha) }),
      mkEnv({ TALMO_LEGACY_MIGRATION_ACK: "yes" }),
      mkEnv({ TALMO_SOURCE_SQLITE_PATH: orphan.file, TALMO_SOURCE_SHA256: orphan.sha256, TALMO_LEGACY_MIGRATION_ACK: ackFor(orphan.sha256) }),
    ];
    for (const env of cases) {
      const d = spies();
      const { r } = await run(env, d, false);
      expect(r.exitCode).toBe(4);
      expect(r.markerWritten).toBe(false);
      expect(d.verify).not.toHaveBeenCalled();
      await expectNothing(d);
    }
    expect(await legacyCounts()).toBe(0);
  });

  it("検証の失敗・例外ではマーカーを作らない", async () => {
    for (const verify of [vi.fn(async () => ({ ok: false, diffs: ["x: 件数"] })), vi.fn(async () => { throw new Error("boom"); })]) {
      await resetDb();
      const d = { ...spies(), verify: verify as unknown as CutoverDeps["verify"] };
      const { r } = await run(mkEnv(), d, false);
      expect(r.exitCode).toBe(5);
      expect(r.markerWritten).toBe(false);
      await expectNothing(d);
    }
  });

  it("マーカー作成の失敗(既存マーカーを上書きしない・一時ファイルを残さない)", async () => {
    const d = spies();
    vi.spyOn(fs, "linkSync").mockImplementation(() => {
      throw new Error("disk full");
    });
    const { r } = await run(mkEnv(), d, false);
    expect(r.exitCode).toBe(6);
    await expectNothing(d);
  });
});

describe("マーカーの原子性", () => {
  const sample: Marker = { version: 1, sourceSha256: "a".repeat(64), destHost: "h", destDatabase: "d", schemaMigrations: ["m"], evidenceDigest: "b".repeat(64), completedAt: NOW.toISOString() };

  it("完全な内容で現れ、一時ファイルは残らず、既存マーカーは上書きされない", () => {
    writeMarkerAtomic(marker, sample);
    expect(fs.readdirSync(markerDir)).toEqual(["talmo-cutover-complete.json"]);
    expect(readMarker(marker)).toEqual(sample);
    const before = fs.readFileSync(marker, "utf8");
    expect(() => writeMarkerAtomic(marker, { ...sample, destHost: "other" })).toThrow(/EEXIST/);
    expect(fs.readFileSync(marker, "utf8")).toBe(before);
    expect(fs.readdirSync(markerDir)).toEqual(["talmo-cutover-complete.json"]);
  });

  it("置き場所が無ければ失敗し、何も残らない。公開は rename/link 方式(途中状態のマーカーが見えない)", () => {
    expect(() => writeMarkerAtomic(path.join(markerDir, "missing", "m.json"), sample)).toThrow();
    expect(fs.readdirSync(markerDir)).toEqual([]);
    const src = fs.readFileSync(path.join(process.cwd(), "scripts/lib/cutover.ts"), "utf8");
    expect(src).toMatch(/linkSync\(tmp, markerPath\)/);
    expect(src).toMatch(/fsyncSync/);
  });
});

describe("2回目以降の起動", () => {
  const first = async () => {
    const { r } = await run(mkEnv(), spies());
    expect(r.markerWritten).toBe(true);
  };

  it("マーカーがあれば移行せず、データの完全照合もせず、読み取り専用の起動前確認だけで起動する", async () => {
    await first();
    const d = spies();
    const { r } = await run(mkEnv(), d, false);
    expect(r).toMatchObject({ exitCode: 0, migrated: false, verified: true, markerWritten: false, started: true });
    expect(d.migrate).not.toHaveBeenCalled();
    expect(d.verify).not.toHaveBeenCalled();
    expect(d.verifyRestart).toHaveBeenCalledTimes(1);
    expect(d.startNext.mock.calls[0][0].TALMO_BATCH_DATABASE_URL).toBeUndefined();
  });

  it("切替後にlegacyデータが正当に更新されていても起動できる。マーカー(初回の証跡ダイジェスト)は変わらない。起動前確認は書込をしない", async () => {
    await first();
    const before = fs.readFileSync(marker, "utf8");
    await admin(`UPDATE legacy.payroll_records SET "netPayment" = "netPayment" + 1, "updatedAt" = now() WHERE id = 'r1'`);
    await admin(`INSERT INTO legacy.audit_logs (id, action) VALUES ('post-cutover', 'confirm')`);
    await admin(`DELETE FROM legacy.audit_logs WHERE id = 'a1'`);
    const seen: string[] = [];
    const orig = Client.prototype.query as unknown as (...a: unknown[]) => unknown;
    vi.spyOn(Client.prototype, "query").mockImplementation(function (this: Client, ...args: unknown[]) {
      seen.push(typeof args[0] === "string" ? args[0] : String((args[0] as { text?: string })?.text ?? ""));
      return orig.apply(this, args);
    } as never);
    const d = spies();
    const { r } = await run(mkEnv(), d, false);
    vi.restoreAllMocks();
    expect(r).toMatchObject({ exitCode: 0, started: true });
    expect(fs.readFileSync(marker, "utf8")).toBe(before);
    expect(seen).toContain("BEGIN READ ONLY");
    expect(seen.filter((s) => /^\s*(INSERT|UPDATE|DELETE|TRUNCATE|DROP|CREATE|ALTER|GRANT|COMMIT|LOCK)\b/i.test(s))).toEqual([]);
    // 完全照合(verify)はもう通らないが、それは要件(起動の条件ではない)
    expect((await verifyLegacyData({ sourcePath: fx.file, expectSha256: fx.sha256, destUrl: batchUrl, expectHost: host, expectDatabase: database })).ok).toBe(false);
  });

  const refused = async (label: string) => {
    const d = spies();
    const { r } = await run(mkEnv(), d, false);
    expect(r.exitCode, label).toBe(5);
    expect(d.verifyRestart, label).toHaveBeenCalledTimes(1);
    expect(d.startNext, label).not.toHaveBeenCalled();
    return r;
  };

  it("移行元SQLiteが変更・欠落・-wal/-journal付きなら起動拒否(SQLiteの内容は変更しない)", async () => {
    await first();
    const original = fs.readFileSync(fx.file);
    fs.appendFileSync(fx.file, "x");
    await refused("内容変更");
    fs.writeFileSync(fx.file, original);
    expect(sha256Of(fx.file)).toBe(fx.sha256);
    fs.writeFileSync(`${fx.file}-wal`, "x");
    await refused("wal");
    fs.rmSync(`${fx.file}-wal`);
    fs.writeFileSync(`${fx.file}-journal`, "x");
    await refused("journal");
    fs.rmSync(`${fx.file}-journal`);
    const moved = `${fx.file}.moved`;
    fs.renameSync(fx.file, moved);
    await refused("欠落");
    fs.renameSync(moved, fx.file);
    const d = spies();
    expect((await run(mkEnv(), d, false)).r.exitCode).toBe(0);
  });

  it("接続できない・ロールがtalmo_batchでない場合は起動拒否", async () => {
    await first();
    const bad = new URL(batchUrl);
    bad.password = "wrong-password-value";
    const d1 = spies();
    expect((await run(mkEnv({ TALMO_BATCH_DATABASE_URL: bad.toString() }), d1, false)).r.exitCode).toBe(5);
    expect(d1.startNext).not.toHaveBeenCalled();
    // 実体のロールが違う接続(URLのユーザー名はtalmo_batchだが、restart検証はcurrent_userを確認する)は、直接関数で確認
    const asApp = await verifyRestartReadiness({ sourcePath: fx.file, expectSha256: fx.sha256, markerSha256: fx.sha256, destUrl: appUrl, expectHost: host, expectDatabase: database });
    expect(asApp.ok).toBe(false);
    expect(asApp.problems.join("\n")).toMatch(/talmo_batch/);
  });

  it("migration履歴が不一致(checksum・失敗・余分・欠落)なら起動拒否。履歴は復元する", async () => {
    await first();
    const c = async (sql: string) => admin(sql);
    const name = repoMigrations()[0].name;
    for (const [label, tamper, restore] of [
      ["checksum", `UPDATE _prisma_migrations SET checksum = repeat('0', 64) WHERE migration_name = '${name}'`, null],
      ["未完了", `UPDATE _prisma_migrations SET finished_at = NULL WHERE migration_name = '${name}'`, null],
      ["ロールバック済み", `UPDATE _prisma_migrations SET rolled_back_at = now() WHERE migration_name = '${name}'`, null],
      ["余分", `INSERT INTO _prisma_migrations (id, checksum, migration_name, started_at, applied_steps_count) VALUES ('x-extra', repeat('1', 64), '99999999999999_extra', now(), 1)`, `DELETE FROM _prisma_migrations WHERE id = 'x-extra'`],
    ] as const) {
      const snapshot = await (async () => {
        const cl = await rawClient("admin");
        try {
          return (await cl.query(`SELECT checksum, finished_at, rolled_back_at FROM _prisma_migrations WHERE migration_name = '${name}'`)).rows[0];
        } finally {
          await cl.end();
        }
      })();
      await c(tamper);
      try {
        await refused(label);
      } finally {
        if (restore) await c(restore);
        else {
          const cl = await rawClient("admin");
          try {
            await cl.query(`UPDATE _prisma_migrations SET checksum = $1, finished_at = $2, rolled_back_at = $3 WHERE migration_name = '${name}'`, [snapshot.checksum, snapshot.finished_at, snapshot.rolled_back_at]);
          } finally {
            await cl.end();
          }
        }
      }
    }
    // 欠落(履歴の行が無い)
    const cl = await rawClient("admin");
    try {
      const row = (await cl.query(`SELECT * FROM _prisma_migrations WHERE migration_name = '${name}'`)).rows[0];
      await cl.query(`DELETE FROM _prisma_migrations WHERE migration_name = '${name}'`);
      try {
        await refused("欠落");
      } finally {
        await cl.query(`INSERT INTO _prisma_migrations (id, checksum, migration_name, finished_at, logs, rolled_back_at, started_at, applied_steps_count) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [row.id, row.checksum, row.migration_name, row.finished_at, row.logs, row.rolled_back_at, row.started_at, row.applied_steps_count]);
      }
    } finally {
      await cl.end();
    }
    expect((await run(mkEnv(), spies(), false)).r.exitCode).toBe(0);
  });

  it("legacy表の定義が違う(列の追加・欠落・型違い・表の欠落)なら起動拒否。定義は復元する", async () => {
    await first();
    for (const [label, tamper, restore] of [
      ["列追加", `ALTER TABLE legacy.users ADD COLUMN extra_col text`, `ALTER TABLE legacy.users DROP COLUMN extra_col`],
      ["型違い", `ALTER TABLE legacy.payroll_records ALTER COLUMN "workMinutes" TYPE bigint`, `ALTER TABLE legacy.payroll_records ALTER COLUMN "workMinutes" TYPE integer`],
      ["列欠落", `ALTER TABLE legacy.audit_logs RENAME COLUMN detail TO detail_x`, `ALTER TABLE legacy.audit_logs RENAME COLUMN detail_x TO detail`],
      ["表欠落", `ALTER TABLE legacy.payroll_snapshots RENAME TO payroll_snapshots_x`, `ALTER TABLE legacy.payroll_snapshots_x RENAME TO payroll_snapshots`],
    ] as const) {
      await admin(tamper);
      try {
        await refused(label);
      } finally {
        await admin(restore);
      }
    }
    expect((await run(mkEnv(), spies(), false)).r.exitCode).toBe(0);
  });

  it("マーカーが現在の設定と違えば、検証にも進まず拒否する(SHA・移行先・スキーマ版・壊れた内容)", async () => {
    await first();
    const base = JSON.parse(fs.readFileSync(marker, "utf8")) as Marker;
    const variants: Array<[string, Partial<Marker>]> = [
      ["sha", { sourceSha256: "1".repeat(64) }],
      ["host", { destHost: "other-host" }],
      ["db", { destDatabase: "other_db" }],
      ["version", { schemaMigrations: ["99999999999999_unknown"] }],
      ["version-subset", { schemaMigrations: base.schemaMigrations.slice(0, -1) }],
      ["version-extra", { schemaMigrations: [...base.schemaMigrations, "99999999999999_extra"] }],
      ["version-order", { schemaMigrations: [...base.schemaMigrations].reverse() }],
      ["digest", { evidenceDigest: "short" }],
    ];
    for (const [label, patch] of variants) {
      fs.writeFileSync(marker, JSON.stringify({ ...base, ...patch }));
      const d = spies();
      const { r } = await run(mkEnv(), d, false);
      expect(r.exitCode, label).toBe(3);
      expect(d.verify, label).not.toHaveBeenCalled();
      expect(d.verifyRestart, label).not.toHaveBeenCalled();
      expect(d.migrate, label).not.toHaveBeenCalled();
      expect(d.startNext, label).not.toHaveBeenCalled();
    }
    // 現在のenvの期待SHAが変わった場合も拒否
    fs.writeFileSync(marker, JSON.stringify(base));
    const other = "2".repeat(64);
    const d = spies();
    const { r } = await run(mkEnv({ TALMO_SOURCE_SHA256: other, TALMO_LEGACY_MIGRATION_ACK: ackFor(other) }), d, false);
    expect(r.exitCode).toBe(3);
    expect(d.startNext).not.toHaveBeenCalled();
    // 壊れたマーカー
    fs.writeFileSync(marker, "{not json");
    const bad = await run(mkEnv(), spies(), false);
    expect(bad.r.exitCode).toBe(2);
  });
});

describe("必須envが欠けたら何もしない(fail-closed)", () => {
  it.each([...REQUIRED_ENV])("%s が無い", async (name) => {
    const d = spies();
    const { r, lines } = await run(mkEnv({ [name]: undefined }), d, false);
    expect(r.exitCode).toBe(2);
    expect(lines.join("\n")).toContain(name);
    expect(d.migrate).not.toHaveBeenCalled();
    expect(d.verify).not.toHaveBeenCalled();
    expect(d.startNext).not.toHaveBeenCalled();
    expect(fs.existsSync(marker)).toBe(false);
    expect(await legacyCounts()).toBe(0);
  });

  it("管理ロールの DATABASE_URL がある・URLのロールが違う・ホスト/DB名が違う・相対パスは拒否", async () => {
    const bad: Array<NodeJS.ProcessEnv> = [
      mkEnv({ DATABASE_URL: "postgresql://admin:pw@127.0.0.1/x" }),
      mkEnv({ APP_DATABASE_URL: batchUrl }),
      mkEnv({ TALMO_BATCH_DATABASE_URL: appUrl }),
      mkEnv({ TALMO_EXPECT_DB_HOST: "other.example.com" }),
      mkEnv({ TALMO_EXPECT_DB_NAME: "other_db" }),
      mkEnv({ TALMO_SOURCE_SQLITE_PATH: "relative/source.sqlite" }),
      mkEnv({ TALMO_SOURCE_SHA256: "xyz" }),
      mkEnv({ TALMO_CUTOVER_MARKER_PATH: fx.file }),
      mkEnv({ TALMO_CUTOVER_MARKER_PATH: path.join(markerDir, "no-such-dir", "m.json") }),
    ];
    for (const env of bad) {
      const d = spies();
      const { r } = await run(env, d, false);
      expect(r.exitCode).toBe(2);
      expect(d.migrate).not.toHaveBeenCalled();
      expect(d.startNext).not.toHaveBeenCalled();
    }
    expect(await legacyCounts()).toBe(0);
    expect(sha256Of(fx.file)).toBe(fx.sha256);
  });
});

describe("render.yaml の静的安全性", () => {
  const yaml = fs.readFileSync(path.join(process.cwd(), "render.yaml"), "utf8");
  const code = yaml.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  const envKeys = [...code.matchAll(/- key: (\w+)\n\s+(value|sync|generateValue): ([^\n]+)/g)].map((m) => ({ key: m[1], kind: m[2], v: m[3].trim() }));

  it("既存サービスの名前・プラン・リージョン・ディスクを保つ(ディスクを消さない)", () => {
    expect(code).toMatch(/type: web/);
    expect(code).toMatch(/\n\s+name: the-mor-payroll\n/);
    expect(code).toMatch(/plan: starter/);
    expect(code).toMatch(/region: singapore/);
    expect(code).toMatch(/disk:\s*\n\s+name: the-mor-payroll-data\n\s+mountPath: \/data\n\s+sizeGB: 1\b/);
    expect(code.match(/\bdisk:/g)).toHaveLength(1);
    expect(code).toMatch(/NODE_VERSION\n\s+value: 22/);
  });

  it("起動は切替ラッパー。db push・seed・SQLiteのDATABASE_URLを持たず、ビルドはlockfile準拠", () => {
    expect(code).toMatch(/startCommand: npx tsx scripts\/talmo-start\.ts\n/);
    expect(code).not.toMatch(/db push|db:seed|prisma db|accept-data-loss|next start|preDeployCommand/);
    expect(code).not.toMatch(/file:|\.db\b/);
    expect(code).toMatch(/buildCommand: npm ci && npx prisma generate && npm run build\n/);
    expect(code).not.toMatch(/--ignore-scripts|npm install/);
  });

  it("管理用 DATABASE_URL・認証情報を置かない。秘密はすべて sync:false(SESSION_SECRETだけ generateValue)", () => {
    expect(envKeys.map((e) => e.key)).not.toContain("DATABASE_URL");
    expect(code).not.toMatch(/key: DATABASE_URL\b/);
    expect(code).not.toMatch(/postgres(ql)?:\/\//);
    const secretish = ["APP_DATABASE_URL", "TALMO_BATCH_DATABASE_URL", "TALMO_LEGACY_MIGRATION_ACK", "TALMO_SOURCE_SHA256", "TALMO_SOURCE_SQLITE_PATH", "TALMO_EXPECT_DB_HOST", "TALMO_EXPECT_DB_NAME", "TALMO_CUTOVER_MARKER_PATH"];
    for (const k of secretish) expect(envKeys.find((e) => e.key === k), k).toMatchObject({ kind: "sync", v: "false" });
    expect(envKeys.find((e) => e.key === "SESSION_SECRET")).toMatchObject({ kind: "generateValue", v: "true" });
    // ラッパーが要求する必須envは、SESSION_SECRETを含めすべてBlueprintで宣言されている
    for (const k of REQUIRED_ENV) expect(envKeys.map((e) => e.key), k).toContain(k);
    // 宣言するのは必要なものだけ
    // Stripe・公開基盤の環境変数(値は書かない)も宣言する。詳細は tests/billing/billing-static.test.ts
    const BILLING_ENV = ["STRIPE_RESTRICTED_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_STANDARD_PRICE_ID", "STRIPE_PRO_PRICE_ID", "TALMO_PUBLIC_BASE_URL", "TALMO_LEGAL_APPROVED", "TALMO_ENFORCE_SUBSCRIPTION"];
    // 2段階認証の暗号鍵・定時実行の署名・PII鍵(値は書かない。本番の起動時検査が必須とする)
    const SECURITY_ENV = ["TALMO_PII_ENCRYPTION_KEY_V1", "TALMO_TOTP_ENCRYPTION_KEY_V1", "TALMO_SCHEDULER_SECRET", "TALMO_PUNCH_QR_SECRET"];
    expect(envKeys.map((e) => e.key).sort()).toEqual([...new Set([...REQUIRED_ENV, "NODE_VERSION", ...BILLING_ENV, ...SECURITY_ENV])].sort());
    for (const k of [...SECURITY_ENV, ...BILLING_ENV.filter((x) => x !== "TALMO_ENFORCE_SUBSCRIPTION")]) expect(envKeys.find((e) => e.key === k), k).toMatchObject({ kind: "sync", v: "false" });
  });

  it("ラッパーはSQLiteファイルを削除・上書きするAPIを使わない(使うのは自分の一時ファイルの削除だけ)", () => {
    const src = fs.readFileSync(path.join(process.cwd(), "scripts/lib/cutover.ts"), "utf8").split("\n").filter((l) => !l.trim().startsWith("*") && !l.trim().startsWith("//"));
    const risky = src.filter((l) => /\b(unlinkSync|rmSync|rmdirSync|truncateSync|renameSync|writeFileSync|copyFileSync|appendFileSync)\b/.test(l));
    for (const l of risky) expect(l, "削除は一時ファイルだけ").toMatch(/unlinkSync\(tmp\)/);
    expect(risky.length).toBeGreaterThan(0);
  });
});
