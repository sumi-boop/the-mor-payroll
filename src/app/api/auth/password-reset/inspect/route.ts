import { z } from "zod";
import { fail, guardPublic, json, limitBy, readJson } from "@/lib/auth/publicApi";
import { inspectPasswordReset } from "@/lib/auth/accountFlows";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    guardPublic(request, "password-reset-inspect", 30);
    const body = z.object({ token: z.string().max(100) }).safeParse(await readJson(request));
    if (!body.success) return json({ status: "invalid" });
    limitBy(body.data.token, "password-reset-inspect-token", 20);
    return json(await inspectPasswordReset(body.data.token));
  } catch (e) {
    return fail(e);
  }
}
