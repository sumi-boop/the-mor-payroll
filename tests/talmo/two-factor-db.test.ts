/**
 * アプリ2FA(TOTP + 回復コード)を実DB(talmo_app + RLS)で通す試験。
 * 秘密の暗号化保存・回復コードのhash保存・リプレイ・時計ずれ・並行使用・試行制限・テナント境界・バージョン失効・権限(最小権限)を確認する。
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { randomBytes } from "node:crypto";

vi.mock("@/lib/db", async () => {
  const { appPrisma } = await import("../testDb");
  return { prisma: appPrisma };
});

import { appPrisma, rawClient, resetDb, testPrisma as admin, disconnectAll } from "../testDb";
import { seedDemo, type Demo } from "@/lib/talmo/demoData";
import { confirmSetup, disableTwoFactor, getTwoFactorStatus, MAX_ATTEMPTS, regenerateRecoveryCodes, revokeAllRecoveryCodes, startSetup, verifySecondFactor, type TfUser } from "@/lib/auth/twoFactor";
import { base32Decode, totp, totpStep } from "@/lib/auth/totp";
import { decryptTotpSecret } from "@/lib/auth/totpCrypto";
import { withTenant } from "@/lib/talmo/tenantContext";
import { execute, makeApprover, mkRequest, sign } from "../ops/breakGlassFixture";

let d: Demo;
beforeEach(async () => {
  await resetDb();
  process.env.TALMO_TOTP_ENCRYPTION_KEY_V1 ||= randomBytes(32).toString("base64");
  d = await seedDemo(admin);
});
afterAll(async () => {
  await disconnectAll();
});

const who = (u: { id: string; companyId: string; role: string }): TfUser => ({ userId: u.id, companyId: u.companyId, role: u.role });
const NOW = new Date("2026-12-17T03:00:00.000Z");
const at = (sec: number) => new Date(NOW.getTime() + sec * 1000);

/** 設定フロー(開始→確認)で有効化し、秘密(平文)・コード計算関数・回復コードを返す */
async function enableViaFlow(u: TfUser, now = NOW) {
  const s = await startSetup(u, now);
  const key = base32Decode(s.secret);
  const r = await confirmSetup(u, totp(key, now.getTime()), now);
  if (!r.ok) throw new Error(`setup failed: ${r.reason}`);
  return { secret: s.secret, key, recovery: r.recoveryCodes, code: (t: Date) => totp(key, t.getTime()) };
}

