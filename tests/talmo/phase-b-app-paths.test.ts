/**
 * 商用共用基盤 Phase B: 実際のルートハンドラ(ログイン・セッション検証・TALMO API・パスワード変更・監査)を、
 * アプリ通常ロール(talmo_app)+ RLS で通す試験。Cookie(next/headers)だけをメモリ上の実装に差し替える。
 * URL・query・bodyの法人IDが権限に使われないこと、旧管理者とTALMO利用者が同じログイン画面で別の経路に入ることを確認する。
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { AsyncLocalStorage } from "node:async_hooks";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => {
  process.env.SESSION_SECRET = "phase-b-test-secret-phase-b-test-secret";
  return { als: null as null | import("node:async_hooks").AsyncLocalStorage<Map<string, string>>, fallback: new Map<string, string>() };
});
vi.mock("next/headers", () => ({
  cookies: async () => {
    const jar = h.als?.getStore() ?? h.fallback;
    return {
      get: (n: string) => (jar.has(n) ? { value: jar.get(n)! } : undefined),
      set: (n: string, v: string) => void jar.set(n, v),
      delete: (n: string) => void jar.delete(n),
    };
  },
}));
vi.mock("@/lib/db", async () => {
  const { appPrisma } = await import("../testDb");
  return { prisma: appPrisma };
});

import { appPrisma, resetDb, testPrisma as admin, disconnectAll } from "../testDb";
import { seedDemo, DEMO_PASSWORD, type Demo } from "@/lib/talmo/demoData";
import { POST as loginPOST } from "@/app/api/auth/login/route";
import { POST as logoutPOST } from "@/app/api/auth/logout/route";
import { POST as changePasswordPOST } from "@/app/api/auth/change-password/route";
import { GET as talmoGET, POST as talmoPOST } from "@/app/api/talmo/[...path]/route";
import { GET as employeesGET } from "@/app/api/employees/route";
import { resetRateLimits } from "@/lib/talmo/rateLimit";
import { hashPassword } from "@/lib/auth/password";
import { POST as verifyPOST } from "@/app/api/auth/two-factor/verify/route";
import { enrollPrivileged, type Enrolled } from "./twoFactorFixture";

h.als = new AsyncLocalStorage<Map<string, string>>();

let d: Demo;
let tf: Map<string, Enrolled>;
beforeEach(async () => {
  resetRateLimits(); // 公開ログインのIP・ID単位の上限が、試験をまたいで累積しないように
  await resetDb();
  h.fallback.clear();
  d = await seedDemo(admin, { realHash: true });
  tf = await enrollPrivileged(); // 店長・給与担当は2FA必須(本番と同じ挙動で通す)
  await admin.legacyUser.create({ data: { loginId: "legacy-admin", name: "旧管理者(試験)", passwordHash: await hashPassword(DEMO_PASSWORD), role: "admin" } });
  await admin.legacyEmployee.create({ data: { name: "旧従業員", nameNormalized: "旧従業員", employeeNumber: "L-001" } });
});
afterAll(async () => {
  await disconnectAll();
});

const post = (url: string, body: unknown) =>
  new NextRequest(`http://localhost${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const get = (url: string) => new NextRequest(`http://localhost${url}`);
const ctx = (path: string) => ({ params: Promise.resolve({ path: path.split("/") }) });

/** 利用者ごとのCookie入れを持ち、その中でハンドラを動かす */
async function login(loginId: string, password = DEMO_PASSWORD) {
  const jar = new Map<string, string>();
  const res = await h.als!.run(jar, () => loginPOST(post("/api/auth/login", { loginId, password })));
  // 2FAが必要な利用者は、第二要素の確認(TOTP)まで済ませて初めて業務へ進める
  if (res.status === 200 && ((await res.clone().json()) as { next?: string }).next === "/login/two-factor") {
    const row = await admin.user.findUnique({ where: { loginId }, select: { id: true } });
    const enrolled = row ? tf.get(row.id) : undefined;
    // 同じ時間枠のコードは再利用できない(リプレイ防止)ので、試験では繰り返しのログインのために使用済み枠を戻す
    if (row) await admin.$executeRaw`UPDATE user_two_factor SET "lastUsedStep" = NULL WHERE "userId" = ${row.id}`;
    const v = await h.als!.run(jar, () => verifyPOST(post("/api/auth/two-factor/verify", { code: enrolled!.code() })));
    if (v.status !== 200) throw new Error(`2FAの確認に失敗: ${v.status}`);
  }
  return { jar, res };
}
const as = <T>(jar: Map<string, string>, fn: () => Promise<T>) => h.als!.run(jar, fn);
const body = async (r: Response) => (await r.json()) as Record<string, unknown> & unknown[];

