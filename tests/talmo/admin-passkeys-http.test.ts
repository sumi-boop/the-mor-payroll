/**
 * 店長・給与担当のパスキーのHTTP経路(実ルートハンドラ + 実DB + talmo_app/RLS + @simplewebauthn/server)。
 * ブラウザの代わりに仮想認証器(tests/talmo/virtualAuthenticator.ts)が、正しい応答と、壊した応答(別origin・別RP・UVなし・署名不正・カウンター後退など)を作る。
 * Cookie(next/headers)だけをメモリ上の実装に差し替える。
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { AsyncLocalStorage } from "node:async_hooks";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => {
  process.env.SESSION_SECRET = "phase-b-test-secret-phase-b-test-secret";
  process.env.TALMO_WEBAUTHN_RP_ID = "localhost";
  process.env.TALMO_WEBAUTHN_ORIGINS = "http://localhost:3000";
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
import { POST as loginPOST } from "@/app/api/auth/login/route";
import { GET as talmoGET, POST as talmoPOST } from "@/app/api/talmo/[...path]/route";
import { POST as verifyPOST } from "@/app/api/auth/two-factor/verify/route";
import { POST as setupStartPOST } from "@/app/api/auth/two-factor/setup/start/route";
import { GET as statusGET } from "@/app/api/auth/two-factor/status/route";
import { POST as regOptionsPOST } from "@/app/api/auth/two-factor/passkey/register/options/route";
import { POST as regVerifyPOST } from "@/app/api/auth/two-factor/passkey/register/verify/route";
import { POST as authOptionsPOST } from "@/app/api/auth/two-factor/passkey/authenticate/options/route";
import { POST as authVerifyPOST } from "@/app/api/auth/two-factor/passkey/authenticate/verify/route";
import { POST as revokePOST } from "@/app/api/auth/two-factor/passkey/revoke/route";
import { enrollTwoFactor } from "./twoFactorFixture";
import { VirtualAuthenticator, type Tamper } from "./virtualAuthenticator";

h.als = new AsyncLocalStorage<Map<string, string>>();
let d: Demo;
beforeEach(async () => {
  process.env.TALMO_WEBAUTHN_RP_ID = "localhost";
  process.env.TALMO_WEBAUTHN_ORIGINS = "http://localhost:3000";
  resetRateLimits();
  await resetDb();
  d = await seedDemo(admin, { realHash: true });
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(async () => {
  await disconnectAll();
});

const P = "/api/auth/two-factor/passkey";
const post = (url: string, body: unknown) =>
  new NextRequest(`http://localhost${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const get = (url: string) => new NextRequest(`http://localhost${url}`);
const ctx = (path: string) => ({ params: Promise.resolve({ path: path.split("/") }) });
type Jar = Map<string, string>;
const as = <T>(jar: Jar, fn: () => Promise<T>) => h.als!.run(jar, fn);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (r: Response) => (await r.json()) as any;

async function login(loginId: string) {
  const jar: Jar = new Map();
  const res = await as(jar, () => loginPOST(post("/api/auth/login", { loginId, password: DEMO_PASSWORD })));
  return { jar, res, body: res.status === 200 ? await json(res.clone()) : {} };
}
const me = (jar: Jar) => as(jar, () => talmoGET(get("/api/talmo/me"), ctx("me")));
const finalize = async (jar: Jar) => json(await as(jar, () => talmoPOST(post("/api/talmo/payroll/finalize", { runId: "none" }), ctx("payroll/finalize"))));
const status = async (jar: Jar) => json(await as(jar, () => statusGET(get("/api/auth/two-factor/status"))));

const regOptions = (jar: Jar, password = DEMO_PASSWORD) => as(jar, () => regOptionsPOST(post(`${P}/register/options`, { password })));
const regVerify = (jar: Jar, response: unknown, label?: string) => as(jar, () => regVerifyPOST(post(`${P}/register/verify`, { response, ...(label !== undefined ? { label } : {}) })));
const authOptions = (jar: Jar, purpose: "login" | "step_up") => as(jar, () => authOptionsPOST(post(`${P}/authenticate/options`, { purpose })));
const authVerify = (jar: Jar, purpose: "login" | "step_up", response: unknown) => as(jar, () => authVerifyPOST(post(`${P}/authenticate/verify`, { purpose, response })));

/** 登録を最後まで通す(パスワード → options → 仮想認証器 → verify)。失敗の応答を見たいときは tamper を渡す */
async function register(jar: Jar, va: VirtualAuthenticator, opts: { label?: string; tamper?: Tamper } = {}) {
  const o = await regOptions(jar);
  if (o.status !== 200) return { optionsRes: o, res: o };
  const { options } = await json(o);
  const res = await regVerify(jar, va.create(options, opts.tamper), opts.label);
  return { optionsRes: o, res };
}
/** パスキーでの確認を最後まで通す */
async function authenticate(jar: Jar, va: VirtualAuthenticator, userId: string, purpose: "login" | "step_up", tamper: Tamper = {}) {
  const o = await authOptions(jar, purpose);
  if (o.status !== 200) return { optionsRes: o, res: o };
  const { options } = await json(o);
  const res = await authVerify(jar, purpose, va.get(options, userId, tamper));
  return { optionsRes: o, res, options };
}
const enrolledPayA = async () => {
  const va = new VirtualAuthenticator();
  const a = await login("pay-a");
  expect((await register(a.jar, va)).res.status).toBe(200);
  return { va, a };
};

