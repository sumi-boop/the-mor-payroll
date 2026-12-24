/**
 * 課金のHTTP層の統合試験(ローカル使い捨てPostgreSQL + Stripeの差し替え)。実際のStripeには接続しない。
 * Checkout/Portal(給与担当だけ・法人はActorで決定)/ 設定不備のfail closed / Webhook(署名・冪等・順不同・各イベント)/
 * 利用制限(TALMO_ENFORCE_SUBSCRIPTION)/ ヘルスチェック。
 */
import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from "vitest";
import Stripe from "stripe";
import { freshWorld, admin, disconnectAll, db, type World } from "../talmo/fixture";
import { appPrisma } from "../testDb";
import type { Actor } from "@/lib/talmo/authz";
import type { StripeLike } from "@/lib/billing/types";

// ルートの prisma はアプリ通常ロール(talmo_app)の試験接続に固定。認証は試験ごとに差し替える
let sessionUserId: string | null = null;
vi.mock("@/lib/db", async () => ({ prisma: (await import("../testDb")).appPrisma }));
// 業務APIのルートは getPersonalAwareSession(ValidatedSession) と DB の sessionVersion との一致で Actor を引く。課金ルートは getOptionalSession
const mockSession = () => ({ userId: sessionUserId as string, role: "payroll", sessionVersion: 0, twoFactorVersion: 0, tf: true, stepUpAt: null });
vi.mock("@/lib/auth/dal", () => ({
  getOptionalSession: async () => (sessionUserId ? mockSession() : null),
  getPersonalAwareSession: async () =>
    sessionUserId ? { session: mockSession(), state: "ok", twoFactorEnabled: true, totpEnabled: true, passkeyCount: 0, companyId: null, payrollAccess: false } : null,
  getPartialSession: async () => null,
}));

import { createCheckout, createPortal, getBillingStatus } from "@/lib/billing/service";
import { enforceSubscription } from "@/lib/billing/enforce";
import { handleWebhook } from "@/lib/billing/webhook";
import { checkHealth } from "@/lib/billing/health";
import { POST as checkoutRoute } from "@/app/api/billing/checkout/route";
import { POST as portalRoute } from "@/app/api/billing/portal/route";
import { GET as statusRoute } from "@/app/api/billing/status/route";
import { POST as webhookRoute } from "@/app/api/stripe/webhook/route";
import { GET as healthRoute } from "@/app/api/health/route";
import { GET as talmoGet } from "@/app/api/talmo/[...path]/route";
import { NextRequest } from "next/server";

// 実値に見える文字列をソースへ書かない(ダミーは実行時に組み立てる)
const fake = (prefix: string) => prefix + "a1B2c3D4e5F6g7H8i9J0";
const KEY = fake("rk_test_");
const WHSEC = fake("whsec_");
const ENV = {
  STRIPE_RESTRICTED_KEY: KEY,
  STRIPE_WEBHOOK_SECRET: WHSEC,
  STRIPE_STANDARD_PRICE_ID: "price_std_1",
  STRIPE_PRO_PRICE_ID: "price_pro_1",
  TALMO_PUBLIC_BASE_URL: "https://talmo.example.com",
  TALMO_LEGAL_APPROVED: "true",
  TALMO_ENFORCE_SUBSCRIPTION: "true",
};

let w: World;
beforeEach(async () => {
  w = await freshWorld();
  sessionUserId = null;
  for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
});
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  await disconnectAll();
});

/** Stripeの差し替え。呼ばれた内容を記録する */
function fakeStripe(opts: { failCreate?: boolean; noUrl?: boolean; charges?: Record<string, string | null> } = {}) {
  const calls = { create: [] as { params: Record<string, unknown>; options?: { idempotencyKey?: string } }[], expire: [] as string[], portal: [] as Record<string, unknown>[], retrieve: [] as string[] };
  let n = 0;
  const s: StripeLike = {
    checkout: {
      sessions: {
        create: async (params, options) => {
          calls.create.push({ params, options });
          if (opts.failCreate) throw new Error("stripe down");
          n += 1;
          return { id: `cs_test_${Date.now().toString(36)}${n}`, url: opts.noUrl ? null : `https://checkout.stripe.test/c/${n}` };
        },
        expire: async (id) => void calls.expire.push(id),
      },
    },
    billingPortal: { sessions: { create: async (p) => (calls.portal.push(p), { url: "https://billing.stripe.test/p/1" }) } },
    charges: { retrieve: async (id) => (calls.retrieve.push(id), { customer: opts.charges?.[id] ?? null }) },
  };
  return { s, calls, deps: { stripe: () => s } };
}

const A = () => w.d.companyA.id;
const B = () => w.d.companyB.id;
const sessionCount = () => admin.billingCheckoutSession.count();
const acct = (companyId: string) => admin.billingAccount.findUnique({ where: { companyId } });

