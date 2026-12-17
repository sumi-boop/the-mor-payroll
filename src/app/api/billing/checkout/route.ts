import type { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { HttpError } from "@/lib/talmo/authz";
import { createCheckout } from "@/lib/billing/service";
import { createStripe } from "@/lib/billing/stripeClient";
import { withActor } from "@/lib/billing/route";
import { BODY_LIMITS, BodyLimitError, readJsonBody } from "@/lib/http/bodyLimit";

export const dynamic = "force-dynamic";

// 法人IDなど余計なキーは受け付けない(strict)。法人はログイン中の本人から決まる
const body = z.strictObject({ plan: z.enum(["STANDARD", "PRO"]) });

export async function POST(request: NextRequest) {
  return withActor(
    request,
    async (actor) => {
      const raw = await readJsonBody(request, BODY_LIMITS.checkout).catch((e) => {
        if (e instanceof BodyLimitError) throw e;
        return null;
      });
      const parsed = body.safeParse(raw);
      if (!parsed.success) throw new HttpError(400, "プランの指定が正しくありません");
      return createCheckout(prisma, actor, parsed.data.plan, { stripe: createStripe });
    },
    { mutating: true }
  );
}
