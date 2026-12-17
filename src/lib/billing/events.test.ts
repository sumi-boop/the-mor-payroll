import { describe, it, expect } from "vitest";
import type Stripe from "stripe";
import { normalizeEvent } from "./events";

const prices = { STANDARD: "price_std_1", PRO: "price_pro_1" } as const;
const ev = (type: string, object: unknown, created = 1_800_000_000) => ({ id: "evt_1", type, created, data: { object } }) as unknown as Stripe.Event;

describe("イベントの正規化(metadataは読まない・顧客情報を持ち出さない)", () => {
  it("subscription.updated: 1品目・数量1のPrice IDだけがプランになる。期間終了は品目から", () => {
    const n = normalizeEvent(
      ev("customer.subscription.updated", {
        id: "sub_1", customer: "cus_1", status: "active", cancel_at_period_end: true, metadata: { companyId: "evil" },
        items: { data: [{ quantity: 1, price: { id: "price_pro_1" }, current_period_end: 1_802_592_000 }] },
      }),
      prices
    );
    expect(n.kind).toBe("apply");
    if (n.kind === "apply") {
      expect(n.args).toMatchObject({ subscriptionId: "sub_1", customerId: "cus_1", status: "active", plan: "PRO", priceId: "price_pro_1", cancelAtPeriodEnd: true });
      expect(n.args.currentPeriodEnd?.toISOString()).toBe(new Date(1_802_592_000 * 1000).toISOString());
      expect(JSON.stringify(n.args)).not.toContain("evil");
    }
  });

  it("未知のPrice・複数品目・数量2はプランなし(権限なし)", () => {
    const mk = (items: unknown[]) => normalizeEvent(ev("customer.subscription.created", { id: "sub_1", customer: "cus_1", status: "active", cancel_at_period_end: false, items: { data: items } }), prices);
    const unknown = mk([{ quantity: 1, price: { id: "price_unknown" }, current_period_end: 1_802_592_000 }]);
    const multi = mk([{ quantity: 1, price: { id: "price_std_1" } }, { quantity: 1, price: { id: "price_pro_1" } }]);
    const qty = mk([{ quantity: 2, price: { id: "price_std_1" } }]);
    for (const n of [unknown, multi, qty]) {
      expect(n.kind).toBe("apply");
      if (n.kind === "apply") expect(n.args.plan).toBeNull();
    }
  });

  it("checkout.session: 契約モードだけ。client_reference_id と顧客・契約を取り出す。支払いモードは対象外", () => {
    const ok = normalizeEvent(ev("checkout.session.completed", { id: "cs_1", mode: "subscription", client_reference_id: "bcs_1", customer: "cus_1", subscription: { id: "sub_1" } }), prices);
    expect(ok.kind === "apply" && ok.args).toMatchObject({ checkoutSessionId: "cs_1", clientReferenceId: "bcs_1", customerId: "cus_1", subscriptionId: "sub_1" });
    expect(normalizeEvent(ev("checkout.session.completed", { id: "cs_2", mode: "payment" }), prices).kind).toBe("skip");
  });

  it("invoice: 契約に結び付くものだけ(parent.subscription_details)", () => {
    const n = normalizeEvent(ev("invoice.paid", { customer: "cus_1", parent: { subscription_details: { subscription: "sub_1" } } }), prices);
    expect(n.kind === "apply" && n.args.subscriptionId).toBe("sub_1");
    expect(normalizeEvent(ev("invoice.payment_failed", { customer: "cus_1", parent: null }), prices).kind).toBe("skip");
  });

  it("charge.refunded は顧客があれば適用。dispute / 不正申告は charge の取得が必要", () => {
    expect(normalizeEvent(ev("charge.refunded", { customer: "cus_1" }), prices).kind).toBe("apply");
    expect(normalizeEvent(ev("charge.refunded", { customer: null }), prices).kind).toBe("skip");
    const d = normalizeEvent(ev("charge.dispute.created", { charge: "ch_1" }), prices);
    expect(d.kind === "needs_charge" && d.chargeId).toBe("ch_1");
    const f = normalizeEvent(ev("radar.early_fraud_warning.created", { charge: { id: "ch_2" } }), prices);
    expect(f.kind === "needs_charge" && f.chargeId).toBe("ch_2");
  });

  it("対象外のイベント種別は skip", () => {
    expect(normalizeEvent(ev("customer.created", { id: "cus_1" }), prices).kind).toBe("skip");
  });
});