// --- Webhookの組み立て ---
let seq = 0;
const nowSec = () => Math.floor(Date.now() / 1000) - 1800;
function signedRequest(event: object, secret = WHSEC, tamper = false) {
  const payload = JSON.stringify(event);
  const header = Stripe.webhooks.generateTestHeaderString({ payload, secret });
  return new NextRequest("https://talmo.example.com/api/stripe/webhook", {
    method: "POST",
    headers: { "stripe-signature": header, "content-type": "application/json" },
    body: tamper ? payload.replace("evt_", "evt_x") : payload,
  });
}
const mkEvent = (type: string, object: object, created: number) => ({ id: `evt_t${Date.now().toString(36)}${++seq}`, object: "event", type, created, livemode: false, data: { object } });
const post = async (e: object) => (await webhookRoute(signedRequest(e))) as Response;

async function begin(plan: "STANDARD" | "PRO" = "STANDARD", actor: Actor = w.payA) {
  const f = fakeStripe();
  const r = await createCheckout(db, actor, plan, f.deps);
  const rec = await admin.billingCheckoutSession.findFirstOrThrow({ where: { companyId: actor.companyId }, orderBy: { createdAt: "desc" } });
  return { ...f, r, rec };
}
const ids = () => ({ cus: `cus_${Date.now().toString(36)}${++seq}`, sub: `sub_${Date.now().toString(36)}${++seq}` });
const subObj = (sub: string, cus: string, o: { price?: string; status?: string; cancel?: boolean } = {}) => ({
  id: sub, customer: cus, status: o.status ?? "active", cancel_at_period_end: o.cancel ?? false,
  items: { data: [{ quantity: 1, price: { id: o.price ?? "price_std_1" }, current_period_end: nowSec() + 86400 * 30 }] },
});

/** 契約を有効化する(Checkout完了 → 契約更新)。以後の試験の土台 */
async function activate(plan: "STANDARD" | "PRO" = "STANDARD", actor: Actor = w.payA, t = nowSec()) {
  const c = await begin(plan, actor);
  const { cus, sub } = ids();
  const sessionId = (await admin.billingCheckoutSession.findUniqueOrThrow({ where: { id: c.rec.id } })).stripeSessionId!;
  expect((await post(mkEvent("checkout.session.completed", { id: sessionId, mode: "subscription", client_reference_id: c.rec.id, customer: cus, subscription: sub }, t))).status).toBe(200);
  const price = plan === "PRO" ? "price_pro_1" : "price_std_1";
  expect((await post(mkEvent("customer.subscription.updated", subObj(sub, cus, { price }), t + 5))).status).toBe(200);
  return { cus, sub, t, rec: c.rec };
}