describe("ログイン: 同じ画面でTALMO利用者と旧管理者が別の経路に入る", () => {
  it("TALMOの利用者(法人あり)はDBの認証用関数で引かれ、法人の監査ログに login が残る。旧管理者はlegacyの監査ログに残る", async () => {
    const a = await login("pay-a");
    expect(a.res.status).toBe(200);
    const b = await login("pay-b");
    expect(b.res.status).toBe(200);
    const legacy = await login("legacy-admin");
    expect(legacy.res.status).toBe(200);
    // 2FA必須の給与担当は、パスワード確認の段階を login_password_verified として残す(完了は two_factor_verified)。どちらも利用者の法人の監査ログに入る
    const logsA = await admin.auditLog.findMany({ where: { action: { in: ["login", "login_password_verified"] } } });
    expect(logsA.map((l) => [l.companyId, l.userId]).sort()).toEqual(
      [[d.companyA.id, d.users.payA.id], [d.companyB.id, d.users.payB.id]].sort()
    );
    const legacyLogs = await admin.legacyAuditLog.findMany({ where: { action: "login" } });
    expect(legacyLogs).toHaveLength(1);
  });

  it("パスワード違い・存在しないID・無効な利用者は同じ401。失敗の記録は法人の監査ログに入らない(利用者が確定しないため legacy 側)", async () => {
    const r1 = await login("pay-a", "wrong-password-xx");
    const r2 = await login("no-such-user", "wrong-password-xx");
    await admin.user.update({ where: { id: d.users.payB.id }, data: { isActive: false } });
    const r3 = await login("pay-b");
    for (const r of [r1, r2, r3]) {
      expect(r.res.status).toBe(401);
      expect((await body(r.res)).error).toBe("ログインIDまたはパスワードが正しくありません");
    }
    expect(await admin.auditLog.count({ where: { action: "login_failed" } })).toBe(0);
    expect(await admin.legacyAuditLog.count({ where: { action: "login_failed" } })).toBe(3);
  });
});

