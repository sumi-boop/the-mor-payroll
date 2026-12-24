import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { SessionPayload } from "@/lib/auth/session";

// ---- モック(DB・Cookie・業務サービス)。実装の判定ロジック(dal.ts・route.ts・personalScope.ts・ログインAPI)は本物を使う ----
const m = vi.hoisted(() => ({
  cookieSession: null as SessionPayload | null,
  user: null as Record<string, unknown> | null,
  employee: { id: "e1" } as { id: string } | null,
  created: [] as SessionPayload[],
  dispatched: [] as { actor: Record<string, unknown>; method: string; path: string }[],
  loadActorCalls: 0,
  audit: [] as string[],
  passwordOk: true,
}));

vi.mock("@/lib/auth/session", async (orig) => ({
  ...(await orig<typeof import("@/lib/auth/session")>()),
  getSessionFromCookies: async () => m.cookieSession,
  createSession: async (p: SessionPayload) => void m.created.push(p),
}));
vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/talmo/tenantContext", () => ({ withTenant: async (_db: unknown, _who: unknown, fn: (tx: unknown) => unknown) => fn({ employee: { findFirst: async () => m.employee } }) }));
vi.mock("@/lib/talmo/authz", async (orig) => ({
  ...(await orig<typeof import("@/lib/talmo/authz")>()),
  findTenantUserById: async () => m.user,
  findTenantUserByLogin: async () => m.user,
  findPayrollAccess: async () => false,
  loadActor: async () => {
    m.loadActorCalls++;
    return { userId: "u1", role: "manager", companyId: "c1", employeeId: "e1", managedStoreIds: ["s1"] };
  },
}));
vi.mock("@/lib/auth/trustedDeviceDb", () => ({ tdSessionValid: async () => true }));
vi.mock("@/lib/auth/password", () => ({ verifyPassword: async () => m.passwordOk }));
vi.mock("@/lib/audit", () => ({ recordAuditLog: async (p: { action: string }) => void m.audit.push(p.action) }));
vi.mock("@/lib/talmo/api", async (orig) => ({
  ...(await orig<typeof import("@/lib/talmo/api")>()),
  dispatch: async (_db: unknown, actor: Record<string, unknown>, method: string, path: string) => {
    m.dispatched.push({ actor, method, path });
    return { kind: "json", data: { ok: true } };
  },
}));
vi.mock("@/lib/billing/enforce", () => ({ enforceSubscription: async () => {} }));
vi.mock("@/lib/notify/kick", () => ({ kickDispatch: () => {} }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); } }));

import { getOptionalSession, getPartialSession, getPersonalAwareSession, verifyPartialSession, verifyPersonalAwareSession, verifySession } from "@/lib/auth/dal";
import { requireApiAdmin, requireApiPartialSession, requireApiSession, requireApiStepUp } from "@/lib/auth/apiAuth";
import { loadPersonalActor } from "@/lib/talmo/personalScope";
import { GET, POST } from "@/app/api/talmo/[...path]/route";
import { POST as personalLogin } from "@/app/api/auth/login/personal/route";

const now = () => Math.floor(Date.now() / 1000);
const session = (over: Partial<SessionPayload> = {}): SessionPayload => ({
  userId: "u1", loginId: "mgr", name: "店長", role: "manager", credentialVersion: "", sessionVersion: 3, twoFactorVersion: 2,
  tf: false, stepUpAt: null, authAt: now(), scope: "personal", ...over,
});
const dbUser = (over: Record<string, unknown> = {}) => ({
  id: "u1", loginId: "mgr", name: "店長", passwordHash: "", role: "manager", isActive: true, companyId: "c1", employeeId: "e1",
  sessionVersion: 3, twoFactorVersion: 2, twoFactorEnabled: true, ...over,
});
// 空のパスワードハッシュの指紋(dal の credentialFingerprint と同じ SHA-256)
const EMPTY_FP = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

beforeEach(() => {
  process.env.SESSION_SECRET = "unit-test-session-secret-0123456789";
  Object.assign(m, { cookieSession: session({ credentialVersion: EMPTY_FP }), user: dbUser(), employee: { id: "e1" }, created: [], dispatched: [], loadActorCalls: 0, audit: [], passwordOk: true });
});