describe("新規の特権アカウント: パスワードの直後にパスキーで設定する(bootstrap)", () => {
  it("パスワード再確認 → options → 仮想認証器 → verify で有効化され、業務へ進める。公開鍵などは画面用の応答に含めない", async () => {
    const a = await login("pay-a");
    expect(a.body.next).toBe("/account/two-factor");
    expect((await me(a.jar)).status).not.toBe(200);
    // パスワードが違えば発行しない
    expect((await regOptions(a.jar, "wrong-password-xx")).status).toBe(400);
    const va = new VirtualAuthenticator();
    const { res } = await register(a.jar, va, { label: "事務所のPC" });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.mode).toBe("bootstrap");
    expect(body.passkeys).toHaveLength(1);
    expect(JSON.stringify(body)).not.toContain(va.id); // credentialId は画面用の応答に出さない
    expect(body.passkeys[0]).toMatchObject({ label: "事務所のPC", usable: true });
    expect(Object.keys(body.passkeys[0]).sort()).toEqual(["backedUp", "createdAt", "deviceType", "id", "label", "lastUsedAt", "usable"]);
    expect((await me(a.jar)).status).toBe(200);
    // 回復コードは発行しない(パスキー単独)。バージョンが上がり、監査に残る
    expect(await admin.twoFactorRecoveryCode.count({ where: { userId: d.users.payA.id } })).toBe(0);
    expect((await admin.user.findUniqueOrThrow({ where: { id: d.users.payA.id } })).twoFactorVersion).toBe(1);
    const actions = (await admin.auditLog.findMany({ where: { userId: d.users.payA.id }, orderBy: { createdAt: "asc" } })).map((x) => x.action);
    expect(actions).toEqual(expect.arrayContaining(["passkey_registration_started", "passkey_registered"]));
    const st = await status(a.jar);
    expect(st).toMatchObject({ passkeyCapable: true, webauthnAvailable: true, enabled: false, methods: { passkey: true, totp: false } });
  });

  it("ラベルは40文字・制御文字なしに整える", async () => {
    const a = await login("pay-a");
    const { res } = await register(a.jar, new VirtualAuthenticator(), { label: `  ${"あ".repeat(80)}\u0000\n  ` });
    expect(res.status).toBe(200);
    const label = (await json(res)).passkeys[0].label as string;
    expect(Array.from(label)).toHaveLength(40);
    expect(label).not.toMatch(/[\u0000-\u001f]/);
  });

  it("パスキーだけの店長: 次のログインはパスキーで確認するまで業務に進めず、TOTPの経路は使えない。成功すると進めてカウンターが進む", async () => {
    const { va } = await enrolledPayA();
    const b = await login("pay-a");
    expect(b.body.next).toBe("/login/two-factor");
    expect((await me(b.jar)).status).not.toBe(200);
    expect((await as(b.jar, () => talmoPOST(post("/api/talmo/payroll/finalize", { runId: "none" }), ctx("payroll/finalize")))).status).toBeGreaterThanOrEqual(401);
    // TOTP の確認は「未設定」で失敗する
    expect((await as(b.jar, () => verifyPOST(post("/api/auth/two-factor/verify", { code: "123456" })))).status).toBe(400);
    expect((await status(b.jar))).toMatchObject({ state: "verify_required", methods: { passkey: true, totp: false } });
    // 用途が違うチャレンジは発行できない(ログイン前の step_up は不可)
    expect((await authOptions(b.jar, "step_up")).status).toBe(403);
    const r = await authenticate(b.jar, va, d.users.payA.id, "login");
    expect(r.res.status).toBe(200);
    expect((await me(b.jar)).status).toBe(200);
    const key = await admin.adminPasskey.findFirstOrThrow({ where: { userId: d.users.payA.id } });
    expect(Number(key.counter)).toBe(1);
    expect(key.lastUsedAt).not.toBeNull();
    // ログインの完了で step-up も更新される(直後の高感度操作は step-up で止まらない)
    expect((await finalize(b.jar)).code).not.toBe("step_up_required");
  });

  it("同じ応答の再送(リプレイ)・別のログインで取ったチャレンジへの流用は拒否される", async () => {
    const { va } = await enrolledPayA();
    const b = await login("pay-a");
    const o1 = await json(await authOptions(b.jar, "login"));
    const resp = va.get(o1.options, d.users.payA.id);
    expect((await authVerify(b.jar, "login", resp)).status).toBe(200);
    // 別のログインで、同じ応答を送る
    const c = await login("pay-a");
    await authOptions(c.jar, "login");
    expect((await authVerify(c.jar, "login", resp)).status).toBe(400);
    expect((await me(c.jar)).status).not.toBe(200);
    // チャレンジは消費済み: 同じログインで、正しい応答を作り直して送っても(新しいoptionsなしでは)通らない
    const resp2 = va.get(o1.options, d.users.payA.id);
    expect((await authVerify(c.jar, "login", resp2)).status).toBe(400);
  });

  it.each<[string, Tamper]>([
    ["別のorigin", { origin: "https://evil.example" }],
    ["別のRP ID", { rpId: "evil.example" }],
    ["ユーザー検証なし(UVフラグ)", { noUserVerification: true }],
    ["ユーザー存在確認なし(UPフラグ)", { noUserPresence: true }],
    ["署名の改ざん", { badSignature: true }],
    ["別のチャレンジ", { challenge: "A".repeat(43) }],
    ["clientData の type 違い", { type: "webauthn.create" }],
    ["別の利用者の userHandle", { userHandle: Buffer.from("someone-else-user-id", "utf8").toString("base64url") }],
    ["カウンターの後退(同値)", { counter: 0 }],
  ])("パスキーでのログイン確認: %s は拒否され、チャレンジは使い切りになる", async (_name, tamper) => {
    const { va } = await enrolledPayA();
    const ok = await login("pay-a");
    expect((await authenticate(ok.jar, va, d.users.payA.id, "login")).res.status).toBe(200); // カウンターを1にしておく
    const b = await login("pay-a");
    const r = await authenticate(b.jar, va, d.users.payA.id, "login", { ...tamper });
    expect(r.res.status).toBe(400);
    expect((await me(b.jar)).status).not.toBe(200);
    // 同じチャレンジに正しい応答を作り直しても通らない(失敗でも消費済み)
    const retry = va.get(r.options, d.users.payA.id);
    expect((await authVerify(b.jar, "login", retry)).status).toBe(400);
    expect((await me(b.jar)).status).not.toBe(200);
    expect(await admin.auditLog.count({ where: { userId: d.users.payA.id, action: "passkey_verify_failed" } })).toBeGreaterThanOrEqual(1);
  });

  it("別の利用者・別法人の資格情報では確認できない(自分の登録した資格情報だけ)", async () => {
    const { va } = await enrolledPayA();
    const other = new VirtualAuthenticator();
    const pb = await login("pay-b");
    expect((await register(pb.jar, other)).res.status).toBe(200);
    // 給与担当Bの認証器で、給与担当Aのログインを確認しようとする
    const b = await login("pay-a");
    const r = await authenticate(b.jar, other, d.users.payA.id, "login");
    expect(r.res.status).toBe(400);
    expect((await me(b.jar)).status).not.toBe(200);
    // Aの認証器なら通る
    expect((await authenticate(b.jar, va, d.users.payA.id, "login")).res.status).toBe(200);
    // 同じ認証器(同じ credentialId)を別の利用者に登録することはできない
    const dup = await register((await login("pay-b")).jar, va);
    expect(dup.res.status).toBe(403); // pay-b はすでに第二要素(パスキー)があるため、パスワードだけの bootstrap にならない(verify_required)
    const mgr = await login("mgr-a1");
    expect((await register(mgr.jar, va)).res.status).toBe(400); // 重複(credentialId は全体で一意)
    expect((await me(mgr.jar)).status).not.toBe(200);
  });

  it("登録の応答も、別origin・別RP・UVなしは拒否され、資格情報は残らない", async () => {
    for (const tamper of [{ origin: "https://evil.example" }, { rpId: "evil.example" }, { noUserVerification: true }, { noUserPresence: true }] as Tamper[]) {
      const a = await login("pay-a");
      const { res } = await register(a.jar, new VirtualAuthenticator(), { tamper });
      expect(res.status, JSON.stringify(tamper)).toBe(400);
      expect((await me(a.jar)).status).not.toBe(200);
      expect(await admin.adminPasskey.count()).toBe(0);
    }
    // チャレンジなしの登録の応答(options を取っていない)は拒否
    const a = await login("pay-a");
    const fake = new VirtualAuthenticator().create({ challenge: "A".repeat(43), rp: { id: "localhost" } });
    expect((await regVerify(a.jar, fake)).status).toBe(400);
  });
});

