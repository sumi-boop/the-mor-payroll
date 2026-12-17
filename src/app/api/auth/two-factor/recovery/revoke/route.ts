import { z } from "zod";
import { openTwoFactorRequest, checkSecondFactor, json, reconfirmPassword, reissueSession, secondFactorFields } from "@/lib/auth/twoFactorHttp";
import { revokeAllRecoveryCodes } from "@/lib/auth/twoFactor";

export const dynamic = "force-dynamic";

/** 回復コードの全失効(再生成はしない。コードを紛失・漏えいしたときに、まず無効にする用)。パスワード + 現在のTOTPまたは回復コード */
export async function POST(request: Request) {
  const r = await openTwoFactorRequest(request, { schema: z.strictObject({ password: z.string().min(1).max(200), ...secondFactorFields }), allowStates: ["ok"] });
  if ("error" in r) return r.error;
  const { ctx, body } = r;
  const bad = await reconfirmPassword(ctx.user.userId, body.password);
  if (bad) return bad;
  const { error } = await checkSecondFactor(ctx, body, "recovery_revoke");
  if (error) return error;
  const revoked = await revokeAllRecoveryCodes(ctx.user);
  await reissueSession(ctx, { stepUp: true });
  return json({ ok: true, revoked });
}
