/**
 * 従業員の「この端末でログインを保持」(信頼済み端末)の機能回帰試験。
 * 実際のルートハンドラを、アプリ通常ロール(talmo_app)+ RLS で通す。Cookieだけをメモリ上の実装(属性も保持)に差し替える。
 * 防御の確認のみ(発行条件・失効・期限・権限・CSRF・並行・退行)。
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";

type CookieRec = { value: string; httpOnly?: boolean; secure?: boolean; sameSite?: string; path?: string; expires?: Date; maxAge?: number };
const h = vi.hoisted(() => {
  process.env.SESSION_SECRET = "trusted-device-test-secret-trusted-device";
  return { als: null as null | import("node:async_hooks").AsyncLocalStorage<Map<string, CookieRec>>, fallback: new Map<string, CookieRec>() };
});
vi.mock("next/headers", () => ({
  cookies: async () => {
    const jar = h.als?.getStore() ?? h.fallback;
    return {
      get: (n: string) => (jar.has(n) ? { value: jar.get(n)!.value } : undefined),
      has: (n: string) => jar.has(n),
      // 期限切れ・maxAge=0 の設定はブラウザと同じく削除として扱う
      set: (n: string, v: string, o: Omit<CookieRec, "value"> = {}) => {
        if (o.maxAge === 0 || (o.expires && o.expires.getTime() <= Date.now())) jar.delete(n);
        else jar.set(n, { value: v, ...o });
      },
      delete: (n: string) => void jar.delete(n),
    };
  },
}));
vi.mock("@/lib/db", async () => {
  const { appPrisma } = await import("../testDb");
  return { prisma: appPrisma };
});

import { appPrisma, resetDb, testPrisma as admin, disconnectAll, rawClient } from "../testDb";
import { seedDemo, DEMO_PASSWORD, type Demo } from "@/lib/talmo/demoData";
import { POST as loginPOST } from "@/app/api/auth/login/route";
import { POST as logoutPOST } from "@/app/api/auth/logout/route";
import { POST as verifyPOST } from "@/app/api/auth/two-factor/verify/route";
import { POST as restorePOST } from "@/app/api/auth/device/restore/route";
import { GET as talmoGET } from "@/app/api/talmo/[...path]/route";
import { resetRateLimits } from "@/lib/talmo/rateLimit";
import { decryptSession } from "@/lib/auth/session";
import { trustedDeviceCookieName } from "@/lib/auth/trustedDevice";
import { safeRelativeNext } from "@/lib/auth/safeNext";
import { enrollTwoFactor, enrollPrivileged, type Enrolled } from "./twoFactorFixture";

h.als = new AsyncLocalStorage<Map<string, CookieRec>>();
type Jar = Map<string, CookieRec>;

let d: Demo;
let tf: Map<string, Enrolled>;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const DEVICE = () => trustedDeviceCookieName();
const SESSION = "mor_session";

beforeEach(async () => {
  resetRateLimits();
  await resetDb();
  h.fallback.clear();
  d = await seedDemo(admin, { realHash: true });
  tf = await enrollPrivileged();
  tf.set(d.users.uEmp1.id, await enrollTwoFactor(d.users.uEmp1.id)); // 従業員1・2は2FA有効。従業員3は2FAなし
  tf.set(d.users.uEmp2.id, await enrollTwoFactor(d.users.uEmp2.id));
});
afterAll(async () => {
  await disconnectAll();
});

const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  new NextRequest(`http://localhost${url}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const as = <T>(jar: Jar, fn: () => Promise<T>) => h.als!.run(jar, fn);
const bodyOf = async (r: Response) => (await r.json()) as Record<string, unknown>;

async function freshStep(userId: string) {
  // 同じ時間枠のコードは再利用できない(リプレイ防止)ので、繰り返しのログインのために使用済み枠を戻す
  await admin.$executeRaw`UPDATE user_two_factor SET "lastUsedStep" = NULL WHERE "userId" = ${userId}`;
}

/** パスワード → (2FAがあれば)第二要素まで。remember を渡すと端末保持を選んだことになる */
async function loginWithSecondFactor(loginId: string, opts: { remember?: boolean } = {}) {
  const jar: Jar = new Map();
  const res = await as(jar, () => loginPOST(post("/api/auth/login", { loginId, password: DEMO_PASSWORD })));
  expect(res.status).toBe(200);
  const row = await admin.user.findUniqueOrThrow({ where: { loginId }, select: { id: true } });
  const enrolled = tf.get(row.id);
  let verify: Response | null = null;
  if (enrolled) {
    await freshStep(row.id);
    verify = await as(jar, () => verifyPOST(post("/api/auth/two-factor/verify", { code: enrolled.code(), ...(opts.remember === undefined ? {} : { rememberDevice: opts.remember }) })));
    expect(verify.status).toBe(200);
  }
  return { jar, userId: row.id, verify };
}

