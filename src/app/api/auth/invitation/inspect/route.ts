import { z } from "zod";
import { fail, guardPublic, json, limitBy, readJson } from "@/lib/auth/publicApi";
import { inspectInvitation } from "@/lib/auth/accountFlows";

export const dynamic = "force-dynamic";

/** 招待リンクの確認。トークンは本文(POST)で受ける(URLのクエリ・パスには載せない) */
export async function POST(request: Request) {
  try {
    guardPublic(request, "invitation-inspect", 30);
    const body = z.object({ token: z.string().max(100) }).safeParse(await readJson(request));
    if (!body.success) return json({ status: "invalid" });
    limitBy(body.data.token, "invitation-inspect-token", 20);
    return json(await inspectInvitation(body.data.token));
  } catch (e) {
    return fail(e);
  }
}
