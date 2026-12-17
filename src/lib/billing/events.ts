/**
 * Stripe のイベント(署名検証済み)を、契約状態を反映するDB関数へ渡す正規化した値へ変換する。
 * - 法人の特定には使わない(DBが Checkout の記録 ID と Stripe の顧客/契約ID から決める)。metadata は読まない。
 * - 本文・顧客情報は保持しない。取り出すのは ID・状態・Price ID・期間・フラグだけ。
 */
import type Stripe from "stripe";
import { type Plan, planForPrice } from "./plans";

export type ApplyArgs = {
  eventId: string;
  eventType: string;
  created: Date;
  customerId: string | null;
  subscriptionId: string | null;
  checkoutSessionId: string | null;
  clientReferenceId: string | null;
  status: string | null;
  plan: Plan | null;
  priceId: string | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean | null;
};

export type Normalized =
  | { kind: "apply"; args: ApplyArgs }
  /** 対象外のイベント種別・契約モード以外・Stripeの顧客に結び付かないもの(2xxで受領のみ) */
  | { kind: "skip" }
  /** 課金に関する旗(返金・不正申告・チャージバック): 顧客を引くために charge の取得が要る */
  | { kind: "needs_charge"; chargeId: string; base: ApplyArgs };

export const SUPPORTED_EVENT_TYPES = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.paid",
  "invoice.payment_failed",
  "charge.dispute.created",
  "charge.refunded",
  "radar.early_fraud_warning.created",
] as const;

const idOf = (v: unknown): string | null => {
  if (typeof v === "string") return v || null;
  if (v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string") return (v as { id: string }).id || null;
  return null;
};
const date = (sec: unknown): Date | null => (typeof sec === "number" && Number.isFinite(sec) ? new Date(sec * 1000) : null);

export function normalizeEvent(event: Stripe.Event, prices: Readonly<Record<Plan, string | null>>): Normalized {
  const base: ApplyArgs = {
    eventId: event.id,
    eventType: event.type,
    created: new Date(event.created * 1000),
    customerId: null,
    subscriptionId: null,
    checkoutSessionId: null,
    clientReferenceId: null,
    status: null,
    plan: null,
    priceId: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: null,
  };
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
    case "checkout.session.async_payment_failed": {
      const s = event.data.object;
      if (s.mode !== "subscription") return { kind: "skip" };
      return {
        kind: "apply",
        args: {
          ...base,
          checkoutSessionId: s.id,
          clientReferenceId: s.client_reference_id ?? null,
          customerId: idOf(s.customer),
          subscriptionId: idOf(s.subscription),
        },
      };
    }
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const sub = event.data.object;
      const items = sub.items?.data ?? [];
      // 1契約=1品目・数量1だけをプランとして認める。それ以外は未知(権限なし)にする
      const only = items.length === 1 && (items[0].quantity ?? 1) === 1 ? items[0] : null;
      const priceId = only ? idOf(only.price) : null;
      return {
        kind: "apply",
        args: {
          ...base,
          customerId: idOf(sub.customer),
          subscriptionId: sub.id,
          status: sub.status,
          priceId,
          plan: planForPrice(priceId, prices),
          currentPeriodEnd: only ? date(only.current_period_end) : null,
          cancelAtPeriodEnd: sub.cancel_at_period_end,
        },
      };
    }
    case "invoice.paid":
    case "invoice.payment_failed": {
      const inv = event.data.object;
      const subscriptionId = idOf(inv.parent?.subscription_details?.subscription);
      if (!subscriptionId) return { kind: "skip" }; // 契約に結び付かない請求
      return { kind: "apply", args: { ...base, customerId: idOf(inv.customer), subscriptionId } };
    }
    case "charge.refunded": {
      const customerId = idOf(event.data.object.customer);
      return customerId ? { kind: "apply", args: { ...base, customerId } } : { kind: "skip" };
    }
    case "charge.dispute.created": {
      const chargeId = idOf(event.data.object.charge);
      return chargeId ? { kind: "needs_charge", chargeId, base } : { kind: "skip" };
    }
    case "radar.early_fraud_warning.created": {
      const chargeId = idOf(event.data.object.charge);
      return chargeId ? { kind: "needs_charge", chargeId, base } : { kind: "skip" };
    }
    default:
      return { kind: "skip" };
  }
}
