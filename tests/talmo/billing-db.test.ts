/**
 * 契約・課金(Stripe Billing)のDB層の試験(ローカル使い捨てPostgreSQL・生SQL)。
 * HTTP層は未実装。ここでは「署名検証済みWebhookを解釈した値」を app_billing.apply_event へ渡す前提で、DBが守ることを確認する:
 *   RLS(別法人の契約状態を読めない・書けない)/ 書込権限(アプリは関数だけ)/ 冪等 / 順不同 / 法人の取り違え・Stripe IDの乗っ取り防止 /
 *   利用権限(猶予・解約・未知のPrice)/ 時刻のタイムゾーン / 同時配信。
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import type { Client } from "pg";
import { freshWorld, admin, disconnectAll, type World } from "./fixture";
import { rawClient } from "../testDb";

let w: World;
beforeEach(async () => {
  w = await freshWorld();
});
afterAll(async () => {
  await disconnectAll();
});

async function withClient<T>(role: "admin" | "app" | "batch", fn: (c: Client) => Promise<T>): Promise<T> {
  const c = await rawClient(role);
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/** 検証済みの法人コンテキスト(利用者つき)で fn を実行。COMMIT する(関数の書込結果を後続の接続から見るため) */
async function inTenant<T>(companyId: string, userId: string, fn: (c: Client) => Promise<T>, commit = true): Promise<T> {
  return withClient("app", async (c) => {
    await c.query("BEGIN");
    try {
      await c.query("SELECT app_auth.enter_tenant($1, $2)", [companyId, userId]);
      const r = await fn(c);
      await c.query(commit ? "COMMIT" : "ROLLBACK");
      return r;
    } catch (e) {
      await c.query("ROLLBACK");
      throw e;
    }
  });
}

const rejects = async (p: Promise<unknown>, pattern: RegExp, code?: string) => {
  const err = await p.then(
    () => null,
    (e: Error & { code?: string }) => e
  );
  expect(err, "拒否されるはず").not.toBeNull();
  expect(String(err?.message)).toMatch(pattern);
  if (code) expect((err as { code?: string }).code).toBe(code);
};

const A = () => w.d.companyA.id;
const B = () => w.d.companyB.id;
const payA = () => w.d.users.payA.id;
const payB = () => w.d.users.payB.id;