describe("dal: 通常の入口は個人セッションを常に未ログインとして扱う(fail closed)", () => {
  it("getOptionalSession / getPartialSession / requireApi* は拒否、個人用の入口だけが通す", async () => {
    expect(await getOptionalSession()).toBeNull();
    expect(await getPartialSession()).toBeNull();
    const aware = await getPersonalAwareSession();
    expect(aware?.personal).toBe(true);
    expect(aware?.session.role).toBe("manager"); // 実際の役割はサーバー側で保持
    for (const r of [await requireApiSession(), await requireApiPartialSession(), await requireApiStepUp(), await requireApiAdmin()]) {
      expect("error" in r && r.error.status).toBe(401);
    }
  });
  it("verifySession は個人ページへ、verifyPartialSession はログインへ。個人用の入口だけが通す", async () => {
    await expect(verifySession()).rejects.toThrow("REDIRECT:/talmo/employee");
    await expect(verifyPartialSession()).rejects.toThrow("REDIRECT:/login");
    expect((await verifyPersonalAwareSession()).personal).toBe(true);
  });
  it("通常の店長セッション(2FA完了)は従来どおり通常の入口が通す", async () => {
    m.cookieSession = session({ credentialVersion: EMPTY_FP, scope: undefined, tf: true });
    expect((await getOptionalSession())?.userId).toBe("u1");
    expect((await verifyPersonalAwareSession()).personal).toBe(false);
  });
  it("通常の店長セッションは、2FA未完了(tf=false)なら従来どおり通らない(個人の入口も通さない)", async () => {
    m.cookieSession = session({ credentialVersion: EMPTY_FP, scope: undefined, tf: false });
    expect(await getOptionalSession()).toBeNull();
    expect(await getPersonalAwareSession()).toBeNull();
  });
  it("失効: セッション版・2FA版・パスワード変更・無効化・役割変更・紐付け解除・退職・旧管理者は個人セッションも失効", async () => {
    const cases: [string, () => void][] = [
      ["sessionVersion", () => { m.user = dbUser({ sessionVersion: 4 }); }],
      ["twoFactorVersion", () => { m.user = dbUser({ twoFactorVersion: 3 }); }],
      ["password", () => { m.user = dbUser({ passwordHash: "changed" }); }],
      ["inactive", () => { m.user = dbUser({ isActive: false }); }],
      ["role→employee", () => { m.user = dbUser({ role: "employee" }); }],
      ["role→payroll", () => { m.user = dbUser({ role: "payroll" }); }],
      ["unlinked", () => { m.user = dbUser({ employeeId: null }); }],
      ["employee gone/resigned/other company", () => { m.employee = null; }],
      ["missing user", () => { m.user = null; }],
      ["legacy admin claim", () => { m.cookieSession = session({ role: "admin", credentialVersion: EMPTY_FP }); }],
    ];
    for (const [name, mutate] of cases) {
      Object.assign(m, { cookieSession: session({ credentialVersion: EMPTY_FP }), user: dbUser(), employee: { id: "e1" } });
      mutate();
      expect(await getPersonalAwareSession(), name).toBeNull();
    }
  });
});

describe("実効Actor", () => {
  it("セッションの sessionVersion / twoFactorVersion がDBと違えば401", async () => {
    for (const exp of [{ sessionVersion: 2, twoFactorVersion: 2 }, { sessionVersion: 3, twoFactorVersion: 1 }]) {
      await expect(loadPersonalActor({} as never, "u1", exp)).rejects.toMatchObject({ status: 401 });
    }
  });
  it("従業員役割・担当店舗なし・従業員IDはDBの紐付けだけ", async () => {
    expect(await loadPersonalActor({} as never, "u1", { sessionVersion: 3, twoFactorVersion: 2 })).toEqual({ userId: "u1", role: "employee", companyId: "c1", employeeId: "e1", managedStoreIds: [], payrollAccess: false });
  });
  it("対象外は拒否(店長でない・紐付けなし・従業員が見つからない=別法人/退職)", async () => {
    for (const mutate of [() => { m.user = dbUser({ role: "payroll" }); }, () => { m.user = dbUser({ employeeId: null }); }, () => { m.employee = null; }, () => { m.user = dbUser({ isActive: false }); }]) {
      Object.assign(m, { user: dbUser(), employee: { id: "e1" } });
      mutate();
      await expect(loadPersonalActor({} as never, "u1", { sessionVersion: 3, twoFactorVersion: 2 })).rejects.toMatchObject({ status: expect.any(Number) });
    }
  });
});