/** 端末保持のCookieだけを持つ新しいブラウザ(業務セッションなし) */
function browserWithDevice(from: Jar): Jar {
  const j: Jar = new Map();
  const c = from.get(DEVICE());
  if (c) j.set(DEVICE(), { ...c });
  return j;
}
const restore = (jar: Jar, body: unknown = {}, headers: Record<string, string> = {}) => as(jar, () => restorePOST(post("/api/auth/device/restore", body, headers)));
const deviceRows = () => admin.$queryRaw<{ id: string; tokenHash: string; revokedAt: Date | null; revokedReason: string | null; lastUsedAt: Date; createdAt: Date }[]>`SELECT * FROM trusted_devices ORDER BY "createdAt"`;

describe("発行: 2FAを有効にした従業員が、第二要素を通した直後にオプトインしたときだけ", () => {
  it("選ばなければ発行されない(従来どおり。Cookieも行もない)", async () => {
    const a = await loginWithSecondFactor("emp-a1");
    expect(a.jar.has(DEVICE())).toBe(false);
    const b = await loginWithSecondFactor("emp-a2", { remember: false });
    expect(b.jar.has(DEVICE())).toBe(false);
    expect(await deviceRows()).toHaveLength(0);
    expect((await bodyOf(a.verify!)).deviceRemembered).toBeUndefined();
  });

  it("オプトインすると、不透明トークンを専用のHttpOnly・SameSite=LaxのCookieに置き、DBにはhashだけを保存する。業務セッションとは別のCookie", async () => {
    const a = await loginWithSecondFactor("emp-a1", { remember: true });
    expect((await bodyOf(a.verify!)).deviceRemembered).toBe(true);
    const c = a.jar.get(DEVICE())!;
    expect(c.httpOnly).toBe(true);
    expect(c.sameSite).toBe("lax");
    expect(c.path).toBe("/");
    expect(c.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(c.value).not.toBe(a.jar.get(SESSION)!.value);
    const rows = await deviceRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].tokenHash).toBe(sha(c.value));
    expect(JSON.stringify(rows)).not.toContain(c.value); // 平文のトークンはDBのどこにもない
    // Cookieの期限は最後の使用から30日(90日の上限内)
    const days = (c.expires!.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThanOrEqual(30);
    expect(await admin.auditLog.count({ where: { action: "trusted_device_issued", userId: a.userId } })).toBe(1);
  });

  it("本番では __Host- 付き・Secure のCookie名になる", async () => {
    vi.stubEnv("NODE_ENV", "production");
    try {
      expect(trustedDeviceCookieName()).toBe("__Host-mor_device");
      const a = await loginWithSecondFactor("emp-a1", { remember: true });
      const c = a.jar.get("__Host-mor_device")!;
      expect(c.secure).toBe(true);
      expect(c.httpOnly).toBe(true);
      expect(c.path).toBe("/");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("2FAのない従業員・店長・給与担当には、要求されても発行しない(Cookieも行もできない)", async () => {
    // 2FAなしの従業員: パスワードだけで入れるが、端末保持の対象外(verify を通らないため発行経路がない)
    const e3 = await loginWithSecondFactor("emp-a3", { remember: true });
    expect(e3.jar.has(DEVICE())).toBe(false);
    for (const loginId of ["mgr-a1", "pay-a"]) {
      const m = await loginWithSecondFactor(loginId, { remember: true });
      expect((await bodyOf(m.verify!)).deviceRemembered).toBeUndefined();
      expect(m.jar.has(DEVICE())).toBe(false);
    }
    expect(await deviceRows()).toHaveLength(0);
  });

  it("DBも拒否する: 店長・2FAなしの従業員・退職者の本人コンテキストでも発行できない", async () => {
    const { withTenant } = await import("@/lib/talmo/tenantContext");
    const { tdIssue } = await import("@/lib/auth/trustedDeviceDb");
    const issue = (userId: string, companyId: string, idn: string, token: string) =>
      withTenant(appPrisma, { companyId, userId }, (tx) => tdIssue(tx, userId, idn, sha(token), new Date()));
    expect(await issue(d.users.mgr1.id, d.companyA.id, "dev-mgr-0001", "m")).toBe("not_allowed");
    expect(await issue(d.users.uEmp3.id, d.companyA.id, "dev-emp3-001", "e3")).toBe("not_allowed");
    expect(await issue(d.users.uEmp1.id, d.companyA.id, "dev-emp1-001", "e1")).toBe("ok");
    // 他人のコンテキストで別人の端末は作れない(本人でなければ例外)
    await expect(
      withTenant(appPrisma, { companyId: d.companyA.id, userId: d.users.uEmp2.id }, (tx) => tdIssue(tx, d.users.uEmp1.id, "dev-emp1-002", sha("x"), new Date())),
    ).rejects.toThrow();
    // 退職した従業員: 既存のDBトリガーが利用者の停止まで行うため、通常の本人コンテキスト自体が成立せず403(発行関数まで届かない)
    await admin.employee.update({ where: { id: d.emp2.id }, data: { status: "resigned" } });
    await expect(issue(d.users.uEmp2.id, d.companyA.id, "dev-emp2-001", "e2")).rejects.toMatchObject({ status: 403 });
    expect(await deviceRows()).toHaveLength(1); // 退職者の端末は作られない(上の従業員1の1台だけ)
  });

  it("step-up(ログイン済みの再確認)では発行されない", async () => {
    const a = await loginWithSecondFactor("emp-a1"); // 保持なしでログイン
    await freshStep(a.userId);
    const v = await as(a.jar, () => verifyPOST(post("/api/auth/two-factor/verify", { code: tf.get(a.userId)!.code(), rememberDevice: true })));
    expect(v.status).toBe(200);
    expect(a.jar.has(DEVICE())).toBe(false);
    expect(await deviceRows()).toHaveLength(0);
  });

  it("1人の有効な端末は最大5台。超えると古いものから失効する", async () => {
    const logins = [];
    for (let i = 0; i < 6; i++) logins.push(await loginWithSecondFactor("emp-a1", { remember: true }));
    const rows = await deviceRows();
    expect(rows).toHaveLength(6);
    expect(rows.filter((r) => r.revokedAt === null)).toHaveLength(5);
    expect(rows[0].revokedReason).toBe("limit");
  });
});

describe("復旧: 業務セッションを作り直す(8時間・2FA・step-up の規則は変えない)", () => {
  it("端末保持のCookieだけで、2FA完了済み・step-upなしの業務セッションが作られ、従業員のAPIが使える。トークンは変わらない", async () => {
    const a = await loginWithSecondFactor("emp-a1", { remember: true });
    const jar = browserWithDevice(a.jar);
    const res = await restore(jar, { next: "/talmo/punch?tab=x" });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(await bodyOf(res)).toEqual({ ok: true, next: "/talmo/punch?tab=x" });
    const s = await decryptSession(jar.get(SESSION)!.value);
    expect(s).toMatchObject({ userId: a.userId, role: "employee", tf: true, stepUpAt: null });
    // 8時間: 起点は復旧の時刻。期限はそこから8時間以内
    expect(jar.get(SESSION)!.expires!.getTime() - Date.now()).toBeLessThanOrEqual(8 * 3600_000);
    expect(jar.get(DEVICE())!.value).toBe(a.jar.get(DEVICE())!.value);
    const api = await as(jar, () => talmoGET(new NextRequest("http://localhost/api/talmo/me"), { params: Promise.resolve({ path: ["me"] }) }));
    expect(api.status).toBe(200);
    expect(await admin.auditLog.count({ where: { action: "trusted_device_restored", userId: a.userId } })).toBe(1);
  });

  it("有効な業務セッションがあるときは作り直さない(8時間のセッションを延長しない)", async () => {
    const a = await loginWithSecondFactor("emp-a1", { remember: true });
    const before = a.jar.get(SESSION)!.value;
    const res = await restore(a.jar);
    expect(res.status).toBe(200);
    expect((await bodyOf(res)).existing).toBe(true);
    expect(a.jar.get(SESSION)!.value).toBe(before);
  });

  it("2FA未完了のセッションがあるときは、復旧で第二要素を飛ばせない", async () => {
    const a = await loginWithSecondFactor("emp-a1", { remember: true });
    const jar = browserWithDevice(a.jar);
    // パスワードだけ通した別のブラウザ(同じ端末のCookieを持つ)
    const login = await as(jar, () => loginPOST(post("/api/auth/login", { loginId: "emp-a1", password: DEMO_PASSWORD })));
    expect(login.status).toBe(200);
    const before = jar.get(SESSION)!.value;
    const res = await restore(jar);
    expect(res.status).toBe(401);
    expect((await decryptSession(jar.get(SESSION)!.value))!.tf).toBe(false);
    expect(jar.get(SESSION)!.value).toBe(before);
  });

  it("next は安全な相対URLだけ維持する(外部・//・/login・/api・フラグメント・改行は既定の / に落とす)", async () => {
    const a = await loginWithSecondFactor("emp-a1", { remember: true });
    for (const [given, expected] of [
      ["/talmo/employee?tab=prefs", "/talmo/employee?tab=prefs"],
      ["//evil.example/x", "/"],
      ["https://evil.example/", "/"],
      ["/login?next=/login", "/"],
      ["/api/auth/logout", "/"],
      ["/talmo/punch#t=abcdefghijklmnopqrstuvwxyz", "/"],
      ["/a\r\nb", "/"],
      ["/\\evil", "/"],
    ] as const) {
      const jar = browserWithDevice(a.jar);
      const res = await restore(jar, { next: given });
      expect(res.status).toBe(200);
      expect((await bodyOf(res)).next).toBe(expected);
    }
  });

  it("次の idle(30日)は最後の使用から数えて延び、初回から90日を超えては延びない。Cookieの期限も同じ規則", async () => {
    const a = await loginWithSecondFactor("emp-a1", { remember: true });
    // 20日前が最後の使用 → 有効。使用日が更新され、Cookie期限は今から30日
    await admin.$executeRaw`UPDATE trusted_devices SET "createdAt" = now() - interval '40 days', "lastUsedAt" = now() - interval '20 days'`;
    let jar = browserWithDevice(a.jar);
    expect((await restore(jar)).status).toBe(200);
    let [row] = await deviceRows();
    expect(Date.now() - row.lastUsedAt.getTime()).toBeLessThan(60_000);
    expect(jar.get(DEVICE())!.expires!.getTime() - Date.now()).toBeGreaterThan(29 * 86_400_000);
    // 初回から80日・最後の使用は昨日 → idleはまだ余裕だが、90日の上限まで残り10日しかない
    await admin.$executeRaw`UPDATE trusted_devices SET "createdAt" = now() - interval '80 days', "lastUsedAt" = now() - interval '1 day'`;
    jar = browserWithDevice(a.jar);
    expect((await restore(jar)).status).toBe(200);
    const left = jar.get(DEVICE())!.expires!.getTime() - Date.now();
    expect(left).toBeLessThanOrEqual(10 * 86_400_000);
    expect(left).toBeGreaterThan(9.9 * 86_400_000);
    // 初回から91日 → 最後の使用が昨日でも期限切れ
    await admin.$executeRaw`UPDATE trusted_devices SET "createdAt" = now() - interval '91 days', "lastUsedAt" = now() - interval '1 day'`;
    jar = browserWithDevice(a.jar);
    expect((await restore(jar)).status).toBe(401);
    expect(jar.has(DEVICE())).toBe(false); // 失敗したCookieは消す(再試行の繰り返しを避ける)
    [row] = await deviceRows();
    expect(row.revokedReason).toBe("expired");
    // 最後の使用から31日 → 期限切れ
    const b = await loginWithSecondFactor("emp-a2", { remember: true });
    await admin.$executeRaw`UPDATE trusted_devices SET "lastUsedAt" = now() - interval '31 days', "createdAt" = now() - interval '35 days' WHERE "userId" = ${b.userId}`;
    expect((await restore(browserWithDevice(b.jar))).status).toBe(401);
  });
});

describe("失効: 認証情報・権限・状態の変更、ログアウト、無効な資格", () => {
  async function remembered(loginId = "emp-a1") {
    const a = await loginWithSecondFactor(loginId, { remember: true });
    const stored = browserWithDevice(a.jar); // 盗まれた/保存されたCookieだけを持つ別ブラウザの想定
    return { a, stored };
  }

  it.each([
    ["パスワード変更", (id: string) => admin.user.update({ where: { id }, data: { passwordHash: "changed-hash-for-test" } })],
    ["2FAの変更(twoFactorVersion)", (id: string) => admin.$executeRaw`UPDATE users SET "twoFactorVersion" = "twoFactorVersion" + 1 WHERE id = ${id}`],
    ["セッション失効(sessionVersion)", (id: string) => admin.$executeRaw`UPDATE users SET "sessionVersion" = "sessionVersion" + 1 WHERE id = ${id}`],
    ["役割の変更", (id: string) => admin.user.update({ where: { id }, data: { role: "manager" } })],
    ["無効化", (id: string) => admin.user.update({ where: { id }, data: { isActive: false } })],
    ["2FAの無効化", (id: string) => admin.$executeRaw`DELETE FROM user_two_factor WHERE "userId" = ${id}`],
  ])("%s の後は復旧できず、端末は失効が記録される", async (_n, change) => {
    const { a, stored } = await remembered();
    await change(a.userId);
    expect((await restore(stored)).status).toBe(401);
    expect(stored.has(SESSION)).toBe(false);
    const [row] = await deviceRows();
    expect(row.revokedAt).not.toBeNull();
    // 元に戻しても復活しない
    expect((await restore(browserWithDevice(a.jar))).status).toBe(401);
  });

  it("退職(在籍状態の変更)の後は復旧できない", async () => {
    const { a, stored } = await remembered();
    // 退職(status)は既存のDBトリガーが利用者を停止するため、失効の理由は「inactive」になる
    await admin.employee.update({ where: { id: d.emp1.id }, data: { status: "resigned" } });
    expect((await restore(stored)).status).toBe(401);
    expect((await deviceRows())[0].revokedReason).toBe("inactive");
    expect(a.userId).toBeTruthy();
  });

  it("退職日(resignDate)が過去になった場合(利用者はまだ有効)は、在籍の規則で失効する", async () => {
    const { stored } = await remembered();
    await admin.employee.update({ where: { id: d.emp1.id }, data: { resignDate: new Date(Date.now() - 86_400_000) } });
    expect((await restore(stored)).status).toBe(401);
    expect((await deviceRows())[0].revokedReason).toBe("employment");
  });

  it("ログアウトはこの端末だけを失効させる。別の端末(別の行)は残り、ログアウト後に保存したCookieは使えない", async () => {
    const phone = await loginWithSecondFactor("emp-a1", { remember: true });
    const tablet = await loginWithSecondFactor("emp-a1", { remember: true });
    const phoneStored = browserWithDevice(phone.jar);
    const out = await as(phone.jar, () => logoutPOST(post("/api/auth/logout", {})));
    expect(out.status).toBe(200);
    expect(phone.jar.has(DEVICE())).toBe(false);
    expect(phone.jar.has(SESSION)).toBe(false);
    expect((await restore(phoneStored)).status).toBe(401); // ログアウト前に保存していたCookie
    expect((await restore(browserWithDevice(tablet.jar))).status).toBe(200); // 別の端末は影響を受けない
    const rows = await deviceRows();
    expect(rows.map((r) => r.revokedReason)).toEqual(["logout", null]);
  });

  it("保存したhashそのもの・不正な形式・無関係な値をCookieにしても入れない(DBの値だけでは資格にならない)", async () => {
    const { a } = await remembered();
    const [row] = await deviceRows();
    for (const v of [row.tokenHash, sha(row.tokenHash).slice(0, 43), "x".repeat(43), "short", "", "A".repeat(500)]) {
      const jar: Jar = new Map([[DEVICE(), { value: v }]]);
      expect((await restore(jar)).status).toBe(401);
      expect(jar.has(SESSION)).toBe(false);
    }
    expect((await restore(new Map())).status).toBe(401); // Cookieなし
    expect((await deviceRows())[0].revokedAt).toBeNull(); // 正しい端末は巻き込まれない
    expect(a.userId).toBeTruthy();
  });

  it("並行する復旧とログアウト: 行ロックで直列化され、結果にかかわらずログアウト後は二度と復旧できない", async () => {
    for (let i = 0; i < 5; i++) {
      await admin.$executeRaw`DELETE FROM trusted_devices`;
      const a = await loginWithSecondFactor("emp-a1", { remember: true });
      const stored = browserWithDevice(a.jar);
      const user = browserWithDevice(a.jar);
      user.set(SESSION, { ...a.jar.get(SESSION)! });
      const [r, o] = await Promise.all([restore(stored), as(user, () => logoutPOST(post("/api/auth/logout", {})))]);
      expect([200, 401]).toContain(r.status);
      expect(o.status).toBe(200);
      expect((await restore(browserWithDevice(a.jar))).status).toBe(401);
      expect((await deviceRows())[0].revokedAt).not.toBeNull();
    }
  });

  it("同じ端末の並行した復旧は、どちらも安全に完了する(行を壊さない)", async () => {
    const { a } = await remembered();
    const rs = await Promise.all([1, 2, 3, 4].map(() => restore(browserWithDevice(a.jar))));
    expect(rs.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(await deviceRows()).toHaveLength(1);
  });
});

const talmoGet = (jar: Jar, path: string) =>
  as(jar, () => talmoGET(new NextRequest(`http://localhost/api/talmo/${path}`), { params: Promise.resolve({ path: path.split("?")[0].split("/") }) }));

describe("復旧セッションの端末結び付け(trustedDeviceId)", () => {
  it("復旧したセッションだけが端末IDを持つ。通常のログインのセッションは従来どおり持たない", async () => {
    const a = await loginWithSecondFactor("emp-a1", { remember: true });
    expect(await decryptSession(a.jar.get(SESSION)!.value)).not.toHaveProperty("trustedDeviceId");
    const jar = browserWithDevice(a.jar);
    expect((await restore(jar)).status).toBe(200);
    const [row] = await deviceRows();
    expect((await decryptSession(jar.get(SESSION)!.value))!.trustedDeviceId).toBe(row.id);
  });

  it("端末IDを持たない既存のJWTは有効のまま。端末IDの型・長さが不正なJWTは無効", async () => {
    const { encryptSession } = await import("@/lib/auth/session");
    const base = { userId: "u", loginId: "l", name: "n", role: "employee", credentialVersion: "c", sessionVersion: 0, twoFactorVersion: 0, tf: true, stepUpAt: null, authAt: Math.floor(Date.now() / 1000) };
    const exp = new Date(Date.now() + 3600_000);
    expect(await decryptSession(await encryptSession(base, exp))).toEqual(base);
    expect((await decryptSession(await encryptSession({ ...base, trustedDeviceId: "device-0001" }, exp)))!.trustedDeviceId).toBe("device-0001");
    for (const bad of [123, "short", "x".repeat(65), ""]) {
      expect(await decryptSession(await encryptSession({ ...base, trustedDeviceId: bad as never }, exp))).toBeNull();
    }
  });

  it("ログアウトで端末が失効すると、同時の復旧で発行された業務Cookieも次のリクエストから使えない", async () => {
    const a = await loginWithSecondFactor("emp-a1", { remember: true });
    const restored = browserWithDevice(a.jar);
    expect((await restore(restored)).status).toBe(200);
    expect((await talmoGet(restored, "me")).status).toBe(200);
    // 別のブラウザ(端末Cookieあり)でログアウト → 端末が失効
    const other = browserWithDevice(a.jar);
    expect((await as(other, () => logoutPOST(post("/api/auth/logout", {})))).status).toBe(200);
    // 先に発行されていた業務Cookie(restored)は、8時間以内でも使えない
    expect((await talmoGet(restored, "me")).status).toBe(401);
  });

  it("端末の期限切れ・利用者の状態変更でも、復旧済みのセッションは使えなくなる。他人の端末IDを載せたCookieも通らない", async () => {
    const a = await loginWithSecondFactor("emp-a1", { remember: true });
    const jar = browserWithDevice(a.jar);
    expect((await restore(jar)).status).toBe(200);
    expect((await talmoGet(jar, "me")).status).toBe(200);
    // 他人(従業員2)の端末IDを、自分のセッションに載せ替えても通らない(本人の一致をDBが確認する)
    const b = await loginWithSecondFactor("emp-a2", { remember: true });
    const rows = await deviceRows();
    const bDevice = rows.find((r) => r.id !== (rows[0].id))!;
    const { encryptSession } = await import("@/lib/auth/session");
    const mine = (await decryptSession(jar.get(SESSION)!.value))!;
    const forged: Jar = new Map([[SESSION, { value: await encryptSession({ ...mine, trustedDeviceId: bDevice.id }, new Date(Date.now() + 3600_000)) }]]);
    expect((await talmoGet(forged, "me")).status).toBe(401);
    expect(b.userId).not.toBe(a.userId);
    // 期限切れ(90日超)
    await admin.$executeRaw`UPDATE trusted_devices SET "createdAt" = now() - interval '91 days', "lastUsedAt" = now() - interval '1 day' WHERE id = ${rows[0].id}`;
    expect((await talmoGet(jar, "me")).status).toBe(401);
  });

  it("端末を持たない通常のセッションは、DBの端末確認なしで従来どおり使える(端末の行がなくても)", async () => {
    const a = await loginWithSecondFactor("emp-a1");
    expect((await talmoGet(a.jar, "me")).status).toBe(200);
    expect((await talmoGet(a.jar, "employee/payslips")).status).toBe(200);
    expect((await talmoGet(a.jar, "employee/private-profile")).status).toBe(200);
  });

  it("復旧セッションでは、給与明細・本人情報の読取にstep-upが必要。ホームの登録状況(status)は不要。step-up後は端末IDを保ったまま通る", async () => {
    const a = await loginWithSecondFactor("emp-a1", { remember: true });
    const jar = browserWithDevice(a.jar);
    expect((await restore(jar)).status).toBe(200);
    for (const p of ["employee/payslips", "employee/payslip-pdf?id=x", "employee/private-profile"]) {
      const r = await talmoGet(jar, p);
      expect(r.status).toBe(403);
      expect((await bodyOf(r)).code).toBe("step_up_required");
    }
    expect((await talmoGet(jar, "employee/private-profile/status")).status).toBe(200);
    expect((await talmoGet(jar, "me")).status).toBe(200);
    // 更新(POST)にも必要
    const { POST: talmoPOST } = await import("@/app/api/talmo/[...path]/route");
    const save = await as(jar, () => talmoPOST(post("/api/talmo/employee/private-profile", {}), { params: Promise.resolve({ path: ["employee", "private-profile"] }) }));
    expect(save.status).toBe(403);
    expect((await bodyOf(save)).code).toBe("step_up_required");
    // step-up(認証アプリのコード)
    await freshStep(a.userId);
    const up = await as(jar, () => verifyPOST(post("/api/auth/two-factor/verify", { code: tf.get(a.userId)!.code() })));
    expect(up.status).toBe(200);
    const [row] = await deviceRows();
    expect((await decryptSession(jar.get(SESSION)!.value))!.trustedDeviceId).toBe(row.id); // 再発行でも保持
    expect((await talmoGet(jar, "employee/payslips")).status).toBe(200);
    expect((await talmoGet(jar, "employee/private-profile")).status).toBe(200);
  });

  it("端末保持の発行は認証アプリのコード(TOTP)だけ。回復コードでは、要求されても発行しない", async () => {
    await admin.$executeRaw`DELETE FROM user_two_factor WHERE "userId" = ${d.users.uEmp1.id}`;
    const e = await enrollTwoFactor(d.users.uEmp1.id, { recoveryCodes: ["ABCDE-FGHJK"] });
    tf.set(d.users.uEmp1.id, e);
    const jar: Jar = new Map();
    expect((await as(jar, () => loginPOST(post("/api/auth/login", { loginId: "emp-a1", password: DEMO_PASSWORD })))).status).toBe(200);
    const v = await as(jar, () => verifyPOST(post("/api/auth/two-factor/verify", { recoveryCode: "ABCDE-FGHJK", rememberDevice: true })));
    expect(v.status).toBe(200);
    const body = await bodyOf(v);
    expect(body.method).toBe("recovery");
    expect(body.deviceRemembered).toBeUndefined();
    expect(jar.has(DEVICE())).toBe(false);
    expect(await deviceRows()).toHaveLength(0);
  });

  it("ログアウト時の端末失効がDBで失敗したら、成功にしない(業務セッションと端末Cookieを残し、再試行できる)", async () => {
    const a = await loginWithSecondFactor("emp-a1", { remember: true });
    const before = { session: a.jar.get(SESSION)!.value, device: a.jar.get(DEVICE())!.value };
    const { prisma } = await import("@/lib/db");
    const spy = vi.spyOn(prisma, "$queryRaw").mockRejectedValueOnce(new Error("db down"));
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const out = await as(a.jar, () => logoutPOST(post("/api/auth/logout", {})));
      expect(out.status).toBe(503);
      expect((await bodyOf(out)).ok).toBeUndefined();
      expect(a.jar.get(SESSION)!.value).toBe(before.session);
      expect(a.jar.get(DEVICE())!.value).toBe(before.device);
    } finally {
      spy.mockRestore();
      err.mockRestore();
    }
    // 再試行で完了する
    expect((await as(a.jar, () => logoutPOST(post("/api/auth/logout", {})))).status).toBe(200);
    expect(a.jar.has(SESSION)).toBe(false);
    expect((await deviceRows())[0].revokedReason).toBe("logout");
  });
});

describe("CSRF・レート制限・最小権限", () => {
  it("他サイトからの復旧・ログアウトは403(Cookieがあっても動かない)", async () => {
    const a = await loginWithSecondFactor("emp-a1", { remember: true });
    const jar = browserWithDevice(a.jar);
    const evil = { origin: "https://evil.example" };
    expect((await restore(jar, {}, evil)).status).toBe(403);
    expect(jar.has(SESSION)).toBe(false);
    const out = await as(a.jar, () => logoutPOST(post("/api/auth/logout", {}, evil)));
    expect(out.status).toBe(403);
    expect(a.jar.has(SESSION)).toBe(true);
    expect((await deviceRows())[0].revokedAt).toBeNull();
    // Sec-Fetch-Site が cross-site でも拒否
    expect((await restore(jar, {}, { "sec-fetch-site": "cross-site" })).status).toBe(403);
  });

  it("入力が不正(未知のキー・長すぎるnext)は400。応答は常に no-store", async () => {
    const jar: Jar = new Map();
    const r1 = await restore(jar, { next: "/" + "a".repeat(3000) });
    const r2 = await restore(jar, { token: "x" });
    expect([r1.status, r2.status]).toEqual([400, 400]);
    expect(r1.headers.get("cache-control")).toContain("no-store");
  });

  it("端末ごとの復旧回数に上限がある(総当たりを許さない)", async () => {
    const jar: Jar = new Map([[DEVICE(), { value: "A".repeat(43) }]]);
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      jar.set(DEVICE(), { value: "A".repeat(43) });
      statuses.push((await restore(jar)).status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429]);
  });

  it("アプリ通常ロールは信頼済み端末の表を直接読み書きできない(関数だけ)。発行・復旧・失効の関数は talmo_app だけが実行できる", async () => {
    const a = await loginWithSecondFactor("emp-a1", { remember: true });
    expect(a.userId).toBeTruthy();
    const app = await rawClient("app");
    const batch = await rawClient("batch");
    try {
      await expect(app.query(`SELECT * FROM trusted_devices`)).rejects.toThrow(/permission denied/);
      await expect(app.query(`UPDATE trusted_devices SET "revokedAt" = NULL`)).rejects.toThrow(/permission denied/);
      await expect(app.query(`DELETE FROM trusted_devices`)).rejects.toThrow(/permission denied/);
      await expect(batch.query(`SELECT * FROM trusted_devices`)).rejects.toThrow(/permission denied/);
      const priv = (await app.query(
        `SELECT p.proname, has_function_privilege('talmo_app', p.oid, 'EXECUTE') AS app, has_function_privilege('talmo_batch', p.oid, 'EXECUTE') AS batch, has_function_privilege('public', p.oid, 'EXECUTE') AS pub
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'app_auth' AND p.proname LIKE 'trusted_device_%' ORDER BY 1`,
      )).rows;
      expect(priv).toEqual([
        { proname: "trusted_device_authenticate", app: true, batch: false, pub: false },
        { proname: "trusted_device_issue", app: true, batch: false, pub: false },
        { proname: "trusted_device_revoke", app: true, batch: false, pub: false },
        { proname: "trusted_device_session_valid", app: true, batch: false, pub: false },
      ]);
    } finally {
      await app.end();
      await batch.end();
    }
  });

  it("別の法人の従業員の端末は、他の法人の利用者として復旧されない(復旧はその端末の持ち主だけ)", async () => {
    await enrollTwoFactor(d.users.uEmpB.id).then((e) => tf.set(d.users.uEmpB.id, e));
    const a = await loginWithSecondFactor("emp-a1", { remember: true });
    const b = await loginWithSecondFactor("emp-b1", { remember: true });
    const jar = browserWithDevice(a.jar);
    expect((await restore(jar)).status).toBe(200);
    expect((await decryptSession(jar.get(SESSION)!.value))!.userId).toBe(a.userId);
    expect(b.userId).not.toBe(a.userId);
  });
});

describe("退行: 端末を保持しない通常のログインとログアウト", () => {
  it("保持なしのログイン・ログアウトは従来どおり。端末保持のCookieは付かず、復旧もできない", async () => {
    const a = await loginWithSecondFactor("emp-a1");
    expect(a.jar.has(SESSION)).toBe(true);
    const out = await as(a.jar, () => logoutPOST(post("/api/auth/logout", {})));
    expect(out.status).toBe(200);
    expect(a.jar.has(SESSION)).toBe(false);
    expect((await restore(new Map())).status).toBe(401);
    expect(await deviceRows()).toHaveLength(0);
  });

  it("保持した従業員でも、パスワードログインは従来どおり第二要素を要求する(保持はパスワードの代わりではない)", async () => {
    const a = await loginWithSecondFactor("emp-a1", { remember: true });
    const jar = browserWithDevice(a.jar);
    const login = await as(jar, () => loginPOST(post("/api/auth/login", { loginId: "emp-a1", password: DEMO_PASSWORD })));
    expect((await bodyOf(login)).next).toBe("/login/two-factor");
    expect((await decryptSession(jar.get(SESSION)!.value))!.tf).toBe(false);
  });
});

describe("safeRelativeNext(単体)", () => {
  it("同一オリジンの相対パスだけを通し、クエリは維持し、フラグメントは受けない", () => {
    expect(safeRelativeNext("/talmo/employee?tab=prefs")).toBe("/talmo/employee?tab=prefs");
    expect(safeRelativeNext("/")).toBe("/");
    for (const bad of [undefined, null, 1, "", "talmo", "//x", "/\\x", "/x#y", "/login", "/login/two-factor", "/api/x", "/.//evil.example", "/..//evil.example/x", "/a/..//evil.example", "/a b", "/a\nb", "/" + "a".repeat(2100), "javascript:alert(1)", "http://x/"]) {
      expect(safeRelativeNext(bad)).toBeNull();
    }
  });
});
