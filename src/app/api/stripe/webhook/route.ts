import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { loadPortalConfig } from "@/lib/billing/config";
import { createStripe, verifyWebhook } from "@/lib/billing/stripeClient";
import { handleWebhook } from "@/lib/billing/webhook";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Stripe Webhook。認証はStripe署名(Cookieなし・同一オリジン確認なし)。
 * 署名検証は raw body(request.text())で行う。JSONとして解析してから検証しない。
 * 本文・署名・秘密値はログに出さない。
 */
export async function POST(request: NextRequest) {
  try {
    const raw = await request.text();
    const r = await handleWebhook(prisma, raw, request.headers.get("stripe-signature"), {
      verify: verifyWebhook,
      stripeForLookup: () => {
        const cfg = loadPortalConfig();
        return cfg.ok ? createStripe(cfg.apiKey) : null;
      },
    });
    return NextResponse.json(r.body, { status: r.status, headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("stripe webhook error:", e instanceof Error ? e.name : "unknown");
    return NextResponse.json({ received: false }, { status: 500, headers: { "Cache-Control": "no-store" } });
  }
}