let seq = 0;
const id = (prefix: string) => `${prefix}${Date.now().toString(36)}${(++seq).toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const base = Date.now() - 3600_000; // 1時間前を起点(「未来すぎる時刻」の拒否に触れない)
const at = (sec: number) => new Date(base + sec * 1000).toISOString();

type Ev = {
  type: string; created?: number; customer?: string | null; subscription?: string | null; session?: string | null; ref?: string | null;
  status?: string | null; plan?: string | null; price?: string | null; periodEnd?: string | null; cancelAtEnd?: boolean | null; graceDays?: number; eventId?: string;
};
/** Webhook処理(コンテキストの外)として apply_event を呼ぶ */
async function apply(e: Ev, c?: Client): Promise<string> {
  const run = async (cl: Client) =>
    (
      await cl.query(`SELECT app_billing.apply_event($1,$2,$3::timestamptz,$4,$5,$6,$7,$8,$9,$10,$11::timestamptz,$12,$13) AS r`, [
        e.eventId ?? id("evt_"), e.type, at(e.created ?? 0), e.customer ?? null, e.subscription ?? null, e.session ?? null, e.ref ?? null,
        e.status ?? null, e.plan ?? null, e.price ?? null, e.periodEnd ?? null, e.cancelAtEnd ?? null, e.graceDays ?? 7,
      ])
    ).rows[0].r as string;
  return c ? run(c) : withClient("app", run);
}

const account = async (companyId: string) => (await admin.billingAccount.findUnique({ where: { companyId } }))!;
const ledger = async () => (await admin.$queryRawUnsafe<{ event_id: string; outcome: string }[]>(`SELECT event_id, outcome FROM app_billing.webhook_events ORDER BY received_at, event_id`));

/** 法人Aの給与担当がチェックアウトを開始し、Session を記録する。{ ref, session, customer, sub } を返す */
async function startCheckout(companyId = A(), userId = payA(), plan: "STANDARD" | "PRO" = "STANDARD") {
  const ref = await inTenant(companyId, userId, async (c) => (await c.query(`SELECT app_billing.begin_checkout($1) AS id`, [plan])).rows[0].id as string);
  const session = id("cs_test_");
  await inTenant(companyId, userId, (c) => c.query(`SELECT app_billing.attach_checkout($1, $2)`, [ref, session]));
  return { ref, session, customer: id("cus_"), sub: id("sub_") };
}
/** チェックアウト完了のWebhookで法人に結び付け、invoice.paid で有効にする */
async function activate(co: { ref: string; session: string; customer: string; sub: string }, t = 10, price = "price_std") {
  expect(await apply({ type: "checkout.session.completed", created: t, customer: co.customer, subscription: co.sub, session: co.session, ref: co.ref })).toBe("applied");
  expect(await apply({ type: "invoice.paid", created: t + 1, customer: co.customer, subscription: co.sub, periodEnd: at(t + 86400 * 30) })).toBe("applied");
  expect(await apply({ type: "customer.subscription.updated", created: t + 2, customer: co.customer, subscription: co.sub, status: "active", plan: "STANDARD", price, periodEnd: at(t + 86400 * 30), cancelAtEnd: false })).toBe("applied");
}

describe("権限とRLS: アプリ通常ロールは自法人の契約状態をSELECTできるだけ", () => {
  it("アプリは契約・課金の表へ直接 INSERT/UPDATE/DELETE できない(法人コンテキストの中でも)。台帳(webhook_events)には一切触れない", async () => {
    await inTenant(A(), payA(), async (c) => {
      const denied = async (sql: string) => {
        await c.query("SAVEPOINT s");
        await rejects(c.query(sql), /permission denied/, "42501");
        await c.query("ROLLBACK TO SAVEPOINT s");
      };
      await denied(`INSERT INTO billing_accounts (id, "companyId", status, "updatedAt") VALUES ('x', '${A()}', 'active', now())`);
      await denied(`INSERT INTO billing_checkout_sessions (id, "companyId", "userId", plan, "updatedAt") VALUES ('x', '${A()}', '${payA()}', 'PRO', now())`);
      await denied(`UPDATE billing_accounts SET status = 'active' WHERE "companyId" = '${A()}'`);
      await denied(`DELETE FROM billing_accounts WHERE "companyId" = '${A()}'`);
      await denied(`UPDATE billing_checkout_sessions SET status = 'completed' WHERE "companyId" = '${A()}'`);
      await denied(`SELECT * FROM app_billing.webhook_events`);
      await denied(`INSERT INTO app_billing.webhook_events (event_id, event_type, stripe_created, outcome) VALUES ('evt_x', 'invoice.paid', now(), 'applied')`);
      await denied(`DELETE FROM app_billing.webhook_events`);
    });
    expect(await admin.billingAccount.count()).toBe(0);
  });

  it("法人Aの契約状態は法人Bから読めず、コンテキスト無しでは0行。契約開始の記録も同様", async () => {
    await startCheckout(A(), payA(), "PRO");
    await startCheckout(B(), payB(), "STANDARD");
    await inTenant(A(), payA(), async (c) => {
      const acc = (await c.query(`SELECT "companyId" FROM billing_accounts`)).rows;
      expect(acc).toEqual([{ companyId: A() }]);
      const cs = (await c.query(`SELECT "companyId", plan, status FROM billing_checkout_sessions`)).rows;
      expect(cs).toEqual([{ companyId: A(), plan: "PRO", status: "open" }]);
    });
    await inTenant(B(), payB(), async (c) => {
      expect((await c.query(`SELECT "companyId" FROM billing_accounts`)).rows).toEqual([{ companyId: B() }]);
      expect((await c.query(`SELECT count(*)::int AS n FROM billing_checkout_sessions WHERE "companyId" = $1`, [A()])).rows[0].n).toBe(0);
    });
    await withClient("app", async (c) => {
      expect((await c.query(`SELECT count(*)::int AS n FROM billing_accounts`)).rows[0].n).toBe(0);
      expect((await c.query(`SELECT count(*)::int AS n FROM billing_checkout_sessions`)).rows[0].n).toBe(0);
    });
    // 偽造した法人コンテキスト(証明なし)でも読めない
    await withClient("app", async (c) => {
      await c.query("BEGIN");
      await c.query(`SELECT set_config('app.company_id', $1, true)`, [A()]);
      expect((await c.query(`SELECT count(*)::int AS n FROM billing_accounts`)).rows[0].n).toBe(0);
      await c.query("ROLLBACK");
    });
  });

  it("talmo_batch は契約・課金の関数・スキーマ・台帳に触れない。法人単位の system コンテキストでは自法人の表だけ読める", async () => {
    await startCheckout(A());
    await startCheckout(B(), payB());
    await withClient("batch", async (c) => {
      await rejects(c.query(`SELECT app_billing.apply_event('evt_zzz', 'invoice.paid', now())`), /permission denied for schema app_billing/, "42501");
      await rejects(c.query(`SELECT count(*) FROM app_billing.webhook_events`), /permission denied/);
      expect((await c.query(`SELECT count(*)::int AS n FROM billing_accounts`)).rows[0].n).toBe(0);
      await c.query("BEGIN");
      await c.query(`SELECT app_auth.enter_tenant_system($1)`, [A()]);
      expect((await c.query(`SELECT DISTINCT "companyId" FROM billing_accounts`)).rows).toEqual([{ companyId: A() }]);
      expect((await c.query(`UPDATE billing_accounts SET "errorClass" = 'x' WHERE "companyId" = $1`, [B()])).rowCount).toBe(0);
      await c.query("ROLLBACK");
    });
  });
});

describe("チェックアウト開始: 給与担当だけ・自法人だけ", () => {
  it("給与担当は開始でき、法人と利用者はDBが確定した値(引数では渡せない)。記録IDは bcs_ で始まる", async () => {
    const co = await startCheckout(A(), payA(), "PRO");
    expect(co.ref).toMatch(/^bcs_[a-f0-9]{32}$/);
    const row = await admin.billingCheckoutSession.findUniqueOrThrow({ where: { id: co.ref } });
    expect(row).toMatchObject({ companyId: A(), userId: payA(), plan: "PRO", status: "open", stripeSessionId: co.session });
    expect(await admin.billingAccount.findUniqueOrThrow({ where: { companyId: A() } })).toMatchObject({ status: "none", plan: null, stripeCustomerId: null });
  });

  it("店長・従業員・コンテキストなし・不正なプランは拒否される。別法人の給与担当の利用者IDでも法人Aには入れない", async () => {
    for (const u of [w.d.users.mgr1.id, w.d.users.uEmp1.id]) {
      await rejects(inTenant(A(), u, (c) => c.query(`SELECT app_billing.begin_checkout('PRO')`)), /payroll role is required/, "42501");
    }
    await withClient("app", async (c) => {
      await rejects(c.query(`SELECT app_billing.begin_checkout('PRO')`), /tenant context with a user is required/, "42501");
    });
    for (const plan of ["pro", "ENTERPRISE", ""]) {
      await rejects(inTenant(A(), payA(), (c) => c.query(`SELECT app_billing.begin_checkout($1)`, [plan])), /invalid plan/, "22023");
    }
    await rejects(inTenant(A(), payB(), (c) => c.query(`SELECT app_billing.begin_checkout('PRO')`)), /tenant|user/, "42501");
    // 利用者が無効化されていれば開始できない
    await admin.user.update({ where: { id: payA() }, data: { isActive: false } });
    await rejects(inTenant(A(), payA(), (c) => c.query(`SELECT app_billing.begin_checkout('PRO')`)), /tenant|user|payroll/, "42501");
    expect(await admin.billingCheckoutSession.count()).toBe(0);
  });

  it("attach_checkout / fail_checkout: 自法人の記録だけ。別法人の記録・存在しない記録は同じ拒否。同じ値の再実行は成功、別の値は拒否", async () => {
    const co = await startCheckout(A());
    // 同じ Session ID の再実行は何も起きない
    await inTenant(A(), payA(), (c) => c.query(`SELECT app_billing.attach_checkout($1, $2)`, [co.ref, co.session]));
    // 別の Session ID は拒否(記録済みのSessionは変えられない)
    await rejects(inTenant(A(), payA(), (c) => c.query(`SELECT app_billing.attach_checkout($1, 'cs_test_other')`, [co.ref])), /cannot be attached/, "55000");
    // 別法人から他法人の記録は操作できない
    const refB = await inTenant(B(), payB(), async (c) => (await c.query(`SELECT app_billing.begin_checkout('STANDARD') AS id`)).rows[0].id as string);
    await rejects(inTenant(A(), payA(), (c) => c.query(`SELECT app_billing.attach_checkout($1, 'cs_test_steal')`, [refB])), /cannot be attached/, "55000");
    await inTenant(A(), payA(), (c) => c.query(`SELECT app_billing.fail_checkout($1)`, [refB]));
    expect((await admin.billingCheckoutSession.findUniqueOrThrow({ where: { id: refB } })).status).toBe("creating");
    // 形が不正なIDは拒否
    await rejects(inTenant(B(), payB(), (c) => c.query(`SELECT app_billing.attach_checkout($1, 'not-a-session')`, [refB])), /invalid stripe session id/, "22023");
    // fail は creating だけ failed にする(open は動かさない)。再実行しても同じ
    await inTenant(B(), payB(), (c) => c.query(`SELECT app_billing.fail_checkout($1)`, [refB]));
    await inTenant(B(), payB(), (c) => c.query(`SELECT app_billing.fail_checkout($1)`, [refB]));
    expect((await admin.billingCheckoutSession.findUniqueOrThrow({ where: { id: refB } })).status).toBe("failed");
    await inTenant(A(), payA(), (c) => c.query(`SELECT app_billing.fail_checkout($1)`, [co.ref]));
    expect((await admin.billingCheckoutSession.findUniqueOrThrow({ where: { id: co.ref } })).status).toBe("open");
  });

  it("有効な契約(active等)がある法人は新しい契約を開始できない(変更・解約はCustomer Portal)。解約済みなら再契約できる", async () => {
    const co = await startCheckout();
    await activate(co);
    await rejects(inTenant(A(), payA(), (c) => c.query(`SELECT app_billing.begin_checkout('PRO')`)), /subscription already exists/, "55000");
    expect(await apply({ type: "customer.subscription.deleted", created: 100, customer: co.customer, subscription: co.sub })).toBe("applied");
    await inTenant(A(), payA(), (c) => c.query(`SELECT app_billing.begin_checkout('PRO')`));
  });

  it("apply_event は法人コンテキストの中からは呼べない(通常リクエストの処理と取り違えない)", async () => {
    await inTenant(A(), payA(), async (c) => {
      await rejects(apply({ type: "invoice.paid", customer: id("cus_") }, c), /must not be applied inside a tenant context/, "42501");
    });
    expect(await ledger()).toEqual([]);
  });
});

describe("Webhookの反映: 冪等・順不同・結び付け", () => {
  it("Checkout完了で法人に結び付く(plan は開始時にDBへ記録した値)。権限はまだ付かず、invoice.paid と契約状態で有効になる", async () => {
    const co = await startCheckout(A(), payA(), "PRO");
    expect(await apply({ type: "checkout.session.completed", created: 10, customer: co.customer, subscription: co.sub, session: co.session, ref: co.ref })).toBe("applied");
    expect(await account(A())).toMatchObject({ status: "incomplete", plan: "PRO", stripeCustomerId: co.customer, stripeSubscriptionId: co.sub });
    expect((await admin.billingCheckoutSession.findUniqueOrThrow({ where: { id: co.ref } })).status).toBe("completed");
    const entitled = () => inTenant(A(), payA(), async (c) => (await c.query(`SELECT app_billing.is_entitled() AS e`)).rows[0].e as boolean);
    expect(await entitled()).toBe(false);
    expect(await apply({ type: "invoice.paid", created: 11, customer: co.customer, subscription: co.sub, periodEnd: at(86400 * 30) })).toBe("applied");
    expect(await account(A())).toMatchObject({ status: "active", plan: "PRO", graceUntil: null, errorClass: null });
    expect(await entitled()).toBe(true);
    // 法人Bから見て法人Aの権限は無い
    expect(await inTenant(B(), payB(), async (c) => (await c.query(`SELECT app_billing.is_entitled() AS e`)).rows[0].e as boolean)).toBe(false);
    await withClient("app", async (c) => expect((await c.query(`SELECT app_billing.is_entitled() AS e`)).rows[0].e).toBe(false)); // コンテキストなし
  });

  it("Session ID の記録(attach)より先にWebhookが届いても、記録IDで結び付き、後から attach しても整合する", async () => {
    const ref = await inTenant(A(), payA(), async (c) => (await c.query(`SELECT app_billing.begin_checkout('STANDARD') AS id`)).rows[0].id as string);
    const session = id("cs_test_");
    const customer = id("cus_");
    const sub = id("sub_");
    expect(await apply({ type: "checkout.session.completed", created: 5, customer, subscription: sub, session, ref })).toBe("applied");
    expect(await admin.billingCheckoutSession.findUniqueOrThrow({ where: { id: ref } })).toMatchObject({ status: "completed", stripeSessionId: session });
    await inTenant(A(), payA(), (c) => c.query(`SELECT app_billing.attach_checkout($1, $2)`, [ref, session])); // 同じ値なので成功・状態は変わらない
    expect((await admin.billingCheckoutSession.findUniqueOrThrow({ where: { id: ref } })).status).toBe("completed");
  });

  it("結び付く前に届いた請求・契約イベントは unlinked(台帳に記録しない)。結び付いた後の再送で反映される", async () => {
    const co = await startCheckout();
    const early = { type: "invoice.paid", created: 11, customer: co.customer, subscription: co.sub, eventId: id("evt_") } satisfies Ev;
    expect(await apply(early)).toBe("unlinked");
    expect(await apply({ type: "customer.subscription.created", created: 9, customer: co.customer, subscription: co.sub, status: "incomplete", plan: "STANDARD", price: "price_std" })).toBe("unlinked");
    expect(await ledger()).toEqual([]);
    expect(await apply({ type: "checkout.session.completed", created: 10, customer: co.customer, subscription: co.sub, session: co.session, ref: co.ref })).toBe("applied");
    expect(await apply(early)).toBe("applied");
    expect((await account(A())).status).toBe("active");
    expect(await apply(early)).toBe("duplicate");
  });

  it("同じイベントIDの再送は duplicate。状態も台帳も変わらない。同時に届いた同一イベントは1回だけ反映される", async () => {
    const co = await startCheckout();
    await activate(co);
    const before = await account(A());
    const ev: Ev = { type: "invoice.payment_failed", created: 50, customer: co.customer, subscription: co.sub, eventId: id("evt_") };
    expect(await apply(ev)).toBe("applied");
    const afterFirst = await account(A());
    expect(afterFirst.status).toBe("past_due");
    for (let i = 0; i < 3; i++) expect(await apply(ev)).toBe("duplicate");
    expect(await account(A())).toEqual(afterFirst);
    expect((await ledger()).filter((l) => l.event_id === ev.eventId)).toHaveLength(1);
    expect(before.status).toBe("active");

    // 同時配信(別接続)
    const ev2: Ev = { type: "invoice.paid", created: 60, customer: co.customer, subscription: co.sub, eventId: id("evt_") };
    const results = await Promise.all([1, 2, 3, 4].map(() => apply(ev2)));
    expect(results.filter((r) => r === "applied")).toHaveLength(1);
    expect(results.filter((r) => r === "duplicate")).toHaveLength(3);
    expect((await account(A())).status).toBe("active");
  });

  it("順不同: 新しい契約状態を古いイベントで巻き戻さない(stale は記録され再処理されない)。lastEventAt は戻らない", async () => {
    const co = await startCheckout();
    await activate(co, 10); // 最後に反映したのは t=12
    const live = await account(A());
    const old = { type: "customer.subscription.updated", created: 5, customer: co.customer, subscription: co.sub, status: "past_due", plan: "STANDARD", price: "price_std", eventId: id("evt_") } satisfies Ev;
    expect(await apply(old)).toBe("stale");
    expect(await apply({ type: "invoice.payment_failed", created: 3, customer: co.customer, subscription: co.sub })).toBe("stale");
    const after = await account(A());
    expect(after.status).toBe("active");
    expect(after.lastEventAt).toEqual(live.lastEventAt);
    expect(after.lastEventId).toBe(live.lastEventId);
    expect((await ledger()).find((l) => l.event_id === old.eventId)?.outcome).toBe("stale");
    expect(await apply(old)).toBe("duplicate");
    // DBの不変条件: 管理ロールでも lastEventAt を戻せない
    await expect(admin.$executeRawUnsafe(`UPDATE billing_accounts SET "lastEventAt" = '2020-01-01' WHERE "companyId" = '${A()}'`)).rejects.toThrow(/must not move backwards/);
  });

  it("解約済みの契約を、古い・同時刻・請求イベントで復活させない。置き換え前の契約のイベントは対象外(ignored)", async () => {
    const co = await startCheckout();
    await activate(co, 10);
    expect(await apply({ type: "customer.subscription.deleted", created: 100, customer: co.customer, subscription: co.sub })).toBe("applied");
    expect(await account(A())).toMatchObject({ status: "canceled", graceUntil: null });
    expect(await apply({ type: "customer.subscription.updated", created: 99, customer: co.customer, subscription: co.sub, status: "active", plan: "STANDARD", price: "price_std" })).toBe("stale");
    expect(await apply({ type: "customer.subscription.updated", created: 100, customer: co.customer, subscription: co.sub, status: "active", plan: "STANDARD", price: "price_std" })).toBe("stale");
    expect(await apply({ type: "invoice.paid", created: 101, customer: co.customer, subscription: co.sub })).toBe("ignored");
    expect((await account(A())).status).toBe("canceled");
    expect(await inTenant(A(), payA(), async (c) => (await c.query(`SELECT app_billing.is_entitled() AS e`)).rows[0].e)).toBe(false);

    // 再契約: 新しい契約へ結び付く。以前の契約のイベントは対象外
    const co2 = await startCheckout();
    const sub2 = id("sub_");
    expect(await apply({ type: "checkout.session.completed", created: 200, customer: co.customer, subscription: sub2, session: co2.session, ref: co2.ref })).toBe("applied");
    expect(await account(A())).toMatchObject({ status: "incomplete", stripeSubscriptionId: sub2, errorClass: null, cancelAtPeriodEnd: false });
    expect(await apply({ type: "customer.subscription.deleted", created: 201, customer: co.customer, subscription: co.sub })).toBe("ignored");
    expect((await account(A())).status).toBe("incomplete");
  });

  it("支払失敗は猶予つき(past_due)。再通知で猶予を延ばさない。猶予内は利用可・過ぎれば不可。invoice.paid で有効に戻る", async () => {
    const co = await startCheckout();
    await activate(co, 10);
    const entitled = () => inTenant(A(), payA(), async (c) => (await c.query(`SELECT app_billing.is_entitled() AS e`)).rows[0].e as boolean);
    expect(await apply({ type: "invoice.payment_failed", created: 1000, customer: co.customer, subscription: co.sub, graceDays: 5 })).toBe("applied");
    const failed = await account(A());
    expect(failed).toMatchObject({ status: "past_due", errorClass: "payment_failed" });
    expect(failed.graceUntil!.getTime()).toBe(base + 1000 * 1000 + 5 * 86400_000);
    expect(await entitled()).toBe(true); // 猶予内
    expect(await apply({ type: "invoice.payment_failed", created: 2000, customer: co.customer, subscription: co.sub, graceDays: 5 })).toBe("applied");
    expect((await account(A())).graceUntil).toEqual(failed.graceUntil); // 延長しない
    await admin.$executeRawUnsafe(`UPDATE billing_accounts SET "graceUntil" = now() AT TIME ZONE 'UTC' - interval '1 minute' WHERE "companyId" = '${A()}'`);
    expect(await entitled()).toBe(false); // 猶予切れ
    expect(await apply({ type: "invoice.paid", created: 3000, customer: co.customer, subscription: co.sub, periodEnd: at(3000 + 86400 * 30) })).toBe("applied");
    expect(await account(A())).toMatchObject({ status: "active", graceUntil: null, errorClass: null });
    expect(await entitled()).toBe(true);
    // unpaid / paused は猶予の対象外
    expect(await apply({ type: "customer.subscription.updated", created: 4000, customer: co.customer, subscription: co.sub, status: "unpaid", plan: "STANDARD", price: "price_std" })).toBe("applied");
    expect(await entitled()).toBe(false);
  });

  it("初回の決済失敗(incomplete)と非同期決済の失敗では権限を付けない。Checkout の記録は failed", async () => {
    const co = await startCheckout();
    expect(await apply({ type: "checkout.session.completed", created: 10, customer: co.customer, subscription: co.sub, session: co.session, ref: co.ref })).toBe("applied");
    expect(await apply({ type: "invoice.payment_failed", created: 11, customer: co.customer, subscription: co.sub })).toBe("applied");
    expect(await account(A())).toMatchObject({ status: "incomplete", errorClass: "payment_failed", graceUntil: null });
    const co2 = await startCheckout(B(), payB());
    expect(await apply({ type: "checkout.session.async_payment_failed", created: 12, session: co2.session, ref: co2.ref })).toBe("applied");
    expect(await account(B())).toMatchObject({ status: "none", errorClass: "async_payment_failed", lastEventAt: null });
    expect((await admin.billingCheckoutSession.findUniqueOrThrow({ where: { id: co2.ref } })).status).toBe("failed");
  });

  it("未知のPrice(プラン不明)は errorClass=unknown_price で、状態が active でも利用権限を与えない", async () => {
    const co = await startCheckout();
    expect(await apply({ type: "checkout.session.completed", created: 10, customer: co.customer, subscription: co.sub, session: co.session, ref: co.ref })).toBe("applied");
    expect(await apply({ type: "customer.subscription.updated", created: 11, customer: co.customer, subscription: co.sub, status: "active", plan: null, price: "price_unknown" })).toBe("applied");
    expect(await account(A())).toMatchObject({ status: "active", plan: null, stripePriceId: "price_unknown", errorClass: "unknown_price" });
    expect(await inTenant(A(), payA(), async (c) => (await c.query(`SELECT app_billing.is_entitled() AS e`)).rows[0].e)).toBe(false);
  });

  it("返金・係争・不正の警告は要確認の旗だけ(自動停止しない)。重いものを軽いもので上書きせず、状態・時刻の基準は動かさない", async () => {
    const co = await startCheckout();
    await activate(co, 10);
    const before = await account(A());
    expect(await apply({ type: "charge.refunded", created: 20, customer: co.customer })).toBe("applied");
    expect(await account(A())).toMatchObject({ riskFlag: "refund", status: "active" });
    expect(await apply({ type: "radar.early_fraud_warning.created", created: 21, customer: co.customer })).toBe("applied");
    expect(await apply({ type: "charge.dispute.created", created: 22, customer: co.customer })).toBe("applied");
    expect(await apply({ type: "charge.refunded", created: 23, customer: co.customer })).toBe("applied");
    const after = await account(A());
    expect(after).toMatchObject({ riskFlag: "fraud_warning", status: "active" });
    expect(after.lastEventAt).toEqual(before.lastEventAt);
    expect(await inTenant(A(), payA(), async (c) => (await c.query(`SELECT app_billing.is_entitled() AS e`)).rows[0].e)).toBe(true);
    expect(await apply({ type: "charge.refunded", created: 24, customer: id("cus_unknown") })).toBe("unlinked");
  });
});

describe("法人の取り違え・Stripe IDの乗っ取りをDBが防ぐ", () => {
  it("他法人に結び付いたStripeの顧客・契約を、別法人のCheckoutで奪えない(conflict。どちらの状態も変わらない)", async () => {
    const a = await startCheckout(A());
    await activate(a, 10);
    const snapshot = await account(A());
    const b = await startCheckout(B(), payB());
    // 顧客IDが法人Aのもの
    expect(await apply({ type: "checkout.session.completed", created: 30, customer: a.customer, subscription: id("sub_"), session: b.session, ref: b.ref })).toBe("conflict");
    // 契約IDが法人Aのもの
    expect(await apply({ type: "checkout.session.completed", created: 31, customer: id("cus_"), subscription: a.sub, session: b.session, ref: b.ref })).toBe("conflict");
    expect(await account(A())).toEqual(snapshot);
    expect(await account(B())).toMatchObject({ status: "none", stripeCustomerId: null, stripeSubscriptionId: null, errorClass: "stripe_id_conflict" });
    expect((await admin.billingCheckoutSession.findUniqueOrThrow({ where: { id: b.ref } })).status).toBe("open");
    // 契約状態のイベントは Stripe の ID が指す法人にだけ反映される(法人Bには影響しない)
    expect(await apply({ type: "customer.subscription.updated", created: 40, customer: a.customer, subscription: a.sub, status: "past_due", plan: "STANDARD", price: "price_std" })).toBe("applied");
    expect((await account(B())).status).toBe("none");
  });

  it("記録IDと別の Session が結び付こうとしても拒否(conflict)。記録に無い Session ID は対象外(unlinked)で、metadata に法人IDを入れても効かない", async () => {
    const a = await startCheckout(A());
    expect(await apply({ type: "checkout.session.completed", created: 10, customer: id("cus_"), subscription: id("sub_"), session: id("cs_test_"), ref: a.ref })).toBe("conflict");
    expect(await account(A())).toMatchObject({ status: "none", stripeCustomerId: null });
    expect(await apply({ type: "checkout.session.completed", created: 11, customer: id("cus_"), subscription: id("sub_") })).toBe("ignored"); // 記録ID も Session も無い
    expect(await apply({ type: "checkout.session.completed", created: 12, customer: id("cus_"), subscription: id("sub_"), session: id("cs_test_") })).toBe("unlinked"); // 記録に無い Session
    expect(await apply({ type: "checkout.session.completed", created: 13, customer: id("cus_"), subscription: id("sub_"), session: id("cs_test_"), ref: "bcs_doesnotexist" })).toBe("unlinked");
    expect(await ledger()).toHaveLength(2); // conflict と ignored(unlinked は記録しない)
  });

  it("有効な契約がある法人に、別の契約を結び付けない(subscription_conflict)。顧客が違えば結び付けない(customer_mismatch)", async () => {
    const co = await startCheckout();
    await activate(co, 10);
    const snapshot = await account(A());
    // 有効な契約中は begin_checkout が拒否されるので、記録は管理ロールで用意する(Webhookが先に別の記録を指す場合の防御を確認する)
    const mk = async (session: string) => (await admin.billingCheckoutSession.create({ data: { id: id("bcs_"), companyId: A(), userId: payA(), plan: "PRO", status: "open", stripeSessionId: session } })).id;
    const ref1 = await mk(id("cs_test_"));
    const s1 = (await admin.billingCheckoutSession.findUniqueOrThrow({ where: { id: ref1 } })).stripeSessionId!;
    expect(await apply({ type: "checkout.session.completed", created: 50, customer: co.customer, subscription: id("sub_"), session: s1, ref: ref1 })).toBe("conflict");
    expect(await account(A())).toMatchObject({ status: "active", stripeSubscriptionId: co.sub, errorClass: "subscription_conflict", plan: snapshot.plan });
    const ref2 = await mk(id("cs_test_"));
    const s2 = (await admin.billingCheckoutSession.findUniqueOrThrow({ where: { id: ref2 } })).stripeSessionId!;
    expect(await apply({ type: "checkout.session.completed", created: 51, customer: id("cus_"), subscription: id("sub_"), session: s2, ref: ref2 })).toBe("conflict");
    expect(await account(A())).toMatchObject({ status: "active", stripeCustomerId: co.customer, stripeSubscriptionId: co.sub, errorClass: "customer_mismatch" });
    // 顧客だけ・契約だけが欠けたCheckoutは何も結び付けない(既存の結び付きを消さない)
    expect(await apply({ type: "checkout.session.completed", created: 52, customer: co.customer, subscription: null, session: s1, ref: ref1 })).toBe("ignored");
    expect(await account(A())).toMatchObject({ stripeCustomerId: co.customer, stripeSubscriptionId: co.sub });
  });
});

describe("入力の検証・時刻・DBの不変条件", () => {
  it("不正な入力は拒否され、台帳にも状態にも残らない(Stripeが再送しても同じ結果)", async () => {
    const co = await startCheckout();
    const bad: Array<[Ev, RegExp]> = [
      [{ type: "invoice.paid", eventId: "not-an-event" }, /invalid event id/],
      [{ type: "invoice.voided", eventId: id("evt_") }, /unsupported event type/],
      [{ type: "invoice.paid", created: 7 * 86400, eventId: id("evt_") }, /invalid event time/], // 未来すぎる(以後のイベントを止める)
      [{ type: "invoice.paid", customer: "cus_x y", eventId: id("evt_") }, /invalid event field/],
      [{ type: "invoice.paid", subscription: "xyz", eventId: id("evt_") }, /invalid event field/],
      [{ type: "customer.subscription.updated", customer: co.customer, status: "weird", eventId: id("evt_") }, /invalid event field/],
      [{ type: "customer.subscription.updated", customer: co.customer, eventId: id("evt_") }, /status is required/],
      [{ type: "invoice.payment_failed", customer: co.customer, graceDays: 400, eventId: id("evt_") }, /invalid grace period/],
      [{ type: "checkout.session.completed", ref: "bcs_a b", eventId: id("evt_") }, /invalid event field/],
    ];
    for (const [ev, pattern] of bad) await rejects(apply(ev), pattern, "22023");
    await rejects(withClient("app", (c) => c.query(`SELECT app_billing.apply_event($1, 'invoice.paid', NULL)`, [id("evt_")])), /invalid event time/, "22023");
    expect(await ledger()).toEqual([]);
    expect(await account(A())).toMatchObject({ status: "none" });
  });

  it("時刻はDBセッションのタイムゾーンに依らず UTC で保存・比較される(Asia/Tokyo の接続でも猶予・基準時刻がずれない)", async () => {
    const co = await startCheckout();
    await activate(co, 10);
    await withClient("app", async (c) => {
      await c.query(`SET TIME ZONE 'Asia/Tokyo'`);
      expect(await apply({ type: "invoice.payment_failed", created: 500, customer: co.customer, subscription: co.sub, graceDays: 3 }, c)).toBe("applied");
    });
    const acc = await account(A());
    expect(acc.lastEventAt!.getTime()).toBe(base + 500 * 1000);
    expect(acc.graceUntil!.getTime()).toBe(base + 500 * 1000 + 3 * 86400_000);
    // 猶予の判定も、東京時間のセッションで同じ結果になる: 猶予期限を「今の1分後(UTC)」にすると利用可、「1分前」にすると不可(9時間ずれていれば逆になる)
    for (const [delta, want] of [["+ interval '1 minute'", true], ["- interval '1 minute'", false]] as const) {
      await admin.$executeRawUnsafe(`UPDATE billing_accounts SET "graceUntil" = (now() AT TIME ZONE 'UTC') ${delta} WHERE "companyId" = '${A()}'`);
      await withClient("app", async (c) => {
        await c.query(`SET TIME ZONE 'Asia/Tokyo'`);
        await c.query("BEGIN");
        await c.query("SELECT app_auth.enter_tenant($1, $2)", [A(), payA()]);
        expect((await c.query(`SELECT app_billing.is_entitled() AS e`)).rows[0].e).toBe(want);
        await c.query("ROLLBACK");
      });
    }
  });

  it("DBの不変条件: 契約状態と契約IDの不整合・法人や顧客の付け替え・Checkout状態の逆行は、管理ロールでも保存できない", async () => {
    const co = await startCheckout();
    await activate(co, 10);
    const q = (sql: string) => admin.$executeRawUnsafe(sql);
    await expect(q(`UPDATE billing_accounts SET "stripeCustomerId" = 'cus_other' WHERE "companyId" = '${A()}'`)).rejects.toThrow(/immutable once linked/);
    await expect(q(`UPDATE billing_accounts SET "companyId" = '${B()}' WHERE "companyId" = '${A()}'`)).rejects.toThrow(/immutable/);
    await expect(q(`UPDATE billing_accounts SET status = 'bogus' WHERE "companyId" = '${A()}'`)).rejects.toThrow(/status_check/);
    await expect(q(`UPDATE billing_accounts SET plan = 'ENTERPRISE' WHERE "companyId" = '${A()}'`)).rejects.toThrow(/plan_check/);
    await expect(q(`UPDATE billing_accounts SET "riskFlag" = 'x' WHERE "companyId" = '${A()}'`)).rejects.toThrow(/risk_check/);
    await expect(q(`UPDATE billing_accounts SET "stripeSubscriptionId" = NULL WHERE "companyId" = '${A()}'`)).rejects.toThrow(/live_linked_check/); // 有効状態は契約に結び付く
    await expect(q(`UPDATE billing_accounts SET "graceUntil" = now() WHERE "companyId" = '${A()}'`)).rejects.toThrow(/grace_check/); // 猶予は past_due だけ
    await expect(q(`UPDATE billing_accounts SET "stripeCustomerId" = 'cus_x y' WHERE "companyId" = '${B()}'`)).resolves.toBe(0); // 行が無い(法人B未開始)
    await expect(q(`INSERT INTO billing_accounts (id, "companyId", status, "updatedAt") VALUES ('dup', '${A()}', 'none', now())`)).rejects.toThrow(/billing_accounts_companyId_key/); // 法人ごとに1行
    await expect(q(`INSERT INTO billing_accounts (id, "companyId", "updatedAt") VALUES ('e', '', now())`)).rejects.toThrow(/company_nonempty|foreign key/i);
    // Checkout: 開始者は同じ法人の利用者だけ・状態は前にしか進まず、Session ID は変えられない
    await expect(q(`INSERT INTO billing_checkout_sessions (id, "companyId", "userId", plan, "updatedAt") VALUES ('x1', '${A()}', '${payB()}', 'PRO', now())`)).rejects.toThrow(/foreign key/i);
    await expect(q(`UPDATE billing_checkout_sessions SET status = 'creating' WHERE id = '${co.ref}'`)).rejects.toThrow(/invalid checkout status transition/);
    await expect(q(`UPDATE billing_checkout_sessions SET "stripeSessionId" = 'cs_other' WHERE id = '${co.ref}'`)).rejects.toThrow(/immutable once set/);
    await expect(q(`UPDATE billing_checkout_sessions SET plan = 'PRO' WHERE id = '${co.ref}'`)).rejects.toThrow(/identity is immutable/);
    await expect(q(`UPDATE billing_checkout_sessions SET "userId" = '${w.d.users.mgr1.id}' WHERE id = '${co.ref}'`)).rejects.toThrow(/identity is immutable/);
    await expect(q(`INSERT INTO billing_checkout_sessions (id, "companyId", "userId", plan, status, "updatedAt") VALUES ('x2', '${A()}', '${payA()}', 'PRO', 'open', now())`)).rejects.toThrow(/open_has_session_check/);
    await expect(q(`INSERT INTO billing_checkout_sessions (id, "companyId", "userId", plan, "updatedAt") VALUES ('x3', '${A()}', '${payA()}', 'FREE', now())`)).rejects.toThrow(/plan_check/);
    // 台帳: 形・種別・結果の制約
    await expect(q(`INSERT INTO app_billing.webhook_events (event_id, event_type, stripe_created, outcome) VALUES ('bad', 'invoice.paid', now(), 'applied')`)).rejects.toThrow(/event_id_check|check/i);
    await expect(q(`INSERT INTO app_billing.webhook_events (event_id, event_type, stripe_created, outcome) VALUES ('evt_a', 'customer.created', now(), 'applied')`)).rejects.toThrow(/event_type_check|check/i);
    await expect(q(`INSERT INTO app_billing.webhook_events (event_id, event_type, stripe_created, outcome) VALUES ('evt_a', 'invoice.paid', now(), 'whatever')`)).rejects.toThrow(/outcome_check|check/i);
  });

  it("法人Aに契約状態があっても、法人Bの記録・契約は作成・参照に影響しない(法人ごとに独立)", async () => {
    const a = await startCheckout(A());
    await activate(a, 10);
    const b = await startCheckout(B(), payB(), "PRO");
    expect(await apply({ type: "checkout.session.completed", created: 20, customer: id("cus_"), subscription: id("sub_"), session: b.session, ref: b.ref })).toBe("applied");
    expect((await account(A())).stripeCustomerId).toBe(a.customer);
    expect((await account(B())).plan).toBe("PRO");
    expect(await admin.billingAccount.count()).toBe(2);
    expect(await ledger()).toHaveLength(4);
  });
});
