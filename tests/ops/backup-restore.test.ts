/**
 * 暗号化バックアップと復元リハーサル(実DB・pg_dump/pg_restore)。
 * 手元の使い捨てPostgreSQLに対してだけ動く。平文がディスクに残らないこと・改ざん/切り詰め/誤鍵の検出・復元後の検証・cleanupの条件を確認する。
 */
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Client } from "pg";
import { DecryptStream, EncryptStream, BackupCryptoError, parseMasterKey, manifestMac, verifyManifestMac } from "../../scripts/lib/backup-crypto";
import { listExpired, preflight, runBackup } from "../../scripts/lib/backup";
import { repoMigrations } from "../../scripts/lib/managed-db";
import { assertRehearsalTarget, cleanupTempDb, runRehearsal } from "../../scripts/lib/restore-rehearsal";
import { resetDb, testPrisma as admin, disconnectAll } from "../testDb";
import { seedDemo, seedDemoBankProfiles } from "@/lib/talmo/demoData";
import { enrollPrivileged } from "../talmo/twoFactorFixture";

const KEY = randomBytes(32).toString("base64");
const dec = async (master: Buffer, data: Buffer) => {
  const chunks: Buffer[] = [];
  const d = new DecryptStream(master);
  d.on("data", (c: Buffer) => chunks.push(c));
  await pipeline(Readable.from([data]), d);
  return Buffer.concat(chunks);
};
const enc = async (master: Buffer, data: Buffer, chunk: number) => {
  const chunks: Buffer[] = [];
  const e = new EncryptStream(master, 1, chunk);
  e.on("data", (c: Buffer) => chunks.push(c));
  await pipeline(Readable.from([data]), e);
  return Buffer.concat(chunks);
};

describe("バックアップの暗号化(チャンクAEAD)", () => {
  const master = parseMasterKey(KEY);
  it("往復でき、暗号文に平文が含まれない(複数チャンク・空)", async () => {
    const plain = Buffer.from("TALMO-secret-account-0123456789".repeat(500));
    const c = await enc(master, plain, 1024);
    expect(c.includes(Buffer.from("TALMO-secret"))).toBe(false);
    expect((await dec(master, c)).equals(plain)).toBe(true);
    expect((await dec(master, await enc(master, Buffer.alloc(0), 1024))).length).toBe(0);
  });
  it("誤った鍵・改ざん・切り詰め・チャンクの入れ替え・形式違いを検出する", async () => {
    const plain = randomBytes(5000);
    const c = await enc(master, plain, 1024);
    await expect(dec(parseMasterKey(randomBytes(32).toString("base64")), c)).rejects.toThrow(BackupCryptoError);
    const flipped = Buffer.from(c);
    flipped[100] ^= 1;
    await expect(dec(master, flipped)).rejects.toThrow(BackupCryptoError);
    await expect(dec(master, c.subarray(0, c.length - 20))).rejects.toThrow(BackupCryptoError);
    const frame = 4 + 1024 + 16;
    const swapped = Buffer.concat([c.subarray(0, 32), c.subarray(32 + frame, 32 + 2 * frame), c.subarray(32, 32 + frame), c.subarray(32 + 2 * frame)]);
    await expect(dec(master, swapped)).rejects.toThrow(BackupCryptoError);
    await expect(dec(master, c.subarray(0, 32 + frame))).rejects.toThrow(BackupCryptoError); // 末尾チャンクの欠落(最終フラグ)
    await expect(dec(master, Buffer.from("not a backup file at all, definitely"))).rejects.toThrow(BackupCryptoError);
  });
  it("鍵の形式・弱い鍵を拒否し、マニフェストの改ざんを検出する", () => {
    expect(() => parseMasterKey(undefined)).toThrow();
    expect(() => parseMasterKey("short")).toThrow();
    expect(() => parseMasterKey(Buffer.alloc(32, 1).toString("base64"))).toThrow();
    const m: Record<string, unknown> = { a: 1, b: { y: 2, x: 1 } };
    m.mac = manifestMac(m, master);
    expect(verifyManifestMac(m, master)).toBe(true);
    expect(verifyManifestMac({ ...m, a: 2 }, master)).toBe(false);
    expect(verifyManifestMac(m, parseMasterKey(randomBytes(32).toString("base64")))).toBe(false);
  });
});

