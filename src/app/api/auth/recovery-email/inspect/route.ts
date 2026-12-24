import { fail, json, openRecoveryEmailRequest } from "@/lib/auth/recoveryEmailHttp";
import { prisma } from "@/lib/db";
import { inspectRecoveryEmailLink } from "@/lib/talmo/services/recoveryEmail";

export const dynamic = "force-dynamic";

/** リンクの状態の確認(読み取りだけ。開いただけ・プレビューでは何も確定しない)。ログイン中の申請本人だけに「有効」を返す */
export async function POST(request: Request) {
  const r = await openRecoveryEmailRequest(request, "recovery-email-inspect", 30);
  if ("res" in r) return r.res;
  try {
    return json(await inspectRecoveryEmailLink(prisma, r.actor, { token: r.token }));
  } catch (e) {
    return fail(e);
  }
}