describe("すでにTOTPがある場合の追加(step-upが必要)", () => {
  it("2FA未完了のセッション(パスワードだけ)では登録できない。TOTP確認後(step-up新鮮)なら追加できる", async () => {
    const e = await enrollTwoFactor(d.users.payA.id);
    const a = await login("pay-a");
    expect(a.body.next).toBe("/login/two-factor");
    expect((await regOptions(a.jar)).status).toBe(403); // パスワードだけでは追加できない(bootstrap にならない)
    expect((await as(a.jar, () => verifyPOST(post("/api/auth/two-factor/verify", { code: e.code() })))).status).toBe(200);
    const va = new VirtualAuthenticator();
    const { res } = await register(a.jar, va);
    expect(res.status).toBe(200);
    expect((await json(res)).mode).toBe("add");
    // 追加後は他端末のセッションが失効し、TOTP も引き続き使える(移行・復旧)
    expect((await me(a.jar)).status).toBe(200);
    const b = await login("pay-a");
    expect((await status(b.jar)).methods).toEqual({ passkey: true, totp: true });
  });

  it("step-upが切れたセッションは403(step_up_required)。パスキーで確認し直すと追加できる。TOTPの追加(パスキーだけの利用者)も同様", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date() });
    const e = await enrollTwoFactor(d.users.payA.id);
    const a = await login("pay-a");
    await as(a.jar, () => verifyPOST(post("/api/auth/two-factor/verify", { code: e.code() })));
    vi.setSystemTime(Date.now() + 11 * 60 * 1000);
    const stale = await regOptions(a.jar);
    expect(stale.status).toBe(403);
    expect((await json(stale)).code).toBe("step_up_required");
    vi.setSystemTime(Date.now() + 30_000);
    expect((await as(a.jar, () => verifyPOST(post("/api/auth/two-factor/verify", { code: e.code(Date.now()) })))).status).toBe(200);
    const va = new VirtualAuthenticator();
    expect((await register(a.jar, va)).res.status).toBe(200);

    // パスキーだけの利用者(TOTPを消す): 11分後は、TOTP設定の開始も登録も step-up が要る
    await admin.$executeRaw`DELETE FROM two_factor_recovery_codes WHERE "userId" = ${d.users.payA.id}`;
    await admin.$executeRaw`DELETE FROM user_two_factor WHERE "userId" = ${d.users.payA.id}`;
    const b = await login("pay-a");
    expect((await authenticate(b.jar, va, d.users.payA.id, "login")).res.status).toBe(200);
    vi.setSystemTime(Date.now() + 11 * 60 * 1000);
    const totpStart = await as(b.jar, () => setupStartPOST(post("/api/auth/two-factor/setup/start", { password: DEMO_PASSWORD })));
    expect(totpStart.status).toBe(403);
    expect((await json(totpStart)).code).toBe("step_up_required");
    expect((await regOptions(b.jar)).status).toBe(403);
    // パスキーで step-up → TOTP設定の開始・登録が通る
    expect((await authenticate(b.jar, va, d.users.payA.id, "step_up")).res.status).toBe(200);
    expect((await as(b.jar, () => setupStartPOST(post("/api/auth/two-factor/setup/start", { password: DEMO_PASSWORD })))).status).toBe(200);
    expect((await regOptions(b.jar)).status).toBe(200);
  });

  it("step_up の確認はログイン待ち(verify_required)では使えず、login の確認は完了済みセッションでは使えない", async () => {
    const { va } = await enrolledPayA();
    const done = await login("pay-a");
    await authenticate(done.jar, va, d.users.payA.id, "login");
    expect((await authOptions(done.jar, "login")).status).toBe(403);
    expect((await authOptions(done.jar, "step_up")).status).toBe(200);
    const pending = await login("pay-a");
    expect((await authOptions(pending.jar, "step_up")).status).toBe(403);
  });
});