describe("事前確認(preflight)・復元先の分離", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "talmo-pf-"));
  fs.chmodSync(dir, 0o700);
  const ok = { url: "postgresql://owner:pw@127.0.0.1:5432/talmo", outDir: dir, cwd: process.cwd(), env: { TALMO_BACKUP_ENCRYPTION_KEY: KEY } as unknown as NodeJS.ProcessEnv };
  it("正しい設定は通り、talmo_app・TLSなしの本番相当・リポジトリ内・相対パス・緩い権限・鍵なしは拒否", () => {
    expect(preflight(ok)).toEqual([]);
    expect(preflight({ ...ok, url: "postgresql://talmo_app:pw@127.0.0.1/talmo" }).join()).toContain("talmo_app");
    expect(preflight({ ...ok, url: "postgresql://owner:pw@db.example/talmo" }).join()).toContain("TLS");
    expect(preflight({ ...ok, url: "postgresql://owner:pw@db.example/talmo?sslmode=require" })).toEqual([]);
    expect(preflight({ ...ok, outDir: path.join(process.cwd(), "tmp-out") }).join()).toContain("リポジトリ");
    expect(preflight({ ...ok, outDir: "relative/dir" }).join()).toContain("絶対パス");
    const loose = fs.mkdtempSync(path.join(os.tmpdir(), "talmo-pf-"));
    fs.chmodSync(loose, 0o777);
    expect(preflight({ ...ok, outDir: loose }).join()).toContain("書き込み可能");
    expect(preflight({ ...ok, env: {} as NodeJS.ProcessEnv }).join()).toContain("TALMO_BACKUP_ENCRYPTION_KEY");
  });
  it("復元先が本番と同じサーバー・TLSなしのリモートなら拒否。ループバックは許す", () => {
    const env = { APP_DATABASE_URL: "postgresql://talmo_app:p@prod.db.example:5432/talmo?sslmode=require", TALMO_EXPECT_DB_HOST: "prod.db.example" } as unknown as NodeJS.ProcessEnv;
    expect(assertRehearsalTarget("postgresql://admin:p@prod.db.example:5432/postgres?sslmode=require", env).length).toBeGreaterThan(0);
    expect(assertRehearsalTarget("postgresql://admin:p@rehearsal.example:5432/postgres", env).join()).toContain("TLS");
    expect(assertRehearsalTarget("postgresql://admin:p@rehearsal.example:5432/postgres?sslmode=require", env)).toEqual([]);
    expect(assertRehearsalTarget("postgresql://admin:p@127.0.0.1:5432/postgres", env)).toEqual([]);
    expect(assertRehearsalTarget(undefined, env).length).toBe(1);
  });
});