describe("Checkout: 給与担当だけ・法人はログイン本人から決まる", () => {
  it("給与担当は作成できる。DBに記録→Stripe→Session ID記録(open)。パラメータはStripe実装ルール通り", async () => {
    const { calls, r, rec } = await begin("PRO");
    expect(r.url).toMatch(/^https:\/\/checkout\.stripe\.test\//);
    expect(rec).toMatchObject({ companyId: A(), userId: w.payA.userId, plan: "PRO", status: "open" });
    expect(rec.stripeSessionId).toMatch(/^cs_/);

    expect(calls.create).toHaveLength(1);
    const p = calls.create[0].params;
    expect(p).toMatchObject({
      mode: "subscription",
      line_items: [{ price: "price_pro_1", quantity: 1 }],
      client_reference_id: rec.id,
      success_url: "https://talmo.example.com/billing/success",
      cancel_url: "https://talmo.example.com/billing/cancel",
      consent_collection: { terms_of_service: "required" },
    });
    expect(p.integration_identifier).toMatch(/^talmo_web_[a-z]{8}$/);
    expect(calls.create[0].options?.idempotencyKey).toBe(rec.id);
    // 渡さないもの: 支払方法の固定・無料トライアル・自動税計算・顧客のメール(個人情報)・metadata(権限の根拠にしない)
    for (const k of ["payment_method_types", "automatic_tax", "customer_email", "metadata", "subscription_data"]) expect(p).not.toHaveProperty(k);
    expect(JSON.stringify(p)).not.toMatch(/trial/i);
    expect(JSON.stringify(p)).not.toContain(A());
  });

  it("給与担当以外(従業員・店長)は403で、Stripeにも記録にも触れない", async () => {
    for (const actor of [w.emp1, w.mgr1]) {
      const f = fakeStripe();
      await expect(createCheckout(db, actor, "STANDARD", f.deps)).rejects.toMatchObject({ status: 403 });
      expect(f.calls.create).toHaveLength(0);
    }
    expect(await sessionCount()).toBe(0);
  });

  it("プランの値が不正なら400(Stripeに触れない)", async () => {
    const f = fakeStripe();
    for (const bad of ["ENTERPRISE", "", null, undefined, 1, { plan: "PRO" }]) await expect(createCheckout(db, w.payA, bad, f.deps)).rejects.toMatchObject({ status: 400 });
    expect(f.calls.create).toHaveLength(0);
    expect(await sessionCount()).toBe(0);
  });

  it("body/queryに別法人のIDを入れても、ログイン本人の法人に作られる(bodyの余計なキーは400)", async () => {
    sessionUserId = w.payA.userId;
    const mk = (body: unknown, qs = "") =>
      new NextRequest(`https://talmo.example.com/api/billing/checkout${qs}`, { method: "POST", headers: { "content-type": "application/json", origin: "https://talmo.example.com", host: "talmo.example.com" }, body: JSON.stringify(body) });
    // 余計なキー(companyId)は受け付けない
    const bad = await checkoutRoute(mk({ plan: "STANDARD", companyId: B() }));
    expect(bad.status).toBe(400);
    expect(await sessionCount()).toBe(0);
    // queryの法人IDは読まれない。Stripeはルートでは本物だが、設定不備(下)で停止する前に法人が決まることは別途確認済み → ここは法人の決定をサービスで確認
    const f = fakeStripe();
    await createCheckout(db, w.payA, "STANDARD", f.deps);
    expect((await admin.billingCheckoutSession.findMany()).map((x) => x.companyId)).toEqual([A()]);
    expect(await admin.billingCheckoutSession.count({ where: { companyId: B() } })).toBe(0);
  });

  it("法人Bの給与担当は法人Bにだけ作る。法人Aの契約状態は見えない", async () => {
    await begin("STANDARD", w.payA);
    await begin("PRO", w.payB);
    expect(await admin.billingCheckoutSession.count({ where: { companyId: A() } })).toBe(1);
    expect(await admin.billingCheckoutSession.count({ where: { companyId: B() } })).toBe(1);
    expect((await getBillingStatus(db, w.payB)).plan).toBeNull();
  });

  it("CSRF: 別オリジンからのPOSTは403。未ログインは401。給与担当以外のログインは403", async () => {
    const mk = (origin?: string) =>
      new NextRequest("https://talmo.example.com/api/billing/checkout", { method: "POST", headers: { "content-type": "application/json", host: "talmo.example.com", ...(origin ? { origin } : {}) }, body: JSON.stringify({ plan: "STANDARD" }) });
    sessionUserId = w.payA.userId;
    expect((await checkoutRoute(mk("https://evil.example.com"))).status).toBe(403);
    sessionUserId = null;
    expect((await checkoutRoute(mk("https://talmo.example.com"))).status).toBe(401);
    sessionUserId = w.emp1.userId;
    expect((await checkoutRoute(mk("https://talmo.example.com"))).status).toBe(403);
    expect(await sessionCount()).toBe(0);
  });

  it("すでに契約がある法人は新規Checkoutを作れない(409。変更・解約はPortal)", async () => {
    await activate();
    const f = fakeStripe();
    await expect(createCheckout(db, w.payA, "PRO", f.deps)).rejects.toMatchObject({ status: 409 });
    expect(f.calls.create).toHaveLength(0);
  });

  it("Stripeの作成失敗(例外・URLなし)は502。記録は failed で残り、再度の申込みができる", async () => {
    for (const o of [{ failCreate: true }, { noUrl: true }]) {
      const f = fakeStripe(o);
      await expect(createCheckout(db, w.payA, "STANDARD", f.deps)).rejects.toMatchObject({ status: 502 });
    }
    expect((await admin.billingCheckoutSession.findMany()).map((x) => x.status)).toEqual(["failed", "failed"]);
    const ok = fakeStripe();
    await expect(createCheckout(db, w.payA, "STANDARD", ok.deps)).resolves.toHaveProperty("url");
  });

  it("エラーに秘密値・Stripeの内部文言を含めない", async () => {
    const f = fakeStripe({ failCreate: true });
    const err = await createCheckout(db, w.payA, "STANDARD", f.deps).catch((e: Error) => e);
    expect(String((err as Error).message)).not.toMatch(/stripe down|rk_|whsec_|price_/);
  });
});

describe("Checkout: 設定不備・法務未承認はfail closed(503。Stripeにも記録にも触れない)", () => {
  const cases: [string, Record<string, string | undefined>][] = [
    ["Stripeキー未設定", { STRIPE_RESTRICTED_KEY: undefined }],
    ["Stripeキーの形式不正", { STRIPE_RESTRICTED_KEY: "bad" }],
    ["法務未承認(未設定)", { TALMO_LEGAL_APPROVED: undefined }],
    ["法務未承認(false)", { TALMO_LEGAL_APPROVED: "false" }],
    ["公開URL未設定", { TALMO_PUBLIC_BASE_URL: undefined }],
    ["Price ID不正", { STRIPE_STANDARD_PRICE_ID: "prod_123" }],
    ["Price ID未設定", { STRIPE_PRO_PRICE_ID: undefined }],
  ];
  it.each(cases)("%s", async (_n, patch) => {
    const f = fakeStripe();
    const env = { ...ENV, ...patch };
    await expect(createCheckout(db, w.payA, "STANDARD", { ...f.deps, env })).rejects.toMatchObject({ status: 503 });
    expect(f.calls.create).toHaveLength(0);
    expect(await sessionCount()).toBe(0);
  });

  it("ルートでも同様(法務未承認 → 503、記録なし)", async () => {
    vi.stubEnv("TALMO_LEGAL_APPROVED", "");
    sessionUserId = w.payA.userId;
    const res = await checkoutRoute(
      new NextRequest("https://talmo.example.com/api/billing/checkout", { method: "POST", headers: { "content-type": "application/json", host: "talmo.example.com", origin: "https://talmo.example.com" }, body: JSON.stringify({ plan: "STANDARD" }) })
    );
    expect(res.status).toBe(503);
    expect(await sessionCount()).toBe(0);
    expect(JSON.stringify(await res.json())).not.toMatch(/TALMO_|STRIPE_|rk_/);
  });
});

describe("Customer Portal", () => {
  it("契約のある給与担当だけ。顧客IDは自法人のDB記録から(入力から受け取らない)。法務未承認でも開ける", async () => {
    const { cus } = await activate();
    const f = fakeStripe();
    const r = await createPortal(db, w.payA, { ...f.deps, env: { ...ENV, TALMO_LEGAL_APPROVED: undefined } });
    expect(r.url).toMatch(/^https:\/\/billing\.stripe\.test/);
    expect(f.calls.portal[0]).toEqual({ customer: cus, return_url: "https://talmo.example.com/pricing" });
  });

  it("給与担当以外は403、契約が無い法人は409、他法人の契約では開けない、設定不備は503", async () => {
    await activate(); // 法人A
    const f = fakeStripe();
    await expect(createPortal(db, w.emp1, f.deps)).rejects.toMatchObject({ status: 403 });
    await expect(createPortal(db, w.mgr1, f.deps)).rejects.toMatchObject({ status: 403 });
    await expect(createPortal(db, w.payB, f.deps)).rejects.toMatchObject({ status: 409 }); // 法人Bには顧客なし(Aの顧客は使えない)
    await expect(createPortal(db, w.payA, { ...f.deps, env: { ...ENV, STRIPE_RESTRICTED_KEY: undefined } })).rejects.toMatchObject({ status: 503 });
    expect(f.calls.portal).toHaveLength(0);
  });

  it("ルート: 未ログインは401、給与担当以外は403(いずれもStripeへは到達しない)", async () => {
    const req = () => new NextRequest("https://talmo.example.com/api/billing/portal", { method: "POST", headers: { host: "talmo.example.com", origin: "https://talmo.example.com" } });
    expect((await portalRoute(req())).status).toBe(401);
    sessionUserId = w.emp1.userId;
    expect((await portalRoute(req())).status).toBe(403);
  });
});

describe("Webhook: 署名検証(raw body)", () => {
  it("署名不正・本文の改ざん・別シークレット・ヘッダなしは400。DBに何も残らない", async () => {
    const e = mkEvent("invoice.paid", { customer: "cus_x", parent: { subscription_details: { subscription: "sub_x" } } }, nowSec());
    expect((await webhookRoute(signedRequest(e, fake("whsec_other")))).status).toBe(400);
    expect((await webhookRoute(signedRequest(e, WHSEC, true))).status).toBe(400);
    const noHeader = new NextRequest("https://talmo.example.com/api/stripe/webhook", { method: "POST", body: JSON.stringify(e) });
    expect((await webhookRoute(noHeader)).status).toBe(400);
    const garbage = new NextRequest("https://talmo.example.com/api/stripe/webhook", { method: "POST", headers: { "stripe-signature": "t=1,v1=abc" }, body: "not json" });
    expect((await webhookRoute(garbage)).status).toBe(400);
    expect(await admin.$queryRawUnsafe<unknown[]>("SELECT 1 FROM app_billing.webhook_events")).toHaveLength(0);
  });

  it("Webhookシークレット未設定は503(fail closed)。応答に秘密値を含めない", async () => {
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "");
    const res = await webhookRoute(signedRequest(mkEvent("invoice.paid", {}, nowSec())));
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).not.toContain("whsec_");
  });

  it("エラー経路でも秘密値・本文・署名をログへ出さない", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await webhookRoute(signedRequest(mkEvent("invoice.paid", { customer: "cus_PII" }, nowSec()), fake("whsec_other")));
    const broken = { ...db, $queryRaw: () => Promise.reject(new Error(`boom ${WHSEC} cus_PII`)) } as unknown as typeof db;
    const out = await handleWebhook(broken, JSON.stringify(mkEvent("invoice.paid", { customer: "cus_PII", parent: { subscription_details: { subscription: "sub_1" } } }, nowSec())), "x", {
      verify: (raw) => JSON.parse(raw) as Stripe.Event, stripeForLookup: () => null, env: ENV,
    });
    expect(out.status).toBe(500);
    expect(JSON.stringify(out.body)).not.toMatch(/cus_PII|whsec_/);
    for (const s of [spy, log, warn]) expect(JSON.stringify(s.mock.calls)).not.toMatch(/cus_PII|whsec_|rk_/);
    vi.restoreAllMocks();
  });
});

