import type { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { createPortal } from "@/lib/billing/service";
import { createStripe } from "@/lib/billing/stripeClient";
import { withActor } from "@/lib/billing/route";

export const dynamic = "force-dynamic";

/** 本文は読まない(法人は本人から決まる)。給与担当だけ */
export async function POST(request: NextRequest) {
  return withActor(request, (actor) => createPortal(prisma, actor, { stripe: createStripe }), { mutating: true });
}
