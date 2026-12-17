import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { loadPortalConfig } from "@/lib/billing/config";
import { createStripe, verifyWebhook } from "@/lib/billing/stripeClient";
import { handleWebhook } from "@/lib/billing/webhook";
import { BODY_LIMITS, BodyLimitError, readBodyBytes } from "@/lib/http/bodyLimit";
import { HttpError } from "@/lib/talmo/httpError";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Stripe Webhook。認証はStripe署名(Cookieなし・同一オリジン確認なし)。
 * 署名検証は raw body(バイト列のまま。512KiBまでストリームで読み、超過は413)で行う。JSONとして解析してから検証しない。
 * 本文・署名・秘密値はログに出さない。
 */
export async function POST(request: NextRequest) {
  try {
    const raw = Buffer.from(await readBodyBytes(request, BODY_LIMITS.stripeWebhook));
    const r = await handleWebhook(prisma, raw, request.headers.get("stripe-signature"), {
      verify: verifyWebhook,
      stripeForLookup: () => {
        const cfg = loadPortalConfig();
        return cfg.ok ? createStripe(cfg.apiKey) : null;
      },
    });
    return NextResponse.json(r.body, { status: r.status, headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    if (e instanceof BodyLimitError) return NextResponse.json({ received: false }, { status: 413, headers: { "Cache-Control": "no-store" } });
    if (e instanceof HttpError) return NextResponse.json({ received: false }, { status: e.status, headers: { "Cache-Control": "no-store" } });
    console.error("stripe webhook error:", e instanceof Error ? e.name : "unknown");
    return NextResponse.json({ received: false }, { status: 500, headers: { "Cache-Control": "no-store" } });
  }
}