describe("バックアップ → 復元リハーサル(実DB)", () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "talmo-bk-"));
  fs.chmodSync(out, 0o700);
  const adminUrl = () => process.env.TALMO_TEST_ADMIN_URL!;
  const env = () =>
    ({ ...process.env, TALMO_BACKUP_ENCRYPTION_KEY: KEY, TALMO_BACKUP_KEY_ID: "1", TALMO_REHEARSAL_ADMIN_URL: adminUrl() }) as NodeJS.ProcessEnv;
  let file = "";
  let names: string[] = [];
  const createdDbs: string[] = [];

  beforeAll(async () => {
    await resetDb();
    process.env.TALMO_PII_ENCRYPTION_KEY_V1 ||= randomBytes(32).toString("base64");
    const d = await seedDemo(admin);
    await seedDemoBankProfiles(admin, d);
    await enrollPrivileged();
    names = ["試験 一郎", "試験 二郎"];
    const r = await runBackup({ url: adminUrl(), outDir: out, label: "itest", retentionDays: 35, env: env(), chunk: 64 * 1024 });
    file = r.file;
  }, 120_000);

  afterAll(async () => {
    const c = new Client({ connectionString: adminUrl() });
    await c.connect();
    for (const db of createdDbs) await c.query(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
    await c.end();
    await disconnectAll();
  });

  it("暗号化ファイルとマニフェストだけが作られ、平文のダンプ・個人情報・秘密は含まれない。権限は0600", () => {
    const files = fs.readdirSync(out).sort();
    expect(files).toHaveLength(2);
    expect(files.some((f) => f.endsWith(".tbk"))).toBe(true);
    expect(files.some((f) => f.endsWith(".manifest.json"))).toBe(true);
    expect(files.some((f) => f.endsWith(".partial") || f.endsWith(".dump") || f.endsWith(".sql"))).toBe(false);
    for (const f of files) expect(fs.statSync(path.join(out, f)).mode & 0o077).toBe(0);
    const bytes = fs.readFileSync(file);
    expect(bytes.subarray(0, 8).toString("ascii")).toBe("TALMOBK1");
    expect(bytes.includes(Buffer.from("PGDMP"))).toBe(false);
    for (const n of names) expect(bytes.includes(Buffer.from(n))).toBe(false);
    const mf = JSON.parse(fs.readFileSync(`${file}.manifest.json`, "utf8"));
    expect(mf.encrypted.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    const migrations = repoMigrations().map(({ name }) => name);
    expect(mf.schema).toEqual({ migrations, lastMigration: migrations.at(-1) });
    expect(Object.keys(mf.perCompany).length).toBe(2);
    expect(JSON.stringify(mf)).not.toContain(KEY);
    expect(JSON.stringify(mf)).not.toContain("試験");
    expect(listExpired(out)).toEqual([]);
    expect(listExpired(out, new Date(Date.now() + 40 * 86400_000))).toHaveLength(1);
  });

  it("--verify-only: 復号と平文hashだけを確認し、DBは作らない", async () => {
    const r = await runRehearsal({ backupFile: file, env: env(), verifyOnly: true });
    expect(r.checks.find((c) => c.name === "復号と平文hash")?.status).toBe("pass");
    expect(r.tempDatabase).toBeNull();
    expect(r.outcome).toBe("incomplete");
  });

  it("復元リハーサル: 新規の一時DBへ復元し、schema・件数・tenant境界・暗号復号・healthがすべて通る。cleanup無しでは削除しない", async () => {
    const r = await runRehearsal({ backupFile: file, env: env() });
    if (r.tempDatabase) createdDbs.push(r.tempDatabase);
    const failed = r.checks.filter((c) => c.status !== "pass");
    expect(failed, JSON.stringify(failed)).toEqual([]);
    expect(r.outcome).toBe("pass");
    expect(r.tempDatabase).toMatch(/^talmo_rehearsal_\d{14}_[0-9a-f]{6}$/);
    expect(r.cleanedUp).toBe(false);
    const checkNames = r.checks.map((c) => c.name);
    for (const n of ["マニフェスト", "暗号化ファイルの整合性", "復元(pg_restore)", "migration履歴", "件数(全表)", "tenant境界: RLS有効", "tenant境界: 孤児行なし", "tenant境界: 法人コンテキスト無しは0行", "暗号復号: 本人の個人情報(口座など)", "暗号復号: 2FAの秘密", "health"]) expect(checkNames).toContain(n);
    // 一時DBは残っている(明示フラグなしでは削除しない)
    const c = new Client({ connectionString: adminUrl() });
    await c.connect();
    expect((await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [r.tempDatabase])).rowCount).toBe(1);
    await c.end();
    // 報告に個人情報・鍵が含まれない
    const text = JSON.stringify(r);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("試験 一郎");
    // 明示の cleanup で削除。それ以外の名前は削除しない
    await expect(cleanupTempDb(adminUrl(), env(), { ...r, tempDatabase: "postgres" })).rejects.toThrow();
    await expect(cleanupTempDb(adminUrl(), env(), { ...r, tempDatabase: "talmo_dev_test" })).rejects.toThrow();
    await cleanupTempDb(adminUrl(), env(), r);
    expect(r.cleanedUp).toBe(true);
    const c2 = new Client({ connectionString: adminUrl() });
    await c2.connect();
    expect((await c2.query("SELECT 1 FROM pg_database WHERE datname = $1", [r.tempDatabase])).rowCount).toBe(0);
    await c2.end();
  }, 180_000);

  it("稼働中に書き込みがあっても、マニフェストの件数はダンプと同じ時点(スナップショット)で一致し、リハーサルが通る", async () => {
    const out2 = fs.mkdtempSync(path.join(os.tmpdir(), "talmo-bk2-"));
    fs.chmodSync(out2, 0o700);
    // 書き込み(監査ログの追加)を、バックアップの実行と並行して続ける
    let stop = false;
    const writer = (async () => {
      while (!stop) {
        const c = await admin.company.findFirst();
        await admin.auditLog.create({ data: { companyId: c!.id, action: "itest_concurrent_write" } });
      }
    })();
    const r = await runBackup({ url: adminUrl(), outDir: out2, label: "concurrent", retentionDays: 1, env: env(), chunk: 64 * 1024 });
    stop = true;
    await writer;
    const rep = await runRehearsal({ backupFile: r.file, env: env() });
    if (rep.tempDatabase) createdDbs.push(rep.tempDatabase);
    const bad = rep.checks.filter((c) => c.status !== "pass");
    expect(bad, JSON.stringify(bad)).toEqual([]);
  }, 180_000);

  it("PII鍵が復元環境に無ければ『確認不能』(未完了)になり、成功とは扱わない", async () => {
    const e = env();
    delete e.TALMO_PII_ENCRYPTION_KEY_V1;
    const r = await runRehearsal({ backupFile: file, env: e });
    if (r.tempDatabase) createdDbs.push(r.tempDatabase);
    expect(r.checks.find((c) => c.name.startsWith("暗号復号: 本人の個人情報"))?.status).toBe("skipped");
    expect(r.outcome).toBe("incomplete");
  }, 180_000);

  it("改ざん・誤鍵・マニフェスト改ざんのバックアップは復元せず失敗する(DBも作らない)", async () => {
    const tampered = path.join(out, "tampered.tbk");
    const bytes = Buffer.from(fs.readFileSync(file));
    bytes[bytes.length - 100] ^= 1;
    fs.writeFileSync(tampered, bytes, { mode: 0o600 });
    fs.copyFileSync(`${file}.manifest.json`, `${tampered}.manifest.json`);
    const r1 = await runRehearsal({ backupFile: tampered, env: env() });
    expect(r1.outcome).toBe("fail");
    expect(r1.tempDatabase).toBeNull();
    const wrongKey = { ...env(), TALMO_BACKUP_ENCRYPTION_KEY: randomBytes(32).toString("base64") } as NodeJS.ProcessEnv;
    const r2 = await runRehearsal({ backupFile: file, env: wrongKey });
    expect(r2.outcome).toBe("fail");
    expect(r2.tempDatabase).toBeNull();
    const mf = JSON.parse(fs.readFileSync(`${file}.manifest.json`, "utf8"));
    mf.rowCounts["public.users"] = 999;
    const forged = path.join(out, "forged.tbk");
    fs.copyFileSync(file, forged);
    fs.writeFileSync(`${forged}.manifest.json`, JSON.stringify(mf), { mode: 0o600 });
    const r3 = await runRehearsal({ backupFile: forged, env: env() });
    expect(r3.outcome).toBe("fail");
    expect(r3.checks[0].detail).toContain("HMAC");
  }, 120_000);

  it("復元先が本番と同じホストなら、DBを作る前に拒否する", async () => {
    const e = { ...env(), TALMO_EXPECT_DB_HOST: new URL(adminUrl()).hostname } as NodeJS.ProcessEnv;
    const r = await runRehearsal({ backupFile: file, env: e });
    expect(r.outcome).toBe("fail");
    expect(r.tempDatabase).toBeNull();
  });
});