describe("設定フロー(開始→確認)", () => {
  it("確認(正しいTOTP)で初めて有効になる。それまでは未有効で、ログイン時の第二要素にも使えない", async () => {
    const u = who(d.users.uEmp1);
    expect((await getTwoFactorStatus(u, false, NOW)).enabled).toBe(false);
    const s = await startSetup(u, NOW);
    const st = await getTwoFactorStatus(u, false, NOW);
    expect(st).toMatchObject({ enabled: false, pending: true });
    const key = base32Decode(s.secret);
    expect(await verifySecondFactor(u, { code: totp(key, NOW.getTime()) }, "login", NOW)).toMatchObject({ ok: false, reason: "not_enabled" });
    const wrong = await confirmSetup(u, "000000", NOW);
    expect(wrong).toMatchObject({ ok: false, reason: "invalid" });
    expect((await getTwoFactorStatus(u, false, NOW)).enabled).toBe(false);
    const ok = await confirmSetup(u, totp(key, NOW.getTime()), NOW);
    expect(ok.ok).toBe(true);
    const row = await admin.user.findUniqueOrThrow({ where: { id: u.userId } });
    expect(row.twoFactorVersion).toBe(1);
    expect((await getTwoFactorStatus(u, false, NOW)).enabled).toBe(true);
  });

  it("保留は一定時間で期限切れ。確認コードの照合は保留の暗号文で行う", async () => {
    const u = who(d.users.uEmp1);
    const s = await startSetup(u, NOW);
    const r = await confirmSetup(u, totp(base32Decode(s.secret), at(3600).getTime()), at(3600));
    expect(r).toMatchObject({ ok: false, reason: "expired" });
  });

  it("DBには暗号文だけが残り、平文のbase32秘密は保存されない(CHECKでも拒否)", async () => {
    const u = who(d.users.uEmp1);
    const f = await enableViaFlow(u);
    const rows = await admin.$queryRaw<{ encryptedSecret: string; pendingSecret: string | null }[]>`SELECT "encryptedSecret", "pendingSecret" FROM user_two_factor WHERE "userId" = ${u.userId}`;
    expect(rows[0].encryptedSecret).toMatch(/^v1\./);
    expect(rows[0].encryptedSecret).not.toContain(f.secret);
    expect(rows[0].pendingSecret).toBeNull();
    expect(decryptTotpSecret(rows[0].encryptedSecret, 1, u)).toBe(f.secret);
    // 全表をダンプしても平文秘密は出ない
    const dump = JSON.stringify(await admin.$queryRaw`SELECT "userId","encryptedSecret","pendingSecret","secretKeyVersion" FROM user_two_factor`) + JSON.stringify(await admin.$queryRaw`SELECT * FROM audit_logs`);
    expect(dump).not.toContain(f.secret);
    await expect(admin.$executeRaw`UPDATE user_two_factor SET "encryptedSecret" = ${f.secret} WHERE "userId" = ${u.userId}`).rejects.toThrow();
  });

  it("回復コードはhash(salt付き)だけがDBにあり、平文は無い。10個", async () => {
    const u = who(d.users.uEmp1);
    const f = await enableViaFlow(u);
    expect(f.recovery).toHaveLength(10);
    const rows = await admin.$queryRaw<{ salt: string; codeHash: string }[]>`SELECT salt, "codeHash" FROM two_factor_recovery_codes WHERE "userId" = ${u.userId}`;
    expect(rows).toHaveLength(10);
    const dump = JSON.stringify(rows) + JSON.stringify(await admin.$queryRaw`SELECT * FROM audit_logs`);
    for (const c of f.recovery) {
      expect(dump).not.toContain(c);
      expect(dump).not.toContain(c.replace("-", ""));
    }
    expect(new Set(rows.map((r) => r.salt)).size).toBe(10);
  });

  it("有効化・再設定は監査に残り、秘密・コードは監査detailに出ない", async () => {
    const u = who(d.users.uEmp1);
    const f = await enableViaFlow(u);
    await startSetup(u, at(60)); // 再設定の開始
    const logs = await admin.auditLog.findMany({ where: { action: { startsWith: "two_factor" } } });
    const actions = logs.map((l) => l.action);
    expect(actions).toContain("two_factor_setup_started");
    expect(actions).toContain("two_factor_enabled");
    expect(logs.every((l) => l.companyId === d.companyA.id)).toBe(true);
    const text = JSON.stringify(logs);
    expect(text).not.toContain(f.secret);
    for (const c of f.recovery) expect(text).not.toContain(c);
  });
});

describe("検証(TOTP): 時計ずれ・リプレイ・並行", () => {
  it("±1 step は通り、±2 step は通らない", async () => {
    const u = who(d.users.uEmp1);
    const f = await enableViaFlow(u, at(-3600));
    expect(await verifySecondFactor(u, { code: f.code(at(-30)) }, "login", NOW)).toMatchObject({ ok: true });
    expect(await verifySecondFactor(u, { code: f.code(at(60)) }, "login", at(10))).toMatchObject({ ok: false, reason: "invalid" });
    expect(await verifySecondFactor(u, { code: f.code(at(40)) }, "login", at(40))).toMatchObject({ ok: true }); // 次のstepは通る
  });

  it("同じtime stepのコードは再利用できない。古いstepへの巻き戻しも不可", async () => {
    const u = who(d.users.uEmp1);
    const f = await enableViaFlow(u, at(-3600));
    expect(await verifySecondFactor(u, { code: f.code(NOW) }, "login", NOW)).toMatchObject({ ok: true });
    expect(await verifySecondFactor(u, { code: f.code(NOW) }, "login", NOW)).toMatchObject({ ok: false, reason: "invalid" });
    expect(await verifySecondFactor(u, { code: f.code(at(-30)) }, "login", NOW)).toMatchObject({ ok: false, reason: "invalid" });
    expect(await verifySecondFactor(u, { code: f.code(at(30)) }, "login", at(30))).toMatchObject({ ok: true });
  });

  it("同時に同じコードを送っても成功は1回だけ", async () => {
    const u = who(d.users.uEmp1);
    const f = await enableViaFlow(u, at(-3600));
    const code = f.code(NOW);
    const rs = await Promise.all(Array.from({ length: 6 }, () => verifySecondFactor(u, { code }, "login", NOW)));
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
  });

  it("設定直後の確認に使ったstepは、そのままログインには再利用できない", async () => {
    const u = who(d.users.uEmp1);
    const f = await enableViaFlow(u);
    expect(await verifySecondFactor(u, { code: f.code(NOW) }, "login", NOW)).toMatchObject({ ok: false });
  });

  it("コード/回復コードの両方・どちらも無い指定は拒否する", async () => {
    const u = who(d.users.uEmp1);
    const f = await enableViaFlow(u, at(-3600));
    expect(await verifySecondFactor(u, { code: f.code(NOW), recoveryCode: f.recovery[0] }, "login", NOW)).toMatchObject({ ok: false });
    expect(await verifySecondFactor(u, {}, "login", NOW)).toMatchObject({ ok: false });
  });
});