describe("Webhook: 契約状態の同期", () => {
  it("Checkoutの成功画面だけでは権限が付かない。Checkout完了(incomplete)でも付かず、契約更新の署名つき通知で初めて有効になる", async () => {
    const c = await begin();
    const { cus, sub } = ids();
    const sid = (await admin.billingCheckoutSession.findUniqueOrThrow({ where: { id: c.rec.id } })).stripeSessionId!;
    expect((await getBillingStatus(db, w.payA)).status).toBe("none");
    await post(mkEvent("checkout.session.completed", { id: sid, mode: "subscription", client_reference_id: c.rec.id, customer: cus, subscription: sub }, nowSec()));
    expect(await acct(A())).toMatchObject({ status: "incomplete", plan: "STANDARD", stripeCustomerId: cus, stripeSubscriptionId: sub });
    await expect(enforceSubscription(db, w.payA, "GET payroll/runs", ENV)).rejects.toMatchObject({ status: 403 });
    await post(mkEvent("customer.subscription.updated", subObj(sub, cus), nowSec() + 5));
    expect(await acct(A())).toMatchObject({ status: "active", plan: "STANDARD", stripePriceId: "price_std_1" });
    await expect(enforceSubscription(db, w.payA, "GET payroll/runs", ENV)).resolves.toBeUndefined();
    expect((await acct(B()))).toBeNull();
  });

  it("metadata の法人IDでは結び付かない(Checkoutの記録IDだけが根拠)。未知の記録IDは503で再送、記録なし", async () => {
    const { cus, sub } = ids();
    const res = await post(mkEvent("checkout.session.completed", { id: "cs_test_unknown", mode: "subscription", client_reference_id: "bcs_unknown", customer: cus, subscription: sub, metadata: { companyId: A() } }, nowSec()));
    expect(res.status).toBe(503);
    expect(await admin.billingAccount.count()).toBe(0);
    expect(await admin.$queryRawUnsafe<unknown[]>("SELECT 1 FROM app_billing.webhook_events")).toHaveLength(0);
  });

  it("同一イベントの再送は二重に更新しない(duplicate)", async () => {
    const { cus, sub, t } = await activate();
    const e = mkEvent("invoice.payment_failed", { customer: cus, parent: { subscription_details: { subscription: sub } } }, t + 10);
    const r1 = await (await post(e)).json();
    const before = await acct(A());
    const r2 = await (await post(e)).json();
    expect(r1.outcome).toBe("applied");
    expect(r2.outcome).toBe("duplicate");
    expect((await acct(A()))!.updatedAt).toEqual(before!.updatedAt);
  });

  it("順不同: 古いイベントで新しい状態を巻き戻さない(stale)", async () => {
    const { cus, sub, t } = await activate();
    await post(mkEvent("customer.subscription.updated", subObj(sub, cus, { price: "price_pro_1" }), t + 100));
    const stale = await (await post(mkEvent("customer.subscription.updated", subObj(sub, cus, { price: "price_std_1" }), t + 50))).json();
    expect(stale.outcome).toBe("stale");
    expect(await acct(A())).toMatchObject({ plan: "PRO", status: "active" });
    // 古い支払い失敗でも過去の時点のものは反映しない
    const stale2 = await (await post(mkEvent("invoice.payment_failed", { customer: cus, parent: { subscription_details: { subscription: sub } } }, t + 20))).json();
    expect(stale2.outcome).toBe("stale");
    expect((await acct(A()))!.status).toBe("active");
  });

  it("invoice.paid で有効、payment_failed は猶予(利用可)→猶予切れで停止、paid で復帰", async () => {
    const { cus, sub, t } = await activate();
    const inv = (type: string, at: number) => post(mkEvent(type, { customer: cus, parent: { subscription_details: { subscription: sub } } }, at));
    await inv("invoice.payment_failed", t + 10);
    const a = (await acct(A()))!;
    expect(a.status).toBe("past_due");
    expect(a.graceUntil).not.toBeNull();
    await expect(enforceSubscription(db, w.payA, "GET payroll/runs", ENV)).resolves.toBeUndefined(); // 猶予中は利用可
    await admin.$executeRawUnsafe(`UPDATE billing_accounts SET "graceUntil" = (now() AT TIME ZONE 'UTC') - interval '1 minute' WHERE "companyId" = $1`, A());
    await expect(enforceSubscription(db, w.payA, "GET payroll/runs", ENV)).rejects.toMatchObject({ status: 403 }); // 猶予切れ
    await inv("invoice.paid", t + 20);
    expect(await acct(A())).toMatchObject({ status: "active", graceUntil: null });
    await expect(enforceSubscription(db, w.payA, "GET payroll/runs", ENV)).resolves.toBeUndefined();
  });

  it("subscription.updated の cancel_at_period_end と期間終了、subscription.deleted で停止(解約済み)", async () => {
    const { cus, sub, t } = await activate();
    await post(mkEvent("customer.subscription.updated", subObj(sub, cus, { cancel: true }), t + 10));
    expect(await acct(A())).toMatchObject({ status: "active", cancelAtPeriodEnd: true });
    expect((await acct(A()))!.currentPeriodEnd).not.toBeNull();
    await post(mkEvent("customer.subscription.deleted", subObj(sub, cus, { status: "canceled" }), t + 20));
    expect((await acct(A()))!.status).toBe("canceled");
    await expect(enforceSubscription(db, w.payA, "GET payroll/runs", ENV)).rejects.toMatchObject({ status: 403 });
    // 解約後に届いた古い「有効」は蘇らせない
    const late = await (await post(mkEvent("customer.subscription.updated", subObj(sub, cus), t + 15))).json();
    expect(late.outcome).toBe("stale");
    expect((await acct(A()))!.status).toBe("canceled");
  });

  it("未知のPrice IDは権限なし(プラン不明)。unknown_price として分類だけ残る", async () => {
    const { cus, sub, t } = await activate();
    await post(mkEvent("customer.subscription.updated", subObj(sub, cus, { price: "price_unknown" }), t + 10));
    expect(await acct(A())).toMatchObject({ plan: null, errorClass: "unknown_price" });
    await expect(enforceSubscription(db, w.payA, "GET payroll/runs", ENV)).rejects.toMatchObject({ status: 403 });
  });

  it("checkout.session.async_payment_failed: 権限を付けず、Checkoutの記録は failed", async () => {
    const c = await begin();
    const sid = (await admin.billingCheckoutSession.findUniqueOrThrow({ where: { id: c.rec.id } })).stripeSessionId!;
    const { cus, sub } = ids();
    await post(mkEvent("checkout.session.async_payment_failed", { id: sid, mode: "subscription", client_reference_id: c.rec.id, customer: cus, subscription: sub }, nowSec()));
    expect((await admin.billingCheckoutSession.findUniqueOrThrow({ where: { id: c.rec.id } })).status).toBe("failed");
    expect(await acct(A())).toMatchObject({ status: "none", errorClass: "async_payment_failed" });
    await expect(enforceSubscription(db, w.payA, "GET payroll/runs", ENV)).rejects.toMatchObject({ status: 403 });
  });

  it("async_payment_succeeded は結び付けのみ(有効化は契約更新/invoice.paid)", async () => {
    const c = await begin();
    const sid = (await admin.billingCheckoutSession.findUniqueOrThrow({ where: { id: c.rec.id } })).stripeSessionId!;
    const { cus, sub } = ids();
    await post(mkEvent("checkout.session.async_payment_succeeded", { id: sid, mode: "subscription", client_reference_id: c.rec.id, customer: cus, subscription: sub }, nowSec()));
    expect((await acct(A()))!.status).toBe("incomplete");
  });

  it("返金・不正申告・チャージバック: 状態は変えず確認の旗だけ(より重い旗を軽いもので上書きしない)", async () => {
    const { cus, t } = await activate();
    const f = fakeStripe({ charges: { ch_d: cus, ch_f: cus } });
    const run = async (e: ReturnType<typeof mkEvent>) =>
      handleWebhook(appPrisma, JSON.stringify(e), "sig", { verify: (raw) => JSON.parse(raw) as Stripe.Event, stripeForLookup: () => f.s, env: ENV });
    expect((await run(mkEvent("charge.refunded", { customer: cus }, t + 10))).body.outcome).toBe("applied");
    expect((await acct(A()))!.riskFlag).toBe("refund");
    expect((await run(mkEvent("charge.dispute.created", { charge: "ch_d" }, t + 11))).body.outcome).toBe("applied");
    expect((await acct(A()))!.riskFlag).toBe("dispute");
    expect((await run(mkEvent("radar.early_fraud_warning.created", { charge: "ch_f" }, t + 12))).body.outcome).toBe("applied");
    expect((await acct(A()))!.riskFlag).toBe("fraud_warning");
    await run(mkEvent("charge.refunded", { customer: cus }, t + 13));
    expect((await acct(A()))!.riskFlag).toBe("fraud_warning");
    expect((await acct(A()))!.status).toBe("active"); // 自動停止はしない
    expect(f.calls.retrieve).toEqual(["ch_d", "ch_f"]);
  });

  it("対象外の種別・契約に結び付かないものは200で受領のみ(DBに触れない)。Stripeキー無しのchargeイベントは503で再送", async () => {
    const r1 = await post(mkEvent("customer.created", { id: "cus_1" }, nowSec()));
    expect(r1.status).toBe(200);
    expect((await r1.json()).outcome).toBe("skipped");
    const noKey = await handleWebhook(appPrisma, JSON.stringify(mkEvent("charge.dispute.created", { charge: "ch_1" }, nowSec())), "sig", {
      verify: (raw) => JSON.parse(raw) as Stripe.Event, stripeForLookup: () => null, env: ENV,
    });
    expect(noKey.status).toBe(503);
  });

  it("他法人のStripe顧客・契約は奪えない(conflict)", async () => {
    const { cus, sub } = await activate("STANDARD", w.payA);
    const c = await begin("STANDARD", w.payB);
    const sid = (await admin.billingCheckoutSession.findUniqueOrThrow({ where: { id: c.rec.id } })).stripeSessionId!;
    const res = await post(mkEvent("checkout.session.completed", { id: sid, mode: "subscription", client_reference_id: c.rec.id, customer: cus, subscription: sub }, nowSec() + 60));
    expect((await res.json()).outcome).toBe("conflict");
    expect((await acct(B()))?.stripeCustomerId ?? null).toBeNull();
    expect((await acct(A()))!.stripeCustomerId).toBe(cus);
  });

  it("状態の読取は自法人だけ(別法人の契約はRLSで見えない)", async () => {
    await activate("PRO", w.payA);
    expect((await getBillingStatus(db, w.payA)).plan).toBe("PRO");
    expect(await getBillingStatus(db, w.payB)).toMatchObject({ plan: null, status: "none", hasCustomer: false });
    // 契約状態APIの応答にStripe IDを含めない
    expect(JSON.stringify(await getBillingStatus(db, w.payA))).not.toMatch(/cus_|sub_|price_/);
  });
});

