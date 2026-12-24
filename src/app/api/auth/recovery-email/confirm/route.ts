import { fail, json, openRecoveryEmailRequest } from "@/lib/auth/recoveryEmailHttp";
import { prisma } from "@/lib/db";
import { confirmRecoveryEmail } from "@/lib/talmo/services/recoveryEmail";

export const dynamic = "force-dynamic";

/** 確定。申請した本人がログインしたセッションでの、明示的なPOSTだけが登録を確定する(GETは無い) */
export async function POST(request: Request) {
  const r = await openRecoveryEmailRequest(request, "recovery-email-confirm", 10);
  if ("res" in r) return r.res;
  try {
    return json(await confirmRecoveryEmail(prisma, r.actor, { token: r.token }));
  } catch (e) {
    return fail(e);
  }
}