describe("回復コード", () => {
  it("一回限り。使用は監査に残り、残数が減る", async () => {
    const u = who(d.users.uEmp1);
    const f = await enableViaFlow(u);
    const c = f.recovery[3];
    expect(await verifySecondFactor(u, { recoveryCode: c.toLowerCase() }, "login", NOW)).toEqual({ ok: true, method: "recovery" });
    expect(await verifySecondFactor(u, { recoveryCode: c }, "login", NOW)).toMatchObject({ ok: false, reason: "invalid" });
    expect((await getTwoFactorStatus(u, false, NOW)).recoveryRemaining).toBe(9);
    expect(await admin.auditLog.count({ where: { action: "two_factor_recovery_used" } })).toBe(1);
    const log = await admin.auditLog.findFirstOrThrow({ where: { action: "two_factor_recovery_used" } });
    expect(JSON.stringify(log)).not.toContain(c);
  });

  it("同じ回復コードの並行使用は1回だけ成功する", async () => {
    const u = who(d.users.uEmp1);
    const f = await enableViaFlow(u);
    const rs = await Promise.all(Array.from({ length: 5 }, () => verifySecondFactor(u, { recoveryCode: f.recovery[0] }, "login", NOW)));
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
  });

  it("再生成で旧コードは全て失効し、新コードが使える。全失効後は使えない", async () => {
    const u = who(d.users.uEmp1);
    const f = await enableViaFlow(u);
    const r = await regenerateRecoveryCodes(u, NOW);
    if (!r.ok) throw new Error("regen");
    expect(r.recoveryCodes).toHaveLength(10);
    expect(await verifySecondFactor(u, { recoveryCode: f.recovery[0] }, "login", NOW)).toMatchObject({ ok: false });
    expect(await verifySecondFactor(u, { recoveryCode: r.recoveryCodes[0] }, "login", NOW)).toMatchObject({ ok: true });
    expect(await revokeAllRecoveryCodes(u, NOW)).toBe(9);
    expect(await verifySecondFactor(u, { recoveryCode: r.recoveryCodes[1] }, "login", NOW)).toMatchObject({ ok: false });
    const actions = (await admin.auditLog.findMany({ where: { action: { startsWith: "two_factor_recovery" } } })).map((l) => l.action);
    expect(actions).toEqual(expect.arrayContaining(["two_factor_recovery_regenerated", "two_factor_recovery_used", "two_factor_recovery_revoked_all"]));
  });

  it("使用済み・失効済みの回復コードは所有者(管理)でも書き換えられない。hashも変えられない", async () => {
    const u = who(d.users.uEmp1);
    const f = await enableViaFlow(u);
    await verifySecondFactor(u, { recoveryCode: f.recovery[0] }, "login", NOW);
    await expect(admin.$executeRaw`UPDATE two_factor_recovery_codes SET "usedAt" = NULL WHERE "userId" = ${u.userId} AND "usedAt" IS NOT NULL`).rejects.toThrow();
    await expect(admin.$executeRaw`UPDATE two_factor_recovery_codes SET "codeHash" = repeat('a', 64) WHERE "userId" = ${u.userId} AND "usedAt" IS NULL`).rejects.toThrow();
  });
});