const call = (method: "GET" | "POST", path: string, body?: unknown) => {
  const req = new NextRequest(`http://localhost/api/talmo/${path}`, {
    method,
    headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return (method === "GET" ? GET : POST)(req, { params: Promise.resolve({ path: path.split("/") }) });
};

describe("業務API(/api/talmo): 個人セッションは許可リストの本人操作だけ", () => {
  it("許可リストの操作は従業員Actor(担当店舗なし)で実行され、通常の店長Actorは作られない", async () => {
    for (const [method, path] of [["GET", "employee/shifts"], ["GET", "employee/punch"], ["GET", "employee/preference-calendar"], ["POST", "employee/preferences"], ["POST", "employee/punch/confirm"]] as const) {
      expect((await call(method, path, method === "POST" ? {} : undefined)).status, path).toBe(200);
    }
    expect(m.dispatched).toHaveLength(5);
    for (const d of m.dispatched) expect(d.actor).toEqual({ userId: "u1", role: "employee", companyId: "c1", employeeId: "e1", managedStoreIds: [], payrollAccess: false });
    expect(m.loadActorCalls).toBe(0);
  });
  it("許可リスト外(店長・給与・アカウント・本人情報・口座・給与明細・通知・修正申請・メソッド違い)は403で、サービスへ届かない", async () => {
    const denied: [("GET" | "POST"), string][] = [
      ["GET", "manager/stores"], ["POST", "manager/publish"], ["POST", "manager/assignments"], ["GET", "payroll/employee-pay-preview"], ["POST", "payroll/private-profiles/export-bank"],
      ["GET", "accounts"], ["POST", "accounts/invitations"], ["GET", "employee/private-profile"], ["POST", "employee/private-profile"], ["GET", "employee/private-profile/status"],
      ["GET", "employee/payslips"], ["GET", "employee/pay-preview"], ["GET", "employee/current-wage"], ["GET", "employee/month-summary"], ["POST", "employee/corrections"],
      ["POST", "employee/commute"], ["GET", "notifications"], ["POST", "employee/punch"], ["POST", "employee/shifts"], ["GET", "punch-display/sessions"], ["POST", "punch-display/start"],
      ["GET", "shift-visibility/stores"], ["GET", "nonexistent"], ["GET", "employee/shifts/../manager/stores"],
    ];
    for (const [method, path] of denied) expect((await call(method, path, method === "POST" ? {} : undefined)).status, `${method} ${path}`).toBe(403);
    expect(m.dispatched).toHaveLength(0);
  });
  it("リクエストの会社ID・店舗ID・従業員IDはActorに影響しない(クエリ・本文を変えても実効Actorは同じ)", async () => {
    await call("POST", "employee/preferences", { companyId: "other", employeeId: "e2", storeId: "s9", items: [] });
    expect(m.dispatched[0].actor).toMatchObject({ companyId: "c1", employeeId: "e1", role: "employee", managedStoreIds: [] });
  });
  it("失効・役割変更後は許可リストの操作も401/403", async () => {
    m.user = dbUser({ sessionVersion: 9 });
    expect((await call("GET", "employee/shifts")).status).toBe(401);
    Object.assign(m, { user: dbUser({ role: "employee" }) });
    expect((await call("GET", "employee/shifts")).status).toBe(401);
    expect(m.dispatched).toHaveLength(0);
  });
  it("通常の店長セッションは従来どおり(店長Actor・許可リスト外も通る)", async () => {
    m.cookieSession = session({ credentialVersion: EMPTY_FP, scope: undefined, tf: true });
    expect((await call("GET", "manager/stores")).status).toBe(200);
    expect(m.loadActorCalls).toBe(1);
    expect(m.dispatched[0].actor).toMatchObject({ role: "manager", managedStoreIds: ["s1"] });
  });
});

describe("POST /api/auth/login/personal", () => {
  const login = (body: unknown = { loginId: "mgr", password: "pw" }) =>
    personalLogin(new NextRequest("http://localhost/api/auth/login/personal", { method: "POST", headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json" }, body: JSON.stringify(body) }));

  it("有効な店長(同じ法人の従業員に紐付き)には、2FA登録済みでも個人の範囲のセッションを発行する(実際の役割・DBのバージョンを保持、step-upなし)", async () => {
    const res = await login();
    expect(res.status).toBe(200);
    expect(m.created).toHaveLength(1);
    expect(m.created[0]).toMatchObject({ userId: "u1", role: "manager", scope: "personal", tf: false, stepUpAt: null, sessionVersion: 3, twoFactorVersion: 2 });
    expect(m.created[0].trustedDeviceId).toBeUndefined();
    expect(m.audit).toEqual(["login_personal"]);
    expect((await res.json()).next).toBe("/talmo/employee");
  });
  it("対象外はパスワードが正しくても発行しない(通常の従業員は2FAを回避できない・給与担当・紐付けなし・退職)", async () => {
    for (const mutate of [() => { m.user = dbUser({ role: "employee", twoFactorEnabled: true }); }, () => { m.user = dbUser({ role: "payroll" }); }, () => { m.user = dbUser({ employeeId: null }); }, () => { m.employee = null; }]) {
      Object.assign(m, { user: dbUser(), employee: { id: "e1" } });
      mutate();
      expect((await login()).status).toBe(403);
    }
    expect(m.created).toHaveLength(0);
  });
  it("パスワード違い・無効・存在しない利用者は同じ401で、セッションを作らない", async () => {
    m.passwordOk = false;
    expect((await login()).status).toBe(401);
    Object.assign(m, { passwordOk: true, user: dbUser({ isActive: false }) });
    expect((await login()).status).toBe(401);
    m.user = null;
    expect((await login()).status).toBe(401);
    expect(m.created).toHaveLength(0);
  });
  it("他サイトからの要求・不正な本文は拒否する", async () => {
    const res = await personalLogin(new NextRequest("http://localhost/api/auth/login/personal", { method: "POST", headers: { host: "localhost", origin: "http://evil.example", "content-type": "application/json" }, body: JSON.stringify({ loginId: "mgr", password: "pw" }) }));
    expect(res.status).toBe(403);
    expect((await login({ loginId: "mgr" })).status).toBe(400);
    expect(m.created).toHaveLength(0);
  });
});
