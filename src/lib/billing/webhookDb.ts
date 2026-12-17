/**
 * 署名検証済みのWebhook処理だけが、法人コンテキストの外で呼ぶDB関数(契約状態の反映)。
 * 呼び出し元は webhook.ts のみ(静的試験で固定)。DBが冪等・順不同・Stripe IDの乗っ取り防止を保証する。
 */
import type { PrismaClient } from "@prisma/client";
import type { ApplyArgs } from "./events";

export type ApplyOutcome = "applied" | "stale" | "ignored" | "conflict" | "duplicate" | "unlinked";

export async function applyEvent(db: PrismaClient, a: ApplyArgs, graceDays: number): Promise<ApplyOutcome> {
  const rows = await db.$queryRaw<{ r: ApplyOutcome }[]>`
    SELECT app_billing.apply_event(
      ${a.eventId}, ${a.eventType}, ${a.created}::timestamptz, ${a.customerId}, ${a.subscriptionId}, ${a.checkoutSessionId},
      ${a.clientReferenceId}, ${a.status}, ${a.plan}, ${a.priceId}, ${a.currentPeriodEnd}::timestamptz, ${a.cancelAtPeriodEnd}, ${graceDays}::integer
    ) AS r`;
  return rows[0].r;
}