describe("試行回数の制限・ロック", () => {
  it("連続失敗で待機に入り、正しいコードでも待機中は通らない。待機が明けると通り、回数がリセットされる", async () => {
    const u = who(d.users.uEmp1);
    const f = await enableViaFlow(u, at(-3600));
    for (let i = 0; i < MAX_ATTEMPTS; i++) expect(await verifySecondFactor(u, { code: "000000" }, "login", NOW)).toMatchObject({ ok: false, reason: "invalid" });
    const locked = await verifySecondFactor(u, { code: f.code(NOW) }, "login", NOW);
    expect(locked).toMatchObject({ ok: false, reason: "locked" });
    expect((locked as { retryAfterSec?: number }).retryAfterSec).toBeGreaterThan(0);
    expect((await getTwoFactorStatus(u, false, NOW)).lockedUntil).not.toBeNull();
    expect(await verifySecondFactor(u, { recoveryCode: "AAAAA-AAAAA" }, "login", NOW)).toMatchObject({ reason: "locked" });
    const later = at(120);
    expect(await verifySecondFactor(u, { code: f.code(later) }, "login", later)).toMatchObject({ ok: true });
    expect(await admin.auditLog.count({ where: { action: "two_factor_locked" } })).toBeGreaterThan(0);
    const row = await admin.$queryRaw<{ failedAttempts: number }[]>`SELECT "failedAttempts" FROM user_two_factor WHERE "userId" = ${u.userId}`;
    expect(row[0].failedAttempts).toBe(0);
  });

  it("並行した推測でも、予約により試行上限を超えて検証されない", async () => {
    const u = who(d.users.uEmp1);
    await enableViaFlow(u, at(-3600));
    const rs = await Promise.all(Array.from({ length: 12 }, () => verifySecondFactor(u, { code: "123456" }, "login", NOW)));
    expect(rs.filter((r) => !r.ok && r.reason === "invalid").length).toBeLessThanOrEqual(MAX_ATTEMPTS);
    expect(rs.filter((r) => !r.ok && r.reason === "locked").length).toBeGreaterThanOrEqual(12 - MAX_ATTEMPTS);
  });

  it("失敗の応答は存在・理由を漏らさない(誤りコードは invalid のみ)", async () => {
    const u = who(d.users.uEmp1);
    await enableViaFlow(u, at(-3600));
    const r = await verifySecondFactor(u, { code: "999999" }, "login", NOW);
    expect(r).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("無効化・再設定とバージョン", () => {
  it("従業員は無効化でき、twoFactorVersion が増えて既存セッションは失効対象になる。秘密・回復コードは消える", async () => {
    const u = who(d.users.uEmp1);
    await enableViaFlow(u);
    const before = await admin.user.findUniqueOrThrow({ where: { id: u.userId } });
    const r = await disableTwoFactor(u, NOW);
    expect(r.status).toBe("ok");
    const after = await admin.user.findUniqueOrThrow({ where: { id: u.userId } });
    expect(after.twoFactorVersion).toBe(before.twoFactorVersion + 1);
    expect(await admin.$queryRaw`SELECT 1 FROM user_two_factor WHERE "userId" = ${u.userId}`).toHaveLength(0);
    expect(await admin.$queryRaw`SELECT 1 FROM two_factor_recovery_codes WHERE "userId" = ${u.userId}`).toHaveLength(0);
    expect(await admin.auditLog.count({ where: { action: "two_factor_disabled" } })).toBe(1);
  });

  it("店長・給与担当は無効化できない(DBが拒否)", async () => {
    for (const x of [d.users.mgr1, d.users.payA]) {
      const u = who(x);
      await enableViaFlow(u);
      expect((await disableTwoFactor(u, NOW)).status).toBe("required_by_role");
      expect((await getTwoFactorStatus(u, true, NOW)).enabled).toBe(true);
    }
  });

  it("再設定の確認で twoFactorVersion が増え、旧秘密のコードは通らず新秘密のコードが通る", async () => {
    const u = who(d.users.payA);
    const f1 = await enableViaFlow(u, at(-3600));
    const v1 = (await admin.user.findUniqueOrThrow({ where: { id: u.userId } })).twoFactorVersion;
    const s2 = await startSetup(u, NOW);
    // 保留中も、現行の秘密で検証できる(再設定を確定するまで旧設定のまま)
    expect(await verifySecondFactor(u, { code: f1.code(NOW) }, "login", NOW)).toMatchObject({ ok: true });
    const key2 = base32Decode(s2.secret);
    const c = await confirmSetup(u, totp(key2, at(30).getTime()), at(30));
    expect(c.ok).toBe(true);
    expect((await admin.user.findUniqueOrThrow({ where: { id: u.userId } })).twoFactorVersion).toBe(v1 + 1);
    expect(await verifySecondFactor(u, { code: f1.code(at(90)) }, "login", at(90))).toMatchObject({ ok: false });
    expect(await verifySecondFactor(u, { code: totp(key2, at(90).getTime()) }, "login", at(90))).toMatchObject({ ok: true });
    // 旧回復コードは失効済み
    expect(await verifySecondFactor(u, { recoveryCode: f1.recovery[0] }, "login", at(120))).toMatchObject({ ok: false });
    expect(await admin.auditLog.count({ where: { action: "two_factor_reset" } })).toBe(1);
  });
});

describe("sessionVersion / twoFactorVersion(セッション失効)", () => {
  const ver = async (id: string) => admin.user.findUniqueOrThrow({ where: { id }, select: { sessionVersion: true, twoFactorVersion: true } });

  it("パスワード変更・無効化(退職)・役割変更で sessionVersion が自動で増える", async () => {
    const id = d.users.uEmp1.id;
    const v0 = (await ver(id)).sessionVersion;
    await admin.user.update({ where: { id }, data: { passwordHash: "x".repeat(60) } });
    expect((await ver(id)).sessionVersion).toBe(v0 + 1);
    await admin.user.update({ where: { id }, data: { isActive: false } });
    expect((await ver(id)).sessionVersion).toBe(v0 + 2);
    await admin.user.update({ where: { id }, data: { name: "改名" } });
    expect((await ver(id)).sessionVersion).toBe(v0 + 2); // 無関係な更新では増えない
  });

  it("バージョンは減らせない", async () => {
    const id = d.users.uEmp1.id;
    await admin.user.update({ where: { id }, data: { sessionVersion: 5, twoFactorVersion: 5 } });
    await expect(admin.user.update({ where: { id }, data: { sessionVersion: 4 } })).rejects.toThrow();
    await expect(admin.user.update({ where: { id }, data: { twoFactorVersion: 4 } })).rejects.toThrow();
  });

  it("アプリ(talmo_app)は自分のバージョンを参照できるが find_user_by_id は別法人の利用者を返さない", async () => {
    const rows = await appPrisma.$queryRaw<{ id: string; sessionVersion: number; twoFactorVersion: number; twoFactorEnabled: boolean }[]>`SELECT * FROM app_auth.find_user_by_id(${d.users.uEmp1.id})`;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sessionVersion: 0, twoFactorVersion: 0, twoFactorEnabled: false });
    await enableViaFlow(who(d.users.uEmp1));
    const again = await appPrisma.$queryRaw<{ twoFactorVersion: number; twoFactorEnabled: boolean }[]>`SELECT * FROM app_auth.find_user_by_id(${d.users.uEmp1.id})`;
    expect(again[0]).toMatchObject({ twoFactorVersion: 1, twoFactorEnabled: true });
  });
});

describe("テナント境界・権限(RLS/最小権限)", () => {
  it("talmo_app は2FAの表を直接読み書きできない(関数経由のみ)", async () => {
    await enableViaFlow(who(d.users.uEmp1));
    const c = await rawClient("app");
    try {
      for (const t of ["user_two_factor", "two_factor_recovery_codes", "break_glass_events"]) {
        await expect(c.query(`SELECT * FROM ${t}`)).rejects.toThrow(/permission denied/);
        await expect(c.query(`DELETE FROM ${t}`)).rejects.toThrow(/permission denied/);
      }
    } finally {
      await c.end();
    }
  });

  it("別の利用者・別法人のコンテキストから他人の2FAを操作できない", async () => {
    const victim = who(d.users.uEmp1);
    const f = await enableViaFlow(victim);
    const attacker = d.users.uEmpB; // 別法人
    const sibling = d.users.uEmp2; // 同法人の別利用者
    for (const ctx of [attacker, sibling]) {
      await expect(
        withTenant(appPrisma, { companyId: ctx.companyId, userId: ctx.id }, (tx) => tx.$queryRaw`SELECT * FROM app_auth.two_factor_status(${victim.userId}, now())`),
      ).rejects.toThrow();
      await expect(
        withTenant(appPrisma, { companyId: ctx.companyId, userId: ctx.id }, (tx) => tx.$queryRaw`SELECT app_auth.two_factor_revoke_recovery(${victim.userId}, now())`),
      ).rejects.toThrow();
      await expect(
        withTenant(appPrisma, { companyId: ctx.companyId, userId: ctx.id }, (tx) => tx.$queryRaw`SELECT * FROM app_auth.two_factor_list_recovery(${victim.userId})`),
      ).rejects.toThrow();
    }
    expect((await getTwoFactorStatus(victim, false, NOW)).recoveryRemaining).toBe(10);
    expect(f.recovery).toHaveLength(10);
  });

  it("コンテキスト無しでは2FA関数は動かない(PUBLICに実行権限なし)", async () => {
    const c = await rawClient("app");
    try {
      await expect(c.query("SELECT * FROM app_auth.two_factor_status($1, now())", [d.users.uEmp1.id])).rejects.toThrow();
    } finally {
      await c.end();
    }
  });

  it("2FA表の法人は利用者の法人と複合FKで一致しなければならない(別法人のIDでは作れない)", async () => {
    await expect(
      admin.$executeRaw`INSERT INTO user_two_factor ("userId", "companyId", "encryptedSecret", "secretKeyVersion", "enabledAt") VALUES (${d.users.uEmp1.id}, ${d.companyB.id}, 'v1.a.b.c', 1, now())`,
    ).rejects.toThrow();
    await expect(
      admin.$executeRaw`INSERT INTO two_factor_recovery_codes (id, "userId", "companyId", generation, salt, "codeHash") VALUES ('x', ${d.users.uEmp1.id}, ${d.companyB.id}, 1, ${"a".repeat(32)}, ${"b".repeat(64)})`,
    ).rejects.toThrow();
  });

  it("2FAの更新はアプリから他の関数を経ずに行えない(two_factor_succeed は talmo_app のみ、batch は不可)", async () => {
    const c = await rawClient("batch");
    try {
      await expect(c.query("SELECT app_auth.two_factor_succeed($1, 1, 'login', now())", [d.users.uEmp1.id])).rejects.toThrow(/permission denied/);
    } finally {
      await c.end();
    }
  });
});

describe("break-glass(DB側の安全条件。詳細は tests/ops/break-glass.test.ts)", () => {
  it("アプリ(talmo_app)は実行できない。承認者未登録では batch でも fail closed で何も変更されない", async () => {
    const c = await rawClient("app");
    try {
      await expect(c.query("SELECT app_auth.break_glass_execute($1,$2,'reset_two_factor','long enough reason','INC-1','op',$3,'2099-01-01T00:00:00.000Z','a','b','c','d')", [d.companyA.id, d.users.payA.id, randomBytes(16).toString("hex")])).rejects.toThrow(/permission denied/);
    } finally {
      await c.end();
    }
    const u = who(d.users.payA);
    await enableViaFlow(u);
    await admin.$executeRaw`DELETE FROM app_private.break_glass_approver`;
    const r = mkRequest({ companyId: d.companyA.id, targetUserId: u.userId });
    const A = makeApprover("approver-a");
    const B = makeApprover("approver-b");
    await expect(execute(sign(r, A, B))).rejects.toThrow();
    expect(await admin.$queryRaw`SELECT 1 FROM user_two_factor WHERE "userId" = ${u.userId}`).toHaveLength(1);
    expect(await admin.$queryRaw`SELECT 1 FROM break_glass_events`).toHaveLength(0);
  });

  it("証跡 break_glass_events は talmo_app/talmo_batch から直接読み書きできない", async () => {
    for (const role of ["app", "batch"] as const) {
      const c = await rawClient(role);
      try {
        await expect(c.query("INSERT INTO break_glass_events (id) VALUES ('x')")).rejects.toThrow(/permission denied/);
        await expect(c.query("SELECT 1 FROM break_glass_events")).rejects.toThrow(/permission denied/);
      } finally {
        await c.end();
      }
    }
  });
});

describe("最小権限(DELETE権限の剥奪)", () => {
  it("talmo_app は勤怠・給与確定・打刻を削除できない。talmo_batch は監査ログを更新できない", async () => {
    const c = await rawClient("app");
    try {
      for (const t of ["payroll_runs", "time_events", "attendance_records", "attendance_closes"]) {
        await expect(c.query(`DELETE FROM ${t}`)).rejects.toThrow(/permission denied/);
      }
    } finally {
      await c.end();
    }
    const b = await rawClient("batch");
    try {
      await expect(b.query(`UPDATE audit_logs SET detail = 'x'`)).rejects.toThrow(/permission denied/);
    } finally {
      await b.end();
    }
  });
});

describe("step の基準", () => {
  it("totpStep は30秒単位", () => {
    expect(totpStep(30_000)).toBe(1);
    expect(totpStep(29_999)).toBe(0);
  });
});
