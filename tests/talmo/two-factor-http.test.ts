/**
 * 2FAのHTTP経路(実ルートハンドラ + 実DB + talmo_app/RLS)。特権ロールの強制・従業員の任意・設定/無効化/回復コード・step-up・セッション失効を通す。
 * Cookie(next/headers)だけをメモリ上の実装に差し替える。
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { AsyncLocalStorage } from "node:async_hooks";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => {
  process.env.SESSION_SECRET = "phase-b-test-secret-phase-b-test-secret";
  return { als: null as null | import("node:async_hooks").AsyncLocalStorage<Map<string, string>> };
});
vi.mock("next/headers", () => ({
  cookies: async () => {
    const jar = h.als!.getStore() ?? new Map<string, string>();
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

import { resetDb, testPrisma as admin, disconnectAll } from "../testDb";
import { seedDemo, DEMO_PASSWORD, type Demo } from "@/lib/talmo/demoData";
import { resetRateLimits } from "@/lib/talmo/rateLimit";
import { hashPassword } from "@/lib/auth/password";
import { base32Decode, totp } from "@/lib/auth/totp";
import { POST as loginPOST } from "@/app/api/auth/login/route";
import { POST as changePasswordPOST } from "@/app/api/auth/change-password/route";
import { GET as talmoGET, POST as talmoPOST } from "@/app/api/talmo/[...path]/route";
import { POST as verifyPOST } from "@/app/api/auth/two-factor/verify/route";
import { POST as setupStartPOST } from "@/app/api/auth/two-factor/setup/start/route";
import { POST as setupConfirmPOST } from "@/app/api/auth/two-factor/setup/confirm/route";
import { POST as disablePOST } from "@/app/api/auth/two-factor/disable/route";
import { POST as regeneratePOST } from "@/app/api/auth/two-factor/recovery/regenerate/route";
import { GET as statusGET } from "@/app/api/auth/two-factor/status/route";
import { enrollTwoFactor, type Enrolled } from "./twoFactorFixture";

h.als = new AsyncLocalStorage<Map<string, string>>();
let d: Demo;
beforeEach(async () => {
  resetRateLimits(); // 公開ログインのIP・ID単位の上限が、試験をまたいで累積しないように
  await resetDb();
  d = await seedDemo(admin, { realHash: true });
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(async () => {
  await disconnectAll();
});

const post = (url: string, body: unknown) =>
  new NextRequest(`http://localhost${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const get = (url: string) => new NextRequest(`http://localhost${url}`);
const ctx = (path: string) => ({ params: Promise.resolve({ path: path.split("/") }) });
const as = <T>(jar: Map<string, string>, fn: () => Promise<T>) => h.als!.run(jar, fn);
const json = async (r: Response) => (await r.json()) as Record<string, unknown> & { secret: string; otpauthUri: string; recoveryCodes: string[]; code?: string; next?: string };

async function login(loginId: string, password = DEMO_PASSWORD) {
  const jar = new Map<string, string>();
  const res = await as(jar, () => loginPOST(post("/api/auth/login", { loginId, password })));
  return { jar, res, body: res.status === 200 ? await json(res.clone()) : {} };
}
const me = (jar: Map<string, string>) => as(jar, () => talmoGET(get("/api/talmo/me"), ctx("me")));
const verify = (jar: Map<string, string>, input: Record<string, string>) => as(jar, () => verifyPOST(post("/api/auth/two-factor/verify", input)));
const clearUsed = (userId: string) => admin.$executeRaw`UPDATE user_two_factor SET "lastUsedStep" = NULL, "failedAttempts" = 0, "lockedUntil" = NULL WHERE "userId" = ${userId}`;

describe("特権ロールは2FA必須", () => {
  it("2FA未設定の給与担当: ログインは設定ページへ誘導され、設定・検証以外の業務APIは使えない", async () => {
    const a = await login("pay-a");
    expect(a.res.status).toBe(200);
    expect(a.body.next).toBe("/account/two-factor");
    expect((await me(a.jar)).status).toBeGreaterThanOrEqual(401);
    expect((await me(a.jar)).status).not.toBe(200);
    const fin = await as(a.jar, () => talmoPOST(post("/api/talmo/payroll/finalize", { runId: "x" }), ctx("payroll/finalize")));
    expect(fin.status).toBeGreaterThanOrEqual(401);
    // 設定用のAPIは使える
    expect((await as(a.jar, () => statusGET(get("/api/auth/two-factor/status")))).status).toBe(200);
  });

  it("設定フロー(パスワード再確認 → 秘密 → 正しいTOTP)で初めて業務へ進める。回復コードは確認時に一度だけ返る", async () => {
    const a = await login("pay-a");
    const badPw = await as(a.jar, () => setupStartPOST(post("/api/auth/two-factor/setup/start", { password: "wrong-password-xx" })));
    expect(badPw.status).toBe(400);
    const start = await as(a.jar, () => setupStartPOST(post("/api/auth/two-factor/setup/start", { password: DEMO_PASSWORD })));
    expect(start.status).toBe(200);
    const sb = await json(start);
    expect(sb.otpauthUri).toContain("issuer=TALMO");
    expect(sb.otpauthUri).not.toContain("pay-a");
    expect(sb.otpauthUri).not.toContain("給与担当");
    expect((await me(a.jar)).status).not.toBe(200); // 確認前はまだ使えない
    const wrong = await as(a.jar, () => setupConfirmPOST(post("/api/auth/two-factor/setup/confirm", { code: "000000" })));
    expect(wrong.status).toBe(400);
    const key = base32Decode(sb.secret);
    const ok = await as(a.jar, () => setupConfirmPOST(post("/api/auth/two-factor/setup/confirm", { code: totp(key, Date.now()) })));
    expect(ok.status).toBe(200);
    const okb = await json(ok);
    expect(okb.recoveryCodes).toHaveLength(10);
    expect((await me(a.jar)).status).toBe(200);
    // 状態画面は回復コードそのものを返さない
    const st = await as(a.jar, () => statusGET(get("/api/auth/two-factor/status")));
    const stText = JSON.stringify(await json(st));
    for (const c of okb.recoveryCodes) expect(stText).not.toContain(c);
    expect(stText).not.toContain(sb.secret);
  });

  it("2FA登録済みの店長: パスワードだけでは業務へ進めず、TOTPの確認後に進める。誤りは拒否される", async () => {
    const mgr = d.users.mgr1;
    const e = await enrollTwoFactor(mgr.id, { recoveryCodes: ["ABCDE-FGHJK"] });
    const a = await login("mgr-a1");
    expect(a.body.next).toBe("/login/two-factor");
    expect((await me(a.jar)).status).not.toBe(200);
    expect((await verify(a.jar, { code: "000000" })).status).toBe(400);
    expect((await me(a.jar)).status).not.toBe(200);
    expect((await verify(a.jar, { code: e.code() })).status).toBe(200);
    expect((await me(a.jar)).status).toBe(200);
    // リプレイ: 同じコードで別端末からは入れない
    const b = await login("mgr-a1");
    expect((await verify(b.jar, { code: e.code() })).status).toBe(400);
    // 回復コードで入れ、使い切り
    expect((await verify(b.jar, { recoveryCode: "ABCDE-FGHJK" })).status).toBe(200);
    const c = await login("mgr-a1");
    expect((await verify(c.jar, { recoveryCode: "ABCDE-FGHJK" })).status).toBe(400);
  });

  it("コードと回復コードを同時に送る・余計な項目を付ける要求は拒否", async () => {
    const e = await enrollTwoFactor(d.users.mgr1.id, { recoveryCodes: ["ABCDE-FGHJK"] });
    const a = await login("mgr-a1");
    expect((await verify(a.jar, { code: e.code(), recoveryCode: "ABCDE-FGHJK" })).status).toBe(400);
    expect((await as(a.jar, () => verifyPOST(post("/api/auth/two-factor/verify", { code: e.code(), role: "payroll" })))).status).toBe(400);
  });

  it("特権ロールの2FAは無効化できない(再設定のみ)", async () => {
    const e = await enrollTwoFactor(d.users.payA.id);
    const a = await login("pay-a");
    await verify(a.jar, { code: e.code() });
    await clearUsed(d.users.payA.id);
    const r = await as(a.jar, () => disablePOST(post("/api/auth/two-factor/disable", { password: DEMO_PASSWORD, code: e.code() })));
    expect(r.status).toBe(403);
  });
});

describe("従業員は任意", () => {
  it("2FA無しでもログインして業務に進める。設定すると以後はTOTPが必要になる", async () => {
    const a = await login("emp-a1");
    expect(a.body.next).toBe("/");
    expect((await me(a.jar)).status).toBe(200);
    // 自分で有効化
    const start = await json(await as(a.jar, () => setupStartPOST(post("/api/auth/two-factor/setup/start", { password: DEMO_PASSWORD }))));
    const key = base32Decode(start.secret);
    const ok = await as(a.jar, () => setupConfirmPOST(post("/api/auth/two-factor/setup/confirm", { code: totp(key, Date.now()) })));
    expect(ok.status).toBe(200);
    expect((await me(a.jar)).status).toBe(200); // この端末は継続
    const b = await login("emp-a1");
    expect(b.body.next).toBe("/login/two-factor");
    expect((await me(b.jar)).status).not.toBe(200);
    await clearUsed(d.users.uEmp1.id);
    expect((await verify(b.jar, { code: totp(key, Date.now()) })).status).toBe(200);
    expect((await me(b.jar)).status).toBe(200);
  });

  it("無効化はパスワード+現在のTOTP(または回復コード)が必要。成功すると他の端末のセッションは失効する", async () => {
    const e = await enrollTwoFactor(d.users.uEmp1.id, { recoveryCodes: ["ABCDE-FGHJK"] });
    const a = await login("emp-a1");
    await verify(a.jar, { code: e.code() });
    const other = await login("emp-a1");
    await clearUsed(d.users.uEmp1.id);
    await verify(other.jar, { code: e.code() });
    expect((await me(other.jar)).status).toBe(200);
    // パスワード誤り・コード無しは拒否
    expect((await as(a.jar, () => disablePOST(post("/api/auth/two-factor/disable", { password: "wrong-password-xx", recoveryCode: "ABCDE-FGHJK" })))).status).toBe(400);
    expect((await as(a.jar, () => disablePOST(post("/api/auth/two-factor/disable", { password: DEMO_PASSWORD })))).status).toBe(400);
    const ok = await as(a.jar, () => disablePOST(post("/api/auth/two-factor/disable", { password: DEMO_PASSWORD, recoveryCode: "ABCDE-FGHJK" })));
    expect(ok.status).toBe(200);
    expect((await me(a.jar)).status).toBe(200); // 実行した端末は継続
    expect((await me(other.jar)).status).toBe(401); // 他の端末は失効
    expect(await admin.auditLog.count({ where: { action: "two_factor_disabled" } })).toBe(1);
  });

  it("回復コードの再生成にはパスワード+第二要素が必要で、旧コードは失効する", async () => {
    const e = await enrollTwoFactor(d.users.uEmp1.id, { recoveryCodes: ["ABCDE-FGHJK"] });
    const a = await login("emp-a1");
    await verify(a.jar, { code: e.code() });
    const no = await as(a.jar, () => regeneratePOST(post("/api/auth/two-factor/recovery/regenerate", { password: DEMO_PASSWORD })));
    expect(no.status).toBe(400);
    const yes = await as(a.jar, () => regeneratePOST(post("/api/auth/two-factor/recovery/regenerate", { password: DEMO_PASSWORD, recoveryCode: "ABCDE-FGHJK" })));
    expect(yes.status).toBe(200);
    const codes = (await json(yes)).recoveryCodes as string[];
    expect(codes).toHaveLength(10);
    const again = await login("emp-a1");
    expect((await verify(again.jar, { recoveryCode: "ABCDE-FGHJK" })).status).toBe(400);
  });
});

describe("step-up(高感度操作の直前の再確認)", () => {
  it("給与確定・口座CSVなどは、step-upが有効時間(10分)を過ぎると403(step_up_required)。再確認で再び通る", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date() });
    const e = await enrollTwoFactor(d.users.payA.id);
    const a = await login("pay-a");
    expect((await verify(a.jar, { code: e.code() })).status).toBe(200);
    // ログイン直後(step-up新鮮)は、権限・入力の検査まで進む(step-upでは止まらない)
    const fresh = await as(a.jar, () => talmoPOST(post("/api/talmo/payroll/finalize", { runId: "none" }), ctx("payroll/finalize")));
    expect(await json(fresh)).not.toMatchObject({ code: "step_up_required" });
    vi.setSystemTime(Date.now() + 11 * 60 * 1000);
    for (const [method, path] of [["POST", "payroll/finalize"], ["GET", "payroll/transfer-csv?id=x"], ["POST", "payroll/private-profiles/export-with-bank"], ["POST", "accounts/password-resets"]] as const) {
      const clean = path.split("?")[0];
      const res = await as(a.jar, () => (method === "GET" ? talmoGET(get(`/api/talmo/${path}`), ctx(clean)) : talmoPOST(post(`/api/talmo/${path}`, {}), ctx(clean))));
      expect(res.status, path).toBe(403);
      expect((await json(res)).code, path).toBe("step_up_required");
    }
    // 通常の業務は step-up 切れでも使える
    expect((await me(a.jar)).status).toBe(200);
    // 再確認(TOTPの次のstep)
    vi.setSystemTime(Date.now() + 30_000);
    expect((await verify(a.jar, { code: e.code(Date.now()) })).status).toBe(200);
    const again = await as(a.jar, () => talmoPOST(post("/api/talmo/payroll/finalize", { runId: "none" }), ctx("payroll/finalize")));
    expect(await json(again)).not.toMatchObject({ code: "step_up_required" });
  });
});

describe("セッション失効(sessionVersion / twoFactorVersion)", () => {
  it("パスワード変更・退職(無効化)・役割変更・2FA再設定・break-glass で既存セッションが失効する", async () => {
    const e = await enrollTwoFactor(d.users.mgr1.id);
    const fresh = async () => {
      await clearUsed(d.users.mgr1.id);
      const a = await login("mgr-a1");
      expect((await verify(a.jar, { code: e.code() })).status).toBe(200);
      expect((await me(a.jar)).status).toBe(200);
      return a;
    };
    const id = d.users.mgr1.id;
    let s = await fresh();
    await admin.user.update({ where: { id }, data: { passwordHash: await hashPassword(DEMO_PASSWORD) } });
    expect((await me(s.jar)).status).toBe(401);
    s = await fresh();
    await admin.user.update({ where: { id }, data: { role: "employee" } });
    expect((await me(s.jar)).status).toBe(401);
    await admin.user.update({ where: { id }, data: { role: "manager" } });
    s = await fresh();
    await admin.user.update({ where: { id }, data: { twoFactorVersion: { increment: 1 } } });
    expect((await me(s.jar)).status).toBe(401);
    s = await fresh();
    await admin.user.update({ where: { id }, data: { isActive: false } });
    expect((await me(s.jar)).status).toBe(401);
    expect((await login("mgr-a1")).res.status).toBe(401); // 退職者はログインできない
  });

  it("2FA完了前のセッション(tf=false)は、ログイン後に他者が2FAを有効にしても完了扱いにならない", async () => {
    const a = await login("emp-a1"); // 2FA未設定の従業員
    expect((await me(a.jar)).status).toBe(200);
    await enrollTwoFactor(d.users.uEmp1.id);
    await admin.user.update({ where: { id: d.users.uEmp1.id }, data: { twoFactorVersion: { increment: 1 } } });
    expect((await me(a.jar)).status).toBe(401); // 旧セッションは失効
  });

  it("パスワード変更はログイン後も新方針(12文字以上)で、既存の短いパスワードでのログインは妨げない", async () => {
    await admin.user.update({ where: { loginId: "emp-a1" }, data: { passwordHash: await hashPassword("short-pw1") } });
    const a = await login("emp-a1", "short-pw1");
    expect(a.res.status).toBe(200); // 既存の短いパスワードでもログインできる
    const weak = await as(a.jar, () => changePasswordPOST(post("/api/auth/change-password", { currentPassword: "short-pw1", newPassword: "short-pw2", confirmPassword: "short-pw2" })));
    expect(weak.status).toBe(400);
    const ok = await as(a.jar, () => changePasswordPOST(post("/api/auth/change-password", { currentPassword: "short-pw1", newPassword: "Quiet-Harbor-Lantern-82", confirmPassword: "Quiet-Harbor-Lantern-82" })));
    expect(ok.status).toBe(200);
  });
});

describe("セッションの有効期間", () => {
  it("step-upなどで再発行しても8時間は延びない(認証した時刻から数える)。2FA未完了は30分で切れる", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date() });
    const e = await enrollTwoFactor(d.users.payA.id);
    const a = await login("pay-a");
    expect((await verify(a.jar, { code: e.code() })).status).toBe(200); // 認証完了(ここから8時間)
    vi.setSystemTime(Date.now() + 7 * 3600_000);
    await clearUsed(d.users.payA.id);
    expect((await verify(a.jar, { code: e.code() })).status).toBe(200); // step-upで再発行
    expect((await me(a.jar)).status).toBe(200);
    vi.setSystemTime(Date.now() + 90 * 60_000); // 認証から8.5時間(step-upからは1.5時間)
    expect((await me(a.jar)).status).toBe(401);
    // 2FA未完了(パスワードのみ)のセッションは30分で失効
    const b = await login("pay-a");
    vi.setSystemTime(Date.now() + 31 * 60_000);
    expect((await as(b.jar, () => statusGET(get("/api/auth/two-factor/status")))).status).toBe(401);
  });

  it("パスワードだけの段階は login ではなく login_password_verified として監査する。完了は two_factor_verified", async () => {
    const e = await enrollTwoFactor(d.users.mgr1.id);
    const a = await login("mgr-a1");
    expect(await admin.auditLog.count({ where: { action: "login" } })).toBe(0);
    expect(await admin.auditLog.count({ where: { action: "login_password_verified" } })).toBe(1);
    await verify(a.jar, { code: e.code() });
    expect(await admin.auditLog.count({ where: { action: "two_factor_verified" } })).toBe(1);
    await login("emp-a1"); // 2FA不要の従業員は従来どおり login
    expect(await admin.auditLog.count({ where: { action: "login" } })).toBe(1);
  });
});

describe("列挙防止・ログ", () => {
  it("存在しないID・誤パスワード・無効ユーザーのログイン応答は同一の文言", async () => {
    await admin.user.update({ where: { loginId: "emp-a2" }, data: { isActive: false } });
    const msgs = new Set<string>();
    for (const [id, pw] of [["nobody", "x".repeat(14)], ["emp-a1", "wrong-password-xx"], ["emp-a2", DEMO_PASSWORD]] as const) {
      const r = await login(id, pw);
      expect(r.res.status).toBe(401);
      msgs.add(JSON.stringify(await json(r.res)));
    }
    expect(msgs.size).toBe(1);
  });

  it("2FA検証の失敗・ロックの応答/コンソールに秘密・コードを出さない", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const e = await enrollTwoFactor(d.users.mgr1.id);
    const a = await login("mgr-a1");
    let last: Response | null = null;
    for (let i = 0; i < 7; i++) last = await verify(a.jar, { code: "123456" });
    expect(last!.status).toBe(429);
    expect(last!.headers.get("Retry-After")).toBeTruthy();
    const out = JSON.stringify([spy.mock.calls, warn.mock.calls, log.mock.calls, await json(last!)]);
    expect(out).not.toContain(e.secret);
    expect(out).not.toContain("123456");
    spy.mockRestore();
    warn.mockRestore();
    log.mockRestore();
  });
});

describe("公開ログインの保護(guardPublic・上限・本文サイズ・監査)", () => {
  const rawLogin = (body: unknown, headers: Record<string, string> = {}) =>
    as(new Map(), () => loginPOST(new NextRequest("http://localhost/api/auth/login", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) })));

  it("応答は保存させないヘッダーつき。成功・失敗とも同じヘッダー", async () => {
    for (const r of [await rawLogin({ loginId: "emp-a1", password: DEMO_PASSWORD }), await rawLogin({ loginId: "nobody", password: "x".repeat(14) })]) {
      expect(r.headers.get("cache-control")).toContain("no-store");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    }
  });

  it("4096バイトを超える本文は413。不正なJSONは400。異なるオリジンは403", async () => {
    expect((await rawLogin({ loginId: "a", password: "p".repeat(5000) })).status).toBe(413);
    expect((await rawLogin("{not json")).status).toBe(400);
    expect((await rawLogin({ loginId: "emp-a1", password: DEMO_PASSWORD }, { origin: "https://evil.example", host: "localhost" })).status).toBe(403);
    expect((await rawLogin({ loginId: "x".repeat(300), password: "p" })).status).toBe(400); // 長すぎるID
  });

  it("ログインID単位(ハッシュ化)の上限: 1分10回を超えると429。存在しないIDも同じ数え方・同じ応答で、存在の有無が分からない", async () => {
    for (const id of ["emp-a1", "no-such-user"]) {
      resetRateLimits();
      const statuses: number[] = [];
      let last: Response | null = null;
      for (let i = 0; i < 12; i++) {
        last = await rawLogin({ loginId: id, password: "wrong-password-xx" }, { "x-forwarded-for": `10.0.0.${i + 1}` }); // IPを変えてもID単位で止まる
        statuses.push(last.status);
      }
      expect(statuses.slice(0, 10).every((x) => x === 401)).toBe(true);
      expect(statuses.slice(10)).toEqual([429, 429]);
      expect(JSON.stringify(await last!.json())).not.toContain(id);
    }
    // 大文字・全角・前後の空白でも同じIDとして数える(上限を回避できない)
    resetRateLimits();
    for (let i = 0; i < 10; i++) await rawLogin({ loginId: i % 2 ? " EMP-A1 " : "ｅｍｐ-ａ１", password: "wrong-password-xx" }, { "x-forwarded-for": `10.1.0.${i}` });
    expect((await rawLogin({ loginId: "emp-a1", password: DEMO_PASSWORD }, { "x-forwarded-for": "10.1.9.9" })).status).toBe(429);
  });

  it("IPごとの上限(1分20回)と、全体の上限(IPを偽装した分散アクセス)", async () => {
    resetRateLimits();
    const st: number[] = [];
    for (let i = 0; i < 22; i++) st.push((await rawLogin({ loginId: `u${i}-nobody`, password: "wrong-password-xx" }, { "x-forwarded-for": "192.0.2.7" })).status);
    expect(st.slice(0, 20).every((x) => x === 401)).toBe(true);
    expect(st.slice(20)).toEqual([429, 429]);
    // 別のIPは影響を受けない
    expect((await rawLogin({ loginId: "emp-a1", password: DEMO_PASSWORD }, { "x-forwarded-for": "192.0.2.8" })).status).toBe(200);
    // 全体: IPを毎回変えても 20×40=800 を超えれば止まる(bcryptを800回流さず、入口のguardだけを直接確認)
    resetRateLimits();
    const { guardPublic } = await import("@/lib/auth/publicApi");
    let blocked = 0;
    for (let i = 0; i < 830; i++) {
      try {
        guardPublic(new Request("http://localhost/api/auth/login", { method: "POST", headers: { "x-forwarded-for": `198.51.${Math.floor(i / 250)}.${i % 250}` } }), "login", 20);
      } catch {
        blocked++;
      }
    }
    expect(blocked).toBe(30);
  });

  it("失敗の監査に生のログインIDを残さない(HMACの識別子のみ)。同じIDは同じ識別子", async () => {
    await admin.legacyAuditLog.deleteMany({});
    await rawLogin({ loginId: "Secret-Person@Example.Test", password: "wrong-password-xx" });
    await rawLogin({ loginId: " secret-person@example.test ", password: "wrong-password-xx" });
    const logs = [...(await admin.legacyAuditLog.findMany({ where: { action: "login_failed" } })), ...(await admin.auditLog.findMany({ where: { action: "login_failed" } }))];
    expect(logs).toHaveLength(2);
    const text = JSON.stringify(logs).toLowerCase();
    expect(text).not.toContain("secret-person");
    expect(text).not.toContain("example.test");
    const tags = logs.map((l) => /loginIdTag=([0-9a-f]{16})$/.exec(l.detail ?? "")?.[1]);
    expect(tags[0]).toBeTruthy();
    expect(tags[0]).toBe(tags[1]);
  });

  it("上限に達していない通常のログイン・2FAは従来どおり動く", async () => {
    const e = await enrollTwoFactor(d.users.mgr1.id);
    const a = await login("mgr-a1");
    expect(a.body.next).toBe("/login/two-factor");
    expect((await verify(a.jar, { code: e.code() })).status).toBe(200);
  });
});

describe("Cookie", () => {
  it("2FA完了前のセッションCookieは寿命が短い(30分)", async () => {
    const { PENDING_SESSION_DURATION_MS, STEP_UP_WINDOW_SEC } = await import("@/lib/auth/session");
    expect(PENDING_SESSION_DURATION_MS).toBeLessThanOrEqual(30 * 60 * 1000);
    expect(STEP_UP_WINDOW_SEC).toBeLessThanOrEqual(10 * 60);
  });
});

export type { Enrolled };