describe("TALMO_ENFORCE_SUBSCRIPTION: 業務APIの制限", () => {
  it("false: 契約が無くても通る。true / 未設定 / 異常値: 契約が有効でなければ403", async () => {
    await expect(enforceSubscription(db, w.payA, "GET payroll/runs", { TALMO_ENFORCE_SUBSCRIPTION: "false" })).resolves.toBeUndefined();
    for (const v of ["true", undefined, "", "FALSE", "0", "maybe"]) {
      await expect(enforceSubscription(db, w.payA, "GET payroll/runs", { TALMO_ENFORCE_SUBSCRIPTION: v }), String(v)).rejects.toMatchObject({ status: 403 });
    }
  });

  it("有効な法人は通り、別法人(契約なし)は403。従業員・店長も法人の契約で判定される", async () => {
    await activate("STANDARD", w.payA);
    await expect(enforceSubscription(db, w.payA, "GET payroll/runs", ENV)).resolves.toBeUndefined();
    await expect(enforceSubscription(db, w.emp1, "GET employee/periods", ENV)).resolves.toBeUndefined();
    await expect(enforceSubscription(db, w.mgr1, "GET manager/periods", ENV)).resolves.toBeUndefined();
    await expect(enforceSubscription(db, w.payB, "GET payroll/runs", ENV)).rejects.toMatchObject({ status: 403 });
    await expect(enforceSubscription(db, w.empB, "GET employee/periods", ENV)).rejects.toMatchObject({ status: 403 });
  });

  it("本人確認(GET me)は制限しない", async () => {
    await expect(enforceSubscription(db, w.payB, "GET me", ENV)).resolves.toBeUndefined();
  });

  it("業務APIのルート: true で未契約は403(契約案内つき)。false なら制限されない。契約すれば通る", async () => {
    sessionUserId = w.payA.userId;
    const call = (path: string) =>
      talmoGet(new NextRequest(`https://talmo.example.com/api/talmo/${path}?month=2026-12`), { params: Promise.resolve({ path: path.split("/") }) }) as Promise<Response>;
    const blocked = await call("payroll/runs");
    expect(blocked.status).toBe(403);
    expect((await blocked.json()).error).toMatch(/契約/);
    expect((await call("me")).status).toBe(200);
    vi.stubEnv("TALMO_ENFORCE_SUBSCRIPTION", "false");
    expect((await call("payroll/runs")).status).toBe(200);
    vi.stubEnv("TALMO_ENFORCE_SUBSCRIPTION", "true");
    await activate("STANDARD", w.payA);
    expect((await call("payroll/runs")).status).toBe(200);
  });

  it("契約・料金・Checkout・Portal・状態・Webhook・ヘルスは業務APIの制限を受けない(未契約でも到達)", async () => {
    sessionUserId = w.payA.userId;
    const st = await statusRoute(new NextRequest("https://talmo.example.com/api/billing/status"));
    expect(st.status).toBe(200);
    expect((await st.json()).status).toBe("none");
    expect((await healthRoute()).status).toBe(200);
    expect((await webhookRoute(signedRequest(mkEvent("customer.created", {}, nowSec())))).status).toBe(200);
  });
});