describe("失効・版・ロール・設定", () => {
  it("パスキーの追加で他端末のセッションが失効する。削除はパスワード+直近のstep-upが要り、最後の第二要素は削除できない", async () => {
    const { va, a } = await enrolledPayA();
    const other = await login("pay-a");
    await authenticate(other.jar, va, d.users.payA.id, "login");
    expect((await me(other.jar)).status).toBe(200);
    const va2 = new VirtualAuthenticator();
    expect((await register(a.jar, va2, { label: "予備" })).res.status).toBe(200);
    expect((await me(other.jar)).status).toBe(401); // twoFactorVersion が上がった
    expect((await me(a.jar)).status).toBe(200);
    const keys = (await status(a.jar)).passkeys as { id: string; label: string }[];
    expect(keys).toHaveLength(2);
    const revoke = (id: string, password = DEMO_PASSWORD) => as(a.jar, () => revokePOST(post(`${P}/revoke`, { passkeyId: id, password })));
    expect((await revoke(keys[0].id, "wrong-password-xx")).status).toBe(400);
    expect((await revoke("no-such-id")).status).toBe(404);
    expect((await revoke(keys[0].id)).status).toBe(200);
    // 失効したパスキーではログインできない。残りのパスキーでは入れる
    const c = await login("pay-a");
    expect((await authenticate(c.jar, va, d.users.payA.id, "login")).res.status).toBe(400);
    expect((await authenticate(c.jar, va2, d.users.payA.id, "login")).res.status).toBe(200);
    // 最後の1つは削除できない(特権ロール)
    const last = (await status(c.jar)).passkeys[0].id as string;
    const lastRes = await as(c.jar, () => revokePOST(post(`${P}/revoke`, { passkeyId: last, password: DEMO_PASSWORD })));
    expect(lastRes.status).toBe(400);
    expect((await json(lastRes)).code).toBe("last_factor");
    expect(await admin.adminPasskey.count({ where: { userId: d.users.payA.id, revokedAt: null } })).toBe(1);
    expect(await admin.auditLog.count({ where: { action: "passkey_revoked", userId: d.users.payA.id } })).toBe(1);
  });

  it("TOTPが残っていれば、最後のパスキーも削除できる(認証アプリに戻れる)", async () => {
    const e = await enrollTwoFactor(d.users.payA.id);
    const a = await login("pay-a");
    await as(a.jar, () => verifyPOST(post("/api/auth/two-factor/verify", { code: e.code() })));
    expect((await register(a.jar, new VirtualAuthenticator())).res.status).toBe(200);
    const id = (await status(a.jar)).passkeys[0].id as string;
    expect((await as(a.jar, () => revokePOST(post(`${P}/revoke`, { passkeyId: id, password: DEMO_PASSWORD })))).status).toBe(200);
    expect(await admin.adminPasskey.count({ where: { revokedAt: null } })).toBe(0);
  });

  it("設定が無い(RP ID・originが未設定または不正)と、登録も確認もできず(503)、パスキーだけの利用者は業務に進めない(fail closed)", async () => {
    const { va } = await enrolledPayA();
    delete process.env.TALMO_WEBAUTHN_RP_ID;
    delete process.env.TALMO_WEBAUTHN_ORIGINS;
    const b = await login("pay-a");
    expect((await authOptions(b.jar, "login")).status).toBe(503);
    expect((await me(b.jar)).status).not.toBe(200);
    expect((await status(b.jar)).methods.passkey).toBe(false);
    const fresh = await login("pay-b");
    expect((await regOptions(fresh.jar)).status).toBe(503);
    // 不正な設定(originがRP IDの外)も使えない
    process.env.TALMO_WEBAUTHN_RP_ID = "localhost";
    process.env.TALMO_WEBAUTHN_ORIGINS = "http://evil.example";
    expect((await authOptions(b.jar, "login")).status).toBe(503);
    // 設定が戻れば使える(資格情報は消えていない)
    process.env.TALMO_WEBAUTHN_ORIGINS = "http://localhost:3000";
    expect((await authenticate(b.jar, va, d.users.payA.id, "login")).res.status).toBe(200);
  });

  it("RP IDを変えると、以前のRP IDで登録したパスキーは使えない(登録時のRP IDに固定)", async () => {
    await enrolledPayA();
    process.env.TALMO_WEBAUTHN_RP_ID = "talmo.test";
    process.env.TALMO_WEBAUTHN_ORIGINS = "http://localhost:3000";
    const b = await login("pay-a");
    // RP ID が合わない origin の設定は不正扱い(503)
    expect((await authOptions(b.jar, "login")).status).toBe(503);
    process.env.TALMO_WEBAUTHN_ORIGINS = "https://app.talmo.test";
    const o = await authOptions(b.jar, "login");
    expect(o.status).toBe(400); // 使えるパスキーがない
    expect((await status(b.jar)).methods.passkey).toBe(false);
  });

  it("従業員にはパスキーを登録させない(403)。パスワードだけ・登録済みのTOTPは従来どおり", async () => {
    const a = await login("emp-a1");
    expect(a.body.next).toBe("/");
    expect((await me(a.jar)).status).toBe(200);
    expect((await regOptions(a.jar)).status).toBe(403);
    expect((await authOptions(a.jar, "step_up")).status).toBe(400); // 登録なし
    const st = await status(a.jar);
    expect(st.passkeyCapable).toBe(false);
    expect(st.passkeys).toEqual([]);
    // 既存のTOTP利用者(従業員)は変わらない
    const e = await enrollTwoFactor(d.users.uEmp2.id);
    const b = await login("emp-a2");
    expect(b.body.next).toBe("/login/two-factor");
    expect((await as(b.jar, () => verifyPOST(post("/api/auth/two-factor/verify", { code: e.code() })))).status).toBe(200);
    expect((await me(b.jar)).status).toBe(200);
  });

  it("入力の境界: 大きすぎる本文は413、余計な項目・形式不正は400。未認証は401", async () => {
    const a = await login("pay-a");
    const huge = { response: { id: "A".repeat(600), rawId: "A".repeat(600), type: "public-key" } };
    expect((await as(a.jar, () => regVerifyPOST(post(`${P}/register/verify`, huge)))).status).toBe(400);
    const big = await as(a.jar, () => regVerifyPOST(new NextRequest("http://localhost/x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ junk: "x".repeat(40_000) }) })));
    expect(big.status).toBe(413);
    expect((await as(a.jar, () => regOptionsPOST(post(`${P}/register/options`, { password: "x", extra: 1 })))).status).toBe(400);
    const emp = await login("emp-a1"); // 状態は ok(本文の検査まで進む)
    expect((await as(emp.jar, () => authOptionsPOST(post(`${P}/authenticate/options`, { purpose: "register" })))).status).toBe(400);
    expect((await as(new Map(), () => regOptionsPOST(post(`${P}/register/options`, { password: DEMO_PASSWORD })))).status).toBe(401);
    // 同一オリジンでない要求は拒否
    const cross = new NextRequest("http://localhost/x", { method: "POST", headers: { "content-type": "application/json", origin: "https://evil.example", host: "localhost" }, body: JSON.stringify({ password: DEMO_PASSWORD }) });
    expect((await as(a.jar, () => regOptionsPOST(cross))).status).toBe(403);
  });

  it("2FAの緊急解除(break-glass の変更関数)はパスキーも消し、版を上げる。以後は設定が必要な状態に戻る", async () => {
    const { a } = await enrolledPayA();
    expect((await me(a.jar)).status).toBe(200);
    await admin.$queryRaw`SELECT app_private.break_glass_mutate(${d.companyA.id}, ${d.users.payA.id}, 'reset_two_factor', 'パスキー紛失のため(試験)', 'TEST-001', 'tester', ${"0".repeat(32)}, ${"a".repeat(64)}, ${"b".repeat(64)}, now())`;
    expect(await admin.adminPasskey.count({ where: { userId: d.users.payA.id } })).toBe(0);
    expect((await me(a.jar)).status).toBe(401); // 版が上がり失効
    const b = await login("pay-a");
    expect(b.body.next).toBe("/account/two-factor");
    expect((await me(b.jar)).status).not.toBe(200);
  });
});
