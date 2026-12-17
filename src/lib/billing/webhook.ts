/**
 * Webhook の処理本体(署名検証 → 正規化 → DB関数)。HTTPの外側(route.ts)は raw body を渡すだけ。
 * 結果は HTTP ステータスに写す。秘密値・本文・個人情報は戻り値にもログにも含めない。
 */
import type { PrismaClient } from "@prisma/client";
import { loadPriceMap, loadWebhookSecret } from "./config";
import { applyEvent, type ApplyOutcome } from "./webhookDb";
import { type ApplyArgs, normalizeEvent } from "./events";
import type { StripeLike } from "./types";
import type Stripe from "stripe";

export const GRACE_DAYS = 7;
export const MAX_BODY_BYTES = 512 * 1024;

export type WebhookDeps = {
  verify: (raw: Buffer | string, signature: string, secret: string) => Stripe.Event;
  /** チャージバック・不正申告の顧客を引く(charge の取得)。Stripe のキーが無ければ null */
  stripeForLookup: () => StripeLike | null;
  env?: Readonly<Record<string, string | undefined>>;
};

export type WebhookResult = { status: number; body: { received: boolean; outcome?: ApplyOutcome | "skipped" | "error" } };

export async function handleWebhook(db: PrismaClient, raw: Buffer | string, signature: string | null, deps: WebhookDeps): Promise<WebhookResult> {
  const env = deps.env ?? process.env;
  const secret = loadWebhookSecret(env);
  if (!secret) return { status: 503, body: { received: false, outcome: "error" } }; // 設定不備は fail closed
  if (!signature || (typeof raw === "string" ? Buffer.byteLength(raw, "utf8") : raw.byteLength) > MAX_BODY_BYTES) return { status: 400, body: { received: false } };

  let event: Stripe.Event;
  try {
    event = deps.verify(raw, signature, secret);
  } catch {
    return { status: 400, body: { received: false } }; // 署名不正・期限切れ・形式不正(理由は返さない)
  }

  const n = normalizeEvent(event, loadPriceMap(env));
  if (n.kind === "skip") return { status: 200, body: { received: true, outcome: "skipped" } };

  let args: ApplyArgs;
  if (n.kind === "needs_charge") {
    const stripe = deps.stripeForLookup();
    if (!stripe) return { status: 503, body: { received: false, outcome: "error" } };
    try {
      const ch = await stripe.charges.retrieve(n.chargeId);
      const customerId = typeof ch.customer === "string" ? ch.customer : ch.customer?.id ?? null;
      if (!customerId) return { status: 200, body: { received: true, outcome: "skipped" } };
      args = { ...n.base, customerId };
    } catch {
      return { status: 503, body: { received: false, outcome: "error" } }; // 一時障害: Stripe が再送する
    }
  } else {
    args = n.args;
  }

  try {
    const outcome = await applyEvent(db, args, GRACE_DAYS);
    // unlinked: 法人に結び付く前に届いた(順不同)。DBは記録せず、再送で再処理させる
    if (outcome === "unlinked") return { status: 503, body: { received: false, outcome } };
    return { status: 200, body: { received: true, outcome } };
  } catch (e) {
    // 入力の形が不正(DBの境界検査)は再送しても直らない: 400。それ以外(DB障害など)は再送させる
    const msg = e instanceof Error ? e.message : "";
    if (/invalid (event|plan)|unsupported event|status is required/.test(msg)) return { status: 400, body: { received: false } };
    return { status: 500, body: { received: false, outcome: "error" } };
  }
}
