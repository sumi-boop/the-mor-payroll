import { beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { decryptSession, encryptSession, SESSION_COOKIE_NAME, type SessionPayload } from "@/lib/auth/session";
import { PERSONAL_ROUTES, isPersonalRoute } from "@/lib/talmo/personalScope";
import { ROUTES } from "@/lib/talmo/api";
import { proxy } from "@/proxy";

beforeAll(() => {
  process.env.SESSION_SECRET = "unit-test-session-secret-0123456789";
});

const now = () => Math.floor(Date.now() / 1000);
const base = (over: Partial<SessionPayload> = {}): SessionPayload => ({
  userId: "u1", loginId: "mgr", name: "店長", role: "manager", credentialVersion: "fp", sessionVersion: 1, twoFactorVersion: 1,
  tf: true, stepUpAt: null, authAt: now(), ...over,
});
const sign = (p: Record<string, unknown>) => encryptSession(p as unknown as SessionPayload, new Date(Date.now() + 3600_000));

describe("個人セッションの署名済みクレーム", () => {
  it("scope=personal は往復し、実際の役割(店長)を保持する", async () => {
    const s = await decryptSession(await sign(base({ scope: "personal", tf: false })));
    expect(s?.scope).toBe("personal");
    expect(s?.role).toBe("manager");
    expect(s?.tf).toBe(false);
  });
  it("通常の店長セッション(tf=true)は scope なしのまま tf=true を保持する", async () => {
    const s = await decryptSession(await sign(base()));
    expect(s?.tf).toBe(true);
    expect(s?.scope).toBeUndefined();
  });
  it("通常のセッションには scope が付かない", async () => {
    expect((await decryptSession(await sign(base())))?.scope).toBeUndefined();
  });
  it("未知の scope・step-up/端末保持/tf=true との組み合わせは無効(fail closed)", async () => {
    expect(await decryptSession(await sign({ ...base(), scope: "admin" }))).toBeNull();
    expect(await decryptSession(await sign({ ...base(), scope: null }))).toBeNull();
    expect(await decryptSession(await sign(base({ scope: "personal", tf: false, stepUpAt: now() })))).toBeNull();
    expect(await decryptSession(await sign(base({ scope: "personal", tf: false, trustedDeviceId: "device-12345" })))).toBeNull();
    expect(await decryptSession(await sign(base({ scope: "personal", tf: true })))).toBeNull(); // 個人は tf=true(確認済みの表明)にできない
  });
  it("別の鍵で署名した改ざんCookieは無効", async () => {
    const good = await sign(base({ scope: "personal", tf: false }));
    const [h, , sig] = good.split(".");
    const forged = Buffer.from(JSON.stringify({ ...base(), scope: undefined })).toString("base64url");
    expect(await decryptSession(`${h}.${forged}.${sig}`)).toBeNull();
  });
});

describe("createSession の有効期間", () => {
  it("個人(tf=false)も通常の完了済みセッションと同じ有効期間。通常の tf=false は短い待機期間のまま", async () => {
    const set = vi.fn();
    vi.doMock("next/headers", () => ({ cookies: async () => ({ set }) }));
    vi.resetModules();
    const mod = await import("@/lib/auth/session");
    await mod.createSession(base({ scope: "personal", tf: false }));
    await mod.createSession(base());
    await mod.createSession(base({ tf: false }));
    const ttl = (i: number) => set.mock.calls[i][2].expires.getTime() - Date.now();
    expect(Math.abs(ttl(0) - mod.SESSION_DURATION_MS)).toBeLessThan(5000);
    expect(Math.abs(ttl(1) - mod.SESSION_DURATION_MS)).toBeLessThan(5000);
    expect(ttl(2)).toBeLessThanOrEqual(mod.PENDING_SESSION_DURATION_MS);
    vi.doUnmock("next/headers");
  });
});

describe("個人の許可リスト", () => {
  it("すべて実在し、従業員が呼べて、step-up・個人情報の指定がない", () => {
    for (const key of PERSONAL_ROUTES) {
      const r = ROUTES[key];
      expect(r, key).toBeDefined();
      expect(r.roles, key).toContain("employee");
      expect(r.stepUp, key).toBeFalsy();
      expect(r.stepUpWhenRestored, key).toBeFalsy();
      expect(r.stepUpWhen2fa, key).toBeFalsy();
      expect(r.detailedErrors, key).toBeFalsy();
    }
  });
  it("本人情報・口座・給与・勤怠修正・通勤・お知らせ・店長/給与/アカウントの操作は含まない", () => {
    const denied = [
      "GET employee/private-profile", "POST employee/private-profile", "GET employee/private-profile/status",
      "GET employee/pay-preview", "GET employee/payslips", "GET employee/payslip-pdf", "GET employee/current-wage", "GET employee/month-summary",
      "POST employee/corrections", "POST employee/correction-slots", "POST employee/commute", "GET notifications", "POST employee/punch",
    ];
    for (const k of denied) expect(PERSONAL_ROUTES.has(k), k).toBe(false);
    for (const k of PERSONAL_ROUTES) expect(/^(GET|POST) (manager|payroll|accounts|punch-display|shift-visibility)\//.test(k), k).toBe(false);
    expect(isPersonalRoute("GET", "manager/stores")).toBe(false);
    expect(isPersonalRoute("POST", "employee/shifts")).toBe(false); // メソッドも一致が必要
  });
});

describe("proxy: 共有リンク用の /staff", () => {
  it("未ログインでもリダイレクトせず通る。公開はこのパスだけ", async () => {
    const res = await proxy(new NextRequest("http://localhost/staff"));
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    for (const path of ["/staff/x", "/staffx", "/talmo/employee"]) {
      expect((await proxy(new NextRequest(`http://localhost${path}`))).status, path).toBe(307);
    }
  });
});

describe("proxy: 個人セッションの粗い門", () => {
  const req = async (path: string, p: SessionPayload, method = "GET") =>
    proxy(new NextRequest(`http://localhost${path}`, { method, headers: { cookie: `${SESSION_COOKIE_NAME}=${await sign(p)}` } }));
  it("店長・給与・旧アプリ・設定・2FA・アカウントの画面は個人ページへ戻す", async () => {
    for (const path of ["/talmo/manager", "/talmo/payroll", "/talmo/notifications", "/dashboard", "/employees", "/account/two-factor", "/login/two-factor", "/"]) {
      const res = await req(path, base({ scope: "personal", tf: false }));
      expect(res.status, path).toBe(307);
      expect(new URL(res.headers.get("location")!).pathname, path).toBe("/talmo/employee");
    }
  });
  it("店長・給与・旧アプリ・認証系のAPIは403", async () => {
    for (const path of ["/api/payroll", "/api/employees", "/api/auth/two-factor/setup", "/api/auth/two-factor/verify", "/api/auth/change-password", "/api/billing/status", "/api/pdf/x"]) {
      expect((await req(path, base({ scope: "personal", tf: false }), "POST")).status, path).toBe(403);
    }
  });
  it("個人ページ・打刻・業務API・ログアウトは通る。通常の店長セッションは従来どおり", async () => {
    for (const path of ["/talmo/employee", "/talmo/punch", "/api/talmo/employee/shifts", "/api/auth/logout"]) {
      expect((await req(path, base({ scope: "personal", tf: false }))).headers.get("location"), path).toBeNull();
    }
    expect((await req("/talmo/manager", base())).headers.get("location")).toBeNull();
  });
});
