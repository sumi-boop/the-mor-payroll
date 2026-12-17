import "server-only";
import Stripe from "stripe";
import type { StripeLike } from "./types";

/**
 * Stripe Node SDK(23.2.0)のクライアント。キーは呼び出し側が環境変数から読んだものだけを渡す(ソースに書かない)。
 * API version は SDK 既定(固定しない)。リトライはネットワーク障害のみ(冪等キー付きの作成要求に限り安全)。
 */
export function createStripe(apiKey: string): StripeLike {
  return new Stripe(apiKey, { maxNetworkRetries: 2, timeout: 20_000, appInfo: { name: "talmo" } }) as unknown as StripeLike;
}

/** Webhook の署名検証(キー不要。シークレットだけで検証できる)。raw body の文字列をそのまま渡すこと */
export function verifyWebhook(rawBody: Buffer | string, signature: string, secret: string): Stripe.Event {
  return Stripe.webhooks.constructEvent(rawBody, signature, secret);
}
