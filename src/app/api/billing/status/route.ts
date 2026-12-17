import type { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { getBillingStatus } from "@/lib/billing/service";
import { withActor } from "@/lib/billing/route";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  return withActor(request, (actor) => getBillingStatus(prisma, actor), { mutating: false });
}