describe("TALMO API(実ルート): 法人はセッションの利用者からDBが決める。URL・bodyの法人IDは使われない", () => {
  it("法人Aの給与担当が companyId=法人B をURL・bodyに入れても、法人Aの結果しか返らず、書込みも法人Aに入る", async () => {
    const a = await login("pay-a");
    const setup = await as(a.jar, () => talmoGET(get(`/api/talmo/payroll/setup?month=2026-12&companyId=${d.companyB.id}`), ctx("payroll/setup")));
    expect(setup.status).toBe(200);
    const names = ((await body(setup)) as unknown as { name: string }[]).map((e) => e.name);
    expect(names).toEqual(expect.arrayContaining(["試験 一郎"]));
    expect(names).not.toContain("別法人 花子");

    const res = await as(a.jar, () =>
      talmoPOST(post(`/api/talmo/payroll/holiday?companyId=${d.companyB.id}`, { date: "2026-12-29", kind: "legal", companyId: d.companyB.id }), ctx("payroll/holiday"))
    );
    expect(res.status).toBe(200);
    const rows = await admin.holidayDate.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0].companyId).toBe(d.companyA.id);
    expect(rows[0].createdById).toBe(d.users.payA.id);
  });

  it("2法人の利用者が同時にリクエストしても、それぞれ自法人の結果だけが返る(Cookieが別・DB接続も別)", async () => {
    const a = await login("pay-a");
    const b = await login("pay-b");
    const results = await Promise.all(
      Array.from({ length: 16 }, async (_, i) => {
        const mine = i % 2 === 0 ? a : b;
        const r = await as(mine.jar, () => talmoGET(get("/api/talmo/me"), ctx("me")));
        return { who: i % 2 === 0 ? "A" : "B", data: await body(r) };
      })
    );
    for (const r of results) {
      expect(r.data.companyName, r.who).toBe(r.who === "A" ? "架空商事(試験用)" : "架空フーズ(試験用)");
    }
  });

  it("権限の無い役割・無効化された利用者・未ログインは拒否される", async () => {
    const emp = await login("emp-a1");
    const denied = await as(emp.jar, () => talmoGET(get("/api/talmo/payroll/setup?month=2026-12"), ctx("payroll/setup")));
    expect(denied.status).toBe(403);
    const anon = await as(new Map(), () => talmoGET(get("/api/talmo/me"), ctx("me")));
    expect(anon.status).toBe(401);
    await admin.user.update({ where: { id: d.users.uEmp1.id }, data: { isActive: false } });
    const off = await as(emp.jar, () => talmoGET(get("/api/talmo/me"), ctx("me")));
    expect(off.status).toBe(401);
  });

  it("旧管理者のセッションではTALMO APIに入れず、TALMO利用者のセッションでは旧管理APIに入れない", async () => {
    const legacy = await login("legacy-admin");
    const viaTalmo = await as(legacy.jar, () => talmoGET(get("/api/talmo/me"), ctx("me")));
    expect([401, 403]).toContain(viaTalmo.status);
    const a = await login("pay-a");
    const viaLegacy = await as(a.jar, () => employeesGET(get("/api/employees")));
    expect(viaLegacy.status).toBe(403);
    // 旧管理者が見える従業員は legacy だけ(TALMO法人の従業員は返らない)
    const list = await as(legacy.jar, () => employeesGET(get("/api/employees")));
    expect(list.status).toBe(200);
    const text = JSON.stringify(await body(list));
    expect(text).toContain("旧従業員");
    expect(text).not.toMatch(/試験 |別法人/);
  });
});

describe("パスワード変更・ログアウト(TALMO利用者)", () => {
  it("TALMO利用者は自法人のコンテキストでパスワードを変更でき、監査は自法人に残る。旧セッションは失効する", async () => {
    const a = await login("pay-a");
    const oldToken = a.jar.get("mor_session");
    expect(oldToken).toBeTruthy();
    expect((await as(new Map([["mor_session", oldToken!]]), () => talmoGET(get("/api/talmo/me"), ctx("me")))).status).toBe(200); // 変更前は有効
    const newPassword = "Quiet-Harbor-Lantern-82";
    const res = await as(a.jar, () => changePasswordPOST(post("/api/auth/change-password", { currentPassword: DEMO_PASSWORD, newPassword, confirmPassword: newPassword })));
    expect(res.status).toBe(200);
    const log = await admin.auditLog.findFirstOrThrow({ where: { action: "password_change" } });
    expect(log.companyId).toBe(d.companyA.id);
    // 資格情報が変わったので、以前のCookieではTALMO APIに入れない
    const after = await as(new Map([["mor_session", oldToken!]]), () => talmoGET(get("/api/talmo/me"), ctx("me")));
    expect(after.status).toBe(401);
    expect((await login("pay-a")).res.status).toBe(401);
    expect((await login("pay-a", newPassword)).res.status).toBe(200);
    // 他法人のパスワードは変わっていない
    expect((await login("pay-b")).res.status).toBe(200);
  });

  it("ログアウトの監査は利用者の法人に残る", async () => {
    const b = await login("pay-b");
    await as(b.jar, () => logoutPOST());
    const log = await admin.auditLog.findFirstOrThrow({ where: { action: "logout" } });
    expect(log.companyId).toBe(d.companyB.id);
    expect(await appPrisma.legacyAuditLog.count({ where: { action: "logout" } })).toBe(0);
  });
});
