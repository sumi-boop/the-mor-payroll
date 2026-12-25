/**
 * 切替マーカー更新ツール(scripts/lib/marker-upgrade.ts)の試験。ローカル使い捨てPostgreSQLの試験DB・架空データのみ。
 * 外部のDB・Render・Git・Stripeには接続しない。
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resetDb, rawClient } from "../testDb";
import { repoMigrations } from "../../scripts/lib/managed-db";
import { verifyRestartReadiness, type Marker } from "../../scripts/lib/cutover";
import { isStrictPrefix, markerUpgradeAck, replaceMarkerAtomic, runMarkerUpgrade, MARKER_UPGRADE_ACK_ENV, type UpgradeDeps } from "../../scripts/lib/marker-upgrade";
import { buildFixture, sha256Of, type Fixture } from "./legacy-fixture";

const batchUrl = process.env.TALMO_TEST_BATCH_URL!;
const host = new URL(batchUrl).hostname;
const database = new URL(batchUrl).pathname.slice(1);
const NOW = new Date("2026-12-17T01:02:03.000Z");
const all = repoMigrations().map((m) => m.name);
const OLD = all.slice(0, 4);
const DIGEST = "a".repeat(64);
const FIRST_AT = "2026-12-16T12:00:00.000Z";

let fx: Fixture;
let dir: string;
let markerPath: string;
const dirs: string[] = [];

const baseMarker = (over: Partial<Marker> = {}): Marker => ({ version: 1, sourceSha256: fx.sha256, destHost: host, destDatabase: database, schemaMigrations: OLD, evidenceDigest: DIGEST, completedAt: FIRST_AT, ...over });
const writeMarker = (m: unknown) => fs.writeFileSync(markerPath, `${JSON.stringify(m, null, 2)}\n`);
const mkEnv = (over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
  TALMO_BATCH_DATABASE_URL: batchUrl,
  TALMO_SOURCE_SQLITE_PATH: fx.file,
  TALMO_SOURCE_SHA256: fx.sha256,
  TALMO_EXPECT_DB_HOST: host,
  TALMO_EXPECT_DB_NAME: database,
  TALMO_CUTOVER_MARKER_PATH: markerPath,
  ...over,
});
const ack = (from = OLD) => markerUpgradeAck(host, database, fx.sha256, from, all);
const okVerify = () => vi.fn<UpgradeDeps["verifyRestart"]>(async () => ({ ok: true, problems: [] }));
async function run(env: NodeJS.ProcessEnv, apply: boolean, deps: Partial<UpgradeDeps> = {}) {
  const lines: string[] = [];
  const r = await runMarkerUpgrade({ env, apply, log: (l) => lines.push(l), deps: { now: () => NOW, ...deps } });
  return { r, lines, out: lines.join("\n") };
}
const bytes = () => fs.readFileSync(markerPath);
const files = () => fs.readdirSync(dir).sort();

beforeEach(() => {
  fx = buildFixture();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "talmo-marker-up-"));
  dirs.push(fx.dir, dir);
  markerPath = path.join(dir, "talmo-cutover-complete.json");
  writeMarker(baseMarker());
});
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

describe("前提", () => {
  it("新旧のmigrationが既定順で現れる(試験の前提)", () => {
    expect(all).toHaveLength(35);
    expect(all.slice(-19)).toEqual([
      "20261219000100_planned_shift_breaks",
      "20261219000200_shift_submission_window",
      "20261219000300_store_preference_hours",
      "20261219000400_preference_drafts",
      "20261219000500_shift_planning_tools",
      "20261219000600_shift_positions",
      "20261219000700_multiple_same_day_shifts",
      "20261219000800_shift_cover_requests",
      "20261219000900_slot_punch_corrections",
      "20261221000100_commute_requests",
      "20261221000200_commute_company_guard",
      "20261223000100_employee_legal_holidays",
      "20261224000100_store_shift_time_step",
      "20261224000200_shift_assignment_drafts",
      "20261224000300_manager_payroll_access",
      "20261224000400_admin_passkeys",
      "20261224000500_recovery_email_registration",
      "20261224000600_store_staff_order",
      "20261225000100_company_user_contact",
    ]);
    expect(isStrictPrefix(OLD, all)).toBe(true);
  });
  it("厳密な先頭一致のみ候補(同一・空・順序違い・途中欠落・余分・非配列は不可)", () => {
    expect(isStrictPrefix(all, all)).toBe(false);
    expect(isStrictPrefix([], all)).toBe(false);
    expect(isStrictPrefix([all[1], all[0]], all)).toBe(false);
    expect(isStrictPrefix([all[0], all[2]], all)).toBe(false);
    expect(isStrictPrefix([...all, "x"], all)).toBe(false);
    expect(isStrictPrefix("abc", all)).toBe(false);
    expect(isStrictPrefix([1, 2], all)).toBe(false);
  });
});

describe("plan(既定)はファイルを一切変更しない", () => {
  it("検証合格でも --apply なしでは無変更。確認値を表示する", async () => {
    const before = bytes();
    const v = okVerify();
    const { r, out } = await run(mkEnv(), false, { verifyRestart: v });
    expect(r).toMatchObject({ exitCode: 0, candidate: true, verified: true, updated: false });
    expect(v).toHaveBeenCalledTimes(1);
    expect(out).toContain(ack());
    expect(bytes().equals(before)).toBe(true);
    expect(files()).toEqual(["talmo-cutover-complete.json"]);
  });
  it("--apply でも確認値が無い・違うなら無変更(host/DB・SHA・件数に結び付く)", async () => {
    const before = bytes();
    for (const a of [undefined, "", "yes", ack().replace(fx.sha256.slice(0, 12), "0".repeat(12)), ack().replace(host, "other-host"), ack(OLD.slice(0, 3))]) {
      const { r } = await run(mkEnv({ [MARKER_UPGRADE_ACK_ENV]: a }), true, { verifyRestart: okVerify() });
      expect(r).toMatchObject({ exitCode: 3, updated: false });
    }
    expect(bytes().equals(before)).toBe(true);
    expect(files()).toEqual(["talmo-cutover-complete.json"]);
  });
});

describe("apply 成功", () => {
  it("schemaMigrations だけが更新され、SHA・host/DB・証跡ダイジェスト・初回completedAtは保持される。バックアップは元と完全一致", async () => {
    const before = bytes();
    const { r, out } = await run(mkEnv({ [MARKER_UPGRADE_ACK_ENV]: ack() }), true, { verifyRestart: okVerify() });
    expect(r).toMatchObject({ exitCode: 0, updated: true });
    const m = JSON.parse(bytes().toString("utf8")) as Marker;
    expect(m).toEqual(baseMarker({ schemaMigrations: all }));
    expect(m.completedAt).toBe(FIRST_AT);
    expect(m.evidenceDigest).toBe(DIGEST);
    expect(Object.keys(m).sort()).toEqual(["completedAt", "destDatabase", "destHost", "evidenceDigest", "schemaMigrations", "sourceSha256", "version"]);
    // バックアップ(同じディレクトリ・元とバイト一致)。一時ファイルは残らない
    expect(r.backupPath && path.dirname(r.backupPath)).toBe(dir);
    expect(fs.readFileSync(r.backupPath!).equals(before)).toBe(true);
    expect(files()).toHaveLength(2);
    expect(files().some((f) => f.includes(".tmp-"))).toBe(false);
    expect(out).not.toContain(new URL(batchUrl).password);
    // 2回目は更新不要で無変更
    const after = bytes();
    const again = await run(mkEnv({ [MARKER_UPGRADE_ACK_ENV]: ack() }), true, { verifyRestart: okVerify() });
    expect(again.r).toMatchObject({ exitCode: 0, updated: false, candidate: false });
    expect(bytes().equals(after)).toBe(true);
    expect(files()).toHaveLength(2);
  });

  it("実DBの読み取り専用検証(verifyRestartReadiness)に合格したときだけ更新される。SQLite不一致では無変更", async () => {
    await resetDb();
    const sqliteBefore = sha256Of(fx.file);
    const ok = await run(mkEnv({ [MARKER_UPGRADE_ACK_ENV]: ack() }), true, { verifyRestart: (i) => verifyRestartReadiness(i) });
    expect(ok.r).toMatchObject({ exitCode: 0, verified: true, updated: true });
    expect(sha256Of(fx.file)).toBe(sqliteBefore);

    writeMarker(baseMarker());
    const before = bytes();
    const names = files();
    fs.appendFileSync(fx.file, "x"); // SQLiteが変わった
    const bad = await run(mkEnv({ [MARKER_UPGRADE_ACK_ENV]: ack() }), true, { verifyRestart: (i) => verifyRestartReadiness(i) });
    expect(bad.r).toMatchObject({ exitCode: 5, verified: false, updated: false });
    expect(bytes().equals(before)).toBe(true);
    expect(files()).toEqual(names);
  });

  it("実DBでmigration履歴が欠落(追加migration未適用)なら拒否し、無変更。履歴は復元する", async () => {
    await resetDb();
    const c = await rawClient("admin");
    const last = all[all.length - 1];
    const saved = (await c.query(`SELECT * FROM _prisma_migrations WHERE migration_name = $1`, [last])).rows[0];
    try {
      await c.query(`DELETE FROM _prisma_migrations WHERE migration_name = $1`, [last]); // 試験DBのみ
      const before = bytes();
      const { r, out } = await run(mkEnv({ [MARKER_UPGRADE_ACK_ENV]: ack() }), true, { verifyRestart: (i) => verifyRestartReadiness(i) });
      expect(r).toMatchObject({ exitCode: 5, updated: false });
      expect(out).toContain("migration履歴");
      expect(bytes().equals(before)).toBe(true);
      expect(files()).toEqual(["talmo-cutover-complete.json"]);
    } finally {
      const cols = Object.keys(saved);
      await c.query(`INSERT INTO _prisma_migrations (${cols.map((x) => `"${x}"`).join(",")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(",")})`, cols.map((k) => saved[k]));
      await c.end();
    }
  });
});

describe("拒否(マーカーは変わらない)", () => {
  const reject = async (m: unknown, code: number, env = mkEnv({ [MARKER_UPGRADE_ACK_ENV]: ack() })) => {
    if (m !== undefined) writeMarker(m);
    const before = bytes();
    const v = okVerify();
    const { r } = await run(env, true, { verifyRestart: v });
    expect(r.exitCode).toBe(code);
    expect(r.updated).toBe(false);
    expect(bytes().equals(before)).toBe(true);
    expect(files()).toEqual(["talmo-cutover-complete.json"]);
    return { r, v };
  };

  it("prefix以外(順序違い・途中欠落・未知名・空・リポジトリより多い)は検証にも進まず拒否", async () => {
    for (const s of [[OLD[1], OLD[0], OLD[2], OLD[3]], [all[0], all[2], all[3]], [...OLD.slice(0, 3), "20260101000000_unknown"], [], [...all, "20271231000000_future"]]) {
      const { v } = await reject(baseMarker({ schemaMigrations: s }), 3);
      expect(v).not.toHaveBeenCalled();
    }
  });
  it("SHA・host・DB名・証跡ダイジェスト・完了時刻・キー・versionが不整合なら拒否", async () => {
    for (const m of [
      baseMarker({ sourceSha256: "b".repeat(64) }),
      baseMarker({ destHost: "other" }),
      baseMarker({ destDatabase: "other" }),
      baseMarker({ evidenceDigest: "zz" }),
      baseMarker({ completedAt: "not-a-date" }),
      { ...baseMarker(), extra: 1 },
      { ...baseMarker(), version: 2 },
    ]) {
      const { v } = await reject(m, 3);
      expect(v).not.toHaveBeenCalled();
    }
  });
  it("検証が不合格・例外なら拒否(確認値が正しくても)", async () => {
    const failing = vi.fn<UpgradeDeps["verifyRestart"]>(async () => ({ ok: false, problems: ["migration履歴が不一致"] }));
    const throwing = vi.fn<UpgradeDeps["verifyRestart"]>(async () => {
      throw new Error("boom");
    });
    for (const verifyRestart of [failing, throwing]) {
      const before = bytes();
      const { r } = await run(mkEnv({ [MARKER_UPGRADE_ACK_ENV]: ack() }), true, { verifyRestart });
      expect(r).toMatchObject({ exitCode: 5, updated: false });
      expect(bytes().equals(before)).toBe(true);
      expect(files()).toEqual(["talmo-cutover-complete.json"]);
    }
  });
  it("設定不備(env欠落・管理DATABASE_URL・SHA形式・相対パス・host不一致・壊れたマーカー)は拒否", async () => {
    await reject(undefined, 2, mkEnv({ TALMO_BATCH_DATABASE_URL: undefined }));
    await reject(undefined, 2, mkEnv({ DATABASE_URL: batchUrl }));
    await reject(undefined, 2, mkEnv({ TALMO_SOURCE_SHA256: "abc" }));
    await reject(undefined, 2, mkEnv({ TALMO_CUTOVER_MARKER_PATH: "relative.json" }));
    await reject(undefined, 2, mkEnv({ TALMO_EXPECT_DB_HOST: "other-host" }));
    fs.writeFileSync(markerPath, "{broken");
    const before = bytes();
    const { r } = await run(mkEnv({ [MARKER_UPGRADE_ACK_ENV]: ack() }), true, { verifyRestart: okVerify() });
    expect(r.exitCode).toBe(2);
    expect(bytes().equals(before)).toBe(true);
  });
  it("マーカーが無い場合は作らない", async () => {
    fs.rmSync(markerPath);
    const { r } = await run(mkEnv(), true, { verifyRestart: okVerify() });
    expect(r.exitCode).toBe(2);
    expect(files()).toEqual([]);
  });
});

describe("置換の失敗時に元マーカーが変わらない", () => {
  const next = () => baseMarker({ schemaMigrations: all });
  const tmpFiles = () => files().filter((f) => f.includes(".tmp-"));

  it("バックアップ作成に失敗(同名が既にある)→ 元マーカー無変更・一時ファイルなし", () => {
    const original = bytes();
    fs.writeFileSync(`${markerPath}.bak-S`, "occupied");
    expect(() => replaceMarkerAtomic(markerPath, original, next(), "S")).toThrow();
    expect(bytes().equals(original)).toBe(true);
    expect(fs.readFileSync(`${markerPath}.bak-S`, "utf8")).toBe("occupied");
    expect(tmpFiles()).toEqual([]);
  });
  it("rename に失敗 → 元マーカー無変更・一時ファイルを残さない(バックアップは残る)", () => {
    const original = bytes();
    const spy = vi.spyOn(fs, "renameSync").mockImplementation(() => {
      throw new Error("EIO");
    });
    try {
      expect(() => replaceMarkerAtomic(markerPath, original, next(), "S")).toThrow("EIO");
    } finally {
      spy.mockRestore();
    }
    expect(bytes().equals(original)).toBe(true);
    expect(tmpFiles()).toEqual([]);
    expect(fs.readFileSync(`${markerPath}.bak-S`).equals(original)).toBe(true);
  });
  it("一時ファイルの書込に失敗 → 元マーカー無変更", () => {
    const original = bytes();
    const real = fs.writeSync;
    let n = 0;
    const spy = vi.spyOn(fs, "writeSync").mockImplementation(((...a: Parameters<typeof fs.writeSync>) => {
      if (++n === 2) throw new Error("ENOSPC"); // 1回目=バックアップ、2回目=一時ファイル
      return (real as (...x: unknown[]) => number)(...a);
    }) as typeof fs.writeSync);
    try {
      expect(() => replaceMarkerAtomic(markerPath, original, next(), "S")).toThrow("ENOSPC");
    } finally {
      spy.mockRestore();
    }
    expect(bytes().equals(original)).toBe(true);
    expect(tmpFiles()).toEqual([]);
  });
  it("計画後にマーカーが書き換えられていたら、何も書かずに中止", () => {
    const original = bytes();
    writeMarker(baseMarker({ completedAt: "2026-12-16T13:00:00.000Z" }));
    const changed = bytes();
    expect(() => replaceMarkerAtomic(markerPath, original, next(), "S")).toThrow("変更されています");
    expect(bytes().equals(changed)).toBe(true);
    expect(files()).toEqual(["talmo-cutover-complete.json"]);
  });
  it("書込失敗は runMarkerUpgrade で終了コード6、秘密値を出さない", async () => {
    const spy = vi.spyOn(fs, "renameSync").mockImplementation(() => {
      throw new Error(`failed ${batchUrl}`);
    });
    const before = bytes();
    try {
      const { r, out } = await run(mkEnv({ [MARKER_UPGRADE_ACK_ENV]: ack() }), true, { verifyRestart: okVerify() });
      expect(r).toMatchObject({ exitCode: 6, updated: false });
      expect(out).not.toContain(new URL(batchUrl).password);
    } finally {
      spy.mockRestore();
    }
    expect(bytes().equals(before)).toBe(true);
  });
});