describe("TALMO_COMPLIMENTARY_COMPANY_ID: 指定した1法人の無償利用", () => {
  const call = (path: string) =>
    talmoGet(new NextRequest(`https://talmo.example.com/api/talmo/${path}?month=2026-12`), { params: Promise.resolve({ path: path.split("/") }) }) as Promise<Response>;
  const status = async () => (await statusRoute(new NextRequest("https://talmo.example.com/api/billing/status"))).json();
  const checkout = () =>
    checkoutRoute(new NextRequest("https://talmo.example.com/api/billing/checkout", { method: "POST", headers: { "content-type": "application/json", origin: "https://talmo.example.com", host: "talmo.example.com" }, body: JSON.stringify({ plan: "STANDARD" }) }));

  it("業務APIのルート: 指定法人は契約なしで通り、別法人は403。契約の記録は作らない", async () => {
    vi.stubEnv("TALMO_COMPLIMENTARY_COMPANY_ID", A());
    sessionUserId = w.payA.userId;
    expect((await call("payroll/runs")).status).toBe(200);
    sessionUserId = w.payB.userId;
    const blocked = await call("payroll/runs");
    expect(blocked.status).toBe(403);
    expect((await blocked.json()).error).toMatch(/契約/);
    expect(await admin.billingAccount.count()).toBe(0);
  });

  it("未設定なら指定法人だった法人も403", async () => {
    sessionUserId = w.payA.userId;
    expect((await call("payroll/runs")).status).toBe(403);
  });

  it("役割の制限は変わらない(付与のない店長・従業員は給与の業務に入れない)", async () => {
    vi.stubEnv("TALMO_COMPLIMENTARY_COMPANY_ID", A());
    for (const actor of [w.mgr1, w.emp1]) {
      sessionUserId = actor.userId;
      const res = await call("payroll/runs");
      expect(res.status).toBe(403);
      expect((await res.json()).error).not.toMatch(/契約/);
    }
  });

  it("受付中でもCheckoutは作れない。DBにもStripeにも触れない", async () => {
    const env = { ...ENV, TALMO_COMPLIMENTARY_COMPANY_ID: A() };
    const untouchable = new Proxy({}, { get: () => { throw new Error("DB must not be used"); } }) as typeof db;
    const stripe = vi.fn(() => { throw new Error("Stripe must not be used"); });
    await expect(createCheckout(untouchable, w.payA, "STANDARD", { stripe, env })).rejects.toMatchObject({ status: 409 });
    expect(stripe).not.toHaveBeenCalled();
    vi.stubEnv("TALMO_COMPLIMENTARY_COMPANY_ID", A());
    sessionUserId = w.payA.userId;
    expect((await checkout()).status).toBe(409);
    expect(await sessionCount()).toBe(0);
    // 別法人の申込みは従来どおり
    await begin("STANDARD", w.payB);
    expect(await admin.billingCheckoutSession.count({ where: { companyId: B() } })).toBe(1);
  });

  it("状態API: 指定法人だけ complimentary。契約状態は偽らない。給与担当以外は403のまま", async () => {
    vi.stubEnv("TALMO_COMPLIMENTARY_COMPANY_ID", A());
    sessionUserId = w.payA.userId;
    expect(await status()).toMatchObject({ complimentary: true, status: "none", plan: null, hasCustomer: false });
    sessionUserId = w.payB.userId;
    expect(await status()).toMatchObject({ complimentary: false, status: "none" });
    sessionUserId = w.mgr1.userId;
    expect((await statusRoute(new NextRequest("https://talmo.example.com/api/billing/status"))).status).toBe(403);
  });

  it("有料契約のある法人を指定しても、契約の記録・Portal(解約経路)・Webhookの反映はそのまま", async () => {
    const { cus, sub, t } = await activate("PRO", w.payA);
    const before = await acct(A());
    vi.stubEnv("TALMO_COMPLIMENTARY_COMPANY_ID", A());
    expect(await getBillingStatus(db, w.payA)).toMatchObject({ complimentary: true, status: "active", plan: "PRO", hasCustomer: true });
    const f = fakeStripe();
    await expect(createPortal(db, w.payA, f.deps)).resolves.toHaveProperty("url");
    expect(f.calls.portal[0]).toMatchObject({ customer: cus });
    expect(await acct(A())).toEqual(before);
    expect((await post(mkEvent("customer.subscription.deleted", subObj(sub, cus, { price: "price_pro_1", status: "canceled" }), t + 60))).status).toBe(200);
    expect((await acct(A()))!.status).toBe("canceled");
    await expect(enforceSubscription(db, w.payA, "GET payroll/runs", { ...ENV, TALMO_COMPLIMENTARY_COMPANY_ID: A() })).resolves.toBeUndefined();
  });
});

describe("/api/health", () => {
  it("DB接続とmigration準備状態だけを返す(非機密)", async () => {
    const res = await healthRoute();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", db: "ok", migrations: "ready" });
  });

  it("DBに接続できない・準備未完了は503。エラー文・接続先を返さない", async () => {
    const down = { $queryRaw: () => Promise.reject(new Error("connect ECONNREFUSED 10.0.0.1:5432 password=hunter2")) } as unknown as typeof db;
    const h = await checkHealth(down);
    expect(h).toEqual({ status: "unavailable", db: "error", migrations: "unknown" });
    expect(JSON.stringify(h)).not.toMatch(/ECONNREFUSED|hunter2|10\.0/);
    const pending = { $queryRaw: async () => [{ ready: false }] } as unknown as typeof db;
    expect(await checkHealth(pending)).toEqual({ status: "unavailable", db: "ok", migrations: "pending" });
  });
});
