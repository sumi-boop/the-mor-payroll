import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { checkHealth } from "@/lib/billing/health";

export const dynamic = "force-dynamic";

export async function GET() {
  const h = await checkHealth(prisma);
  return NextResponse.json(h, { status: h.status === "ok" ? 200 : 503, headers: { "Cache-Control": "no-store" } });
}
