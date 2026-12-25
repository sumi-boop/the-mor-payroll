/**
 * 顧客(法人・初店舗・最初の給与担当)の発行CLI。ローカル使い捨てPostgreSQLだけを使う。値はすべて架空。
 * 発行 → 本人の /forgot-password 相当の申請 → 捕捉メール(実送信なし)→ パスワード設定 までを、アプリ通常ロールで確認する。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import bcrypt from "bcryptjs";
import { Client } from "pg";
import { db, freshWorld, admin, disconnectAll } from "./fixture";
import { assertLocalDisposableUrl, dropDatabase, recreateDatabase, urlWith } from "../../scripts/lib/local-db";
import { PROVISION_ACK_ENV, parseProvisionInput, provisionAck, provisionCustomer, provisionTarget, type ProvisionInput } from "../../scripts/lib/customer-provision";
import * as A from "@/lib/auth/accountFlows";
import { loadActor } from "@/lib/talmo/authz";
import { withTenant } from "@/lib/talmo/tenantContext";
import { enforceSubscription } from "@/lib/billing/enforce";
import { dispatchOutbox } from "@/lib/notify/dispatch";
import { clearCapturedEmails, getCapturedEmails } from "@/lib/notify/email";
import { createCaptureProvider } from "@/lib/notify/email/capture";

const ENV_KEYS = ["APP_DATABASE_URL", "TALMO_PUBLIC_BASE_URL", "TALMO_EMAIL_PROVIDER", "TALMO_PII_ENCRYPTION_KEY_V1"] as const;
const saved: Record<string, string | undefined> = {};
const key = randomBytes(32).toString("base64"); // 試験専用の使い捨て鍵
let dir: string;

beforeAll(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.APP_DATABASE_URL = process.env.TALMO_TEST_APP_URL;
  process.env.TALMO_PUBLIC_BASE_URL = "https://talmo.test.example";
  dir = mkdtempSync(path.join(tmpdir(), "talmo-provision-"));
});
beforeEach(async () => {
  process.env.TALMO_PII_ENCRYPTION_KEY_V1 = key;
  await freshWorld({ skipBank: true });
  clearCapturedEmails();
  process.env.TALMO_EMAIL_PROVIDER = "capture";
});
afterAll(async () => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(dir, { recursive: true, force: true });
  await disconnectAll();
});

const RAW = { companyName: "架空発行商事", storeName: "架空・一号店", payrollUserName: "架空 給与子", loginId: "Payroll.New", email: "New.Owner@example.invalid" };
const input = (over: Partial<typeof RAW> = {}): ProvisionInput => parseProvisionInput(JSON.stringify({ ...RAW, ...over }));
const adminUrl = () => process.env.TALMO_TEST_ADMIN_URL!;
const expected = (url = adminUrl()) => ({ host: new URL(url).hostname, database: new URL(url).pathname.slice(1) });
const run = (o: { apply?: boolean; input?: ProvisionInput; url?: string; ack?: string } = {}) => {
  const url = o.url ?? adminUrl();
  const e = expected(url);
  return provisionCustomer({
    url, expectHost: e.host, expectDatabase: e.database, apply: o.apply ?? false,
    ack: o.ack ?? provisionAck(provisionTarget(url, e)), input: o.input ?? input(), env: process.env,
  });
};
const counts = async () => ({
  companies: await admin.company.count(), stores: await admin.store.count(), users: await admin.user.count(), contacts: await admin.userContact.count(),
  employees: await admin.employee.count(), employeeStores: await admin.employeeStore.count(), storeManagers: await admin.storeManager.count(),
  audits: await admin.auditLog.count(), deliveries: await admin.notificationDelivery.count(), tokens: await admin.passwordResetToken.count(),
});

describe("入力と接続先の検査", () => {
  it("不足・余分・不正な値は拒否し、エラーに値を含めない", () => {
    for (const bad of [{ ...RAW, email: "not-an-address" }, { ...RAW, loginId: "あ" }, { ...RAW, companyName: "  " }, { ...RAW, storeName: "a\nb" }, { ...RAW, role: "manager" }, { companyName: "x" }]) {
      let message = "";
      try { parseProvisionInput(JSON.stringify(bad)); } catch (e) { message = (e as Error).message; }
      expect(message).toMatch(/入力が正しくありません/);
      expect(message).not.toMatch(/not-an-address|架空|manager|role/);
    }
    expect(() => parseProvisionInput("{secret-value")).toThrow("入力ファイルがJSONとして読めません");
    expect(input()).toMatchObject({ loginId: "payroll.new", email: "new.owner@example.invalid" });
  });

  it("管理ロール以外・TLSなしの外部接続・接続先の不一致・URLでの接続先差し替え・確認値の不足を拒否する", async () => {
    const e = expected();
    for (const user of ["talmo_app", "talmo_batch"]) expect(() => provisionTarget(urlWith(adminUrl(), { user }), e)).toThrow(/管理ロール/);
    expect(() => provisionTarget("postgresql://u:p@db.example.invalid/x", { host: "db.example.invalid", database: "x" })).toThrow(/sslmode=require/);
    expect(() => provisionTarget("postgresql://u:p@db.example.invalid/x?sslmode=require", { host: "other.example.invalid", database: "x" })).toThrow(/一致しません/);
    expect(() => provisionTarget(`${adminUrl()}?host=db.example.invalid`, e)).toThrow(/パラメータ/);
    await expect(run({ apply: true, ack: "APPLY" })).rejects.toThrow(PROVISION_ACK_ENV);
    expect(await admin.company.findFirst({ where: { name: RAW.companyName } })).toBeNull();
  });

  it("暗号鍵が無ければ何もしない", async () => {
    delete process.env.TALMO_PII_ENCRYPTION_KEY_V1;
    await expect(run({ apply: true })).rejects.toThrow(/暗号鍵/);
    expect(await admin.company.findFirst({ where: { name: RAW.companyName } })).toBeNull();
  });
});

describe("発行", () => {
  it("事前確認は何も変えない。適用は法人・店舗・給与担当・未確認の連絡先・監査の各1件だけで、メールも作らない", async () => {
    const before = await counts();
    expect(await run()).toEqual({ result: "dry_run_ready" });
    expect(await counts()).toEqual(before);

    const r = await run({ apply: true });
    expect(r).toMatchObject({ result: "provisioned" });
    const after = await counts();
    expect(after).toEqual({ ...before, companies: before.companies + 1, stores: before.stores + 1, users: before.users + 1, contacts: before.contacts + 1, audits: before.audits + 1 });

    const u = await admin.user.findUniqueOrThrow({ where: { loginId: "payroll.new" } });
    expect(u).toMatchObject({ role: "payroll", isActive: true, employeeId: null, name: RAW.payrollUserName });
    expect(u.passwordHash).toMatch(/^\$2[aby]\$12\$/);
    expect(await bcrypt.compare("", u.passwordHash)).toBe(false);
    const k = await admin.userContact.findUniqueOrThrow({ where: { userId: u.id } });
    expect(k).toMatchObject({ employeeId: null, emailVerifiedAt: null, companyId: u.companyId });
    expect(k.encryptedEmail).not.toContain("example");
    const log = await admin.auditLog.findFirstOrThrow({ where: { action: "customer_provisioned" } });
    expect(log).toMatchObject({ companyId: u.companyId, userId: null, targetType: "Company", targetId: u.companyId });
    expect(log.detail).not.toMatch(/架空|@|payroll\.new/);
  });

  it("再実行・同時実行でも法人は1つ。違う内容や重なる法人名は拒否する", async () => {
    const before = await counts();
    const results = await Promise.all([1, 2, 3, 4].map(() => run({ apply: true })));
    expect(results.filter((r) => r.result === "provisioned")).toHaveLength(1);
    expect(results.filter((r) => r.result === "already_provisioned")).toHaveLength(3);
    expect(await run()).toMatchObject({ result: "already_provisioned" });
    const after = await counts();
    expect(after.companies).toBe(before.companies + 1);
    expect(after.users).toBe(before.users + 1);

    for (const over of [{ loginId: "another.id" }, { loginId: "another.id", companyName: " 架空 発行商事 " }, { email: "other@example.invalid" }, { companyName: "架空別商事" }, { storeName: "架空・二号店" }]) {
      await expect(run({ apply: true, input: input(over) })).rejects.toThrow(/重なります/);
    }
    // 既存の利用者(大文字小文字違いを含む)のログインIDは使えない
    const other = await admin.user.findFirstOrThrow({ where: { loginId: { not: "payroll.new" } } });
    await expect(run({ apply: true, input: input({ loginId: other.loginId.toUpperCase(), companyName: "架空第三商事" }) })).rejects.toThrow(/重なります/);
    expect(await counts()).toEqual(after);
  });

  it("別々のログインIDで同じ法人名を同時に発行しても1法人", async () => {
    const before = await counts();
    const results = await Promise.allSettled([run({ apply: true, input: input({ loginId: "first.id" }) }), run({ apply: true, input: input({ loginId: "second.id" }) })]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await counts()).companies).toBe(before.companies + 1);
  });

  it("途中で失敗したら全部取り消す", async () => {
    const before = await counts();
    await admin.$executeRawUnsafe(`CREATE FUNCTION public.test_fail_contact() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''injected''; END'`);
    await admin.$executeRawUnsafe(`CREATE TRIGGER test_fail_contact BEFORE INSERT ON public.user_contacts FOR EACH ROW EXECUTE FUNCTION public.test_fail_contact()`);
    try {
      await expect(run({ apply: true })).rejects.toThrow();
      expect(await counts()).toEqual(before);
    } finally {
      await admin.$executeRawUnsafe(`DROP TRIGGER test_fail_contact ON public.user_contacts`);
      await admin.$executeRawUnsafe(`DROP FUNCTION public.test_fail_contact()`);
    }
  });
});

describe("発行後の本人の手続き", () => {
  it("本人の再設定申請で登録メールへ届き、設定すると連絡先が確認済みになる。支払前は業務を使えず、他の法人は見えない", async () => {
    await run({ apply: true });
    await A.requestPasswordReset("Payroll.New"); // 本人の入力は大文字でもよい(/forgot-password と同じ本体)
    await dispatchOutbox({ db, provider: createCaptureProvider() });
    const mails = getCapturedEmails();
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toBe("new.owner@example.invalid");
    const token = /\/reset-password#t=([A-Za-z0-9_-]{43})/.exec(mails[0].text)![1];
    expect((await admin.userContact.findFirstOrThrow({ where: { employeeId: null } })).emailVerifiedAt).toBeNull(); // 届いただけでは確認済みにしない

    const password = "Kakuu-Initial-Pass-9273";
    expect(await A.inspectPasswordReset(token)).toEqual({ status: "valid", loginId: "payroll.new" });
    expect(await A.completePasswordReset({ token, password, confirmPassword: password })).toEqual({ ok: true });
    const u = await admin.user.findUniqueOrThrow({ where: { loginId: "payroll.new" } });
    expect(await bcrypt.compare(password, u.passwordHash)).toBe(true);
    expect((await admin.userContact.findUniqueOrThrow({ where: { userId: u.id } })).emailVerifiedAt).not.toBeNull();
    expect(await run()).toMatchObject({ result: "already_provisioned" }); // 本人の設定後に再実行しても変えない

    // パスワード変更の通知(確認済みになった宛先)も届く
    clearCapturedEmails();
    await dispatchOutbox({ db, provider: createCaptureProvider() });
    expect(getCapturedEmails().map((m) => m.to)).toEqual(["new.owner@example.invalid"]);

    const actor = await loadActor(db, u.id);
    expect(actor).toMatchObject({ role: "payroll", employeeId: null, companyId: u.companyId });
    await expect(enforceSubscription(db, actor, "GET employees", { TALMO_ENFORCE_SUBSCRIPTION: "true" })).rejects.toMatchObject({ status: 403 });
    const seen = await withTenant(db, actor, async (tx) => ({
      companies: await tx.company.findMany({ select: { id: true } }),
      stores: await tx.store.findMany({ select: { name: true } }),
      users: await tx.user.findMany({ select: { id: true } }),
      employees: await tx.employee.count(),
      payrollRuns: await tx.payrollRun.count(),
      auditCompanies: (await tx.auditLog.findMany({ select: { companyId: true } })).map((a) => a.companyId),
    }));
    expect(seen.companies).toEqual([{ id: u.companyId }]);
    expect(seen.stores).toEqual([{ name: RAW.storeName }]);
    expect(seen.users).toEqual([{ id: u.id }]);
    expect(seen.employees).toBe(0);
    expect(seen.payrollRuns).toBe(0);
    expect(new Set(seen.auditCompanies)).toEqual(new Set([u.companyId]));
    expect(await admin.company.count()).toBeGreaterThan(1);
  });
});

describe("CLI(別プロセス)", () => {
  const exec = promisify(execFile);
  const cli = async (args: string[], env: Record<string, string> = {}) => {
    try {
      const r = await exec("npx", ["tsx", "scripts/talmo-customer-provision.ts", ...args], { env: { ...process.env, PROVISION_URL: adminUrl(), ...env } });
      return { code: 0, stdout: r.stdout, stderr: r.stderr };
    } catch (e) {
      const x = e as { code: number; stdout: string; stderr: string };
      return { code: x.code, stdout: x.stdout, stderr: x.stderr };
    }
  };
  const args = (file: string) => ["--input", file, "--url-env", "PROVISION_URL", "--expect-host", expected().host, "--expect-database", expected().database];
  const file = (name: string, mode: number) => {
    const f = path.join(dir, name);
    writeFileSync(f, JSON.stringify(RAW));
    chmodSync(f, mode);
    return f;
  };
  const PII = /架空|example\.invalid|payroll\.new|Payroll\.New|postgres(ql)?:\/\//i;

  it("既定は事前確認。--apply で発行。出力は結果だけで、入力値・接続情報・鍵を出さない", async () => {
    const f = file("ok.json", 0o600);
    const dry = await cli(args(f));
    expect(dry).toMatchObject({ code: 0, stdout: '{"result":"dry_run_ready"}\n' });
    const e = expected();
    const applied = await cli([...args(f), "--apply"], { [PROVISION_ACK_ENV]: `APPLY-TALMO-CUSTOMER-PROVISION:${e.host}/${e.database}` });
    expect(applied.code).toBe(0);
    expect(JSON.parse(applied.stdout)).toEqual({ result: "provisioned", companyId: expect.any(String) });
    for (const r of [dry, applied]) expect(r.stdout + r.stderr).not.toMatch(PII);
    expect(applied.stdout + applied.stderr).not.toContain(key);
  });

  it("緩いファイル権限・余分な引数・接続失敗でも、値を出さずに失敗する", async () => {
    const loose = await cli(args(file("loose.json", 0o644)));
    expect(loose.code).toBe(1);
    expect(loose.stderr).toMatch(/chmod 600/);
    const extra = await cli([...args(file("x.json", 0o600)), "--email", "leak@example.invalid"]);
    expect(extra.code).toBe(1);
    const bad = await cli(args(file("y.json", 0o600)), { PROVISION_URL: urlWith(adminUrl(), { password: "wrong-secret-value" }) });
    expect(bad.code).toBe(1);
    for (const r of [loose, extra, bad]) expect(r.stdout + r.stderr).not.toMatch(/架空|example\.invalid|wrong-secret-value|postgres(ql)?:\/\//i);
    expect(await admin.company.findFirst({ where: { name: RAW.companyName } })).toBeNull();
  });
});

describe("superuser ではない管理ロール(マネージドDB相当)", () => {
  const ROLE = "talmo_provision_owner";
  const DB = "talmo_provision_owned";
  const password = randomBytes(24).toString("hex");
  const base = () => assertLocalDisposableUrl(process.env.DATABASE_URL).toString();
  const su = async (sql: string) => {
    const c = new Client({ connectionString: base() });
    await c.connect();
    try { await c.query(sql); } finally { await c.end(); }
  };

  afterAll(async () => {
    await dropDatabase(base(), DB);
    await su(`DROP ROLE IF EXISTS ${ROLE}`);
  });

  it("表の所有者として発行できる。所有者でないロールは拒否する", async () => {
    await dropDatabase(base(), DB);
    await su(`DROP ROLE IF EXISTS ${ROLE}`);
    await su(`CREATE ROLE ${ROLE} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`);
    await recreateDatabase(base(), DB);
    await su(`ALTER DATABASE ${DB} OWNER TO ${ROLE}`);
    const url = urlWith(base(), { database: DB, user: ROLE, password });
    await expect(run({ url })).rejects.toThrow(/表の所有者/); // 空のDB
    execFileSync("npx", ["prisma", "migrate", "deploy"], { env: { ...process.env, DATABASE_URL: url }, stdio: "pipe" });
    expect(await run({ url, apply: true })).toMatchObject({ result: "provisioned" });
    expect(await run({ url })).toMatchObject({ result: "already_provisioned" });
  });
});
