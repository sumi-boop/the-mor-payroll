import { z } from "zod";
import { openTwoFactorRequest, checkSecondFactor, json, reconfirmPassword, reissueSession, secondFactorFields } from "@/lib/auth/twoFactorHttp";
import { regenerateRecoveryCodes } from "@/lib/auth/twoFactor";

export const dynamic = "force-dynamic";

/** 回復コードの再生成。パスワード + 現在のTOTPまたは回復コード。古い未使用コードはすべて失効し、新しいコードを一度だけ返す */
export async function POST(request: Request) {
  const r = await openTwoFactorRequest(request, { schema: z.strictObject({ password: z.string().min(1).max(200), ...secondFactorFields }), allowStates: ["ok"] });
  if ("error" in r) return r.error;
  const { ctx, body } = r;
  const bad = await reconfirmPassword(ctx.user.userId, body.password);
  if (bad) return bad;
  const { error } = await checkSecondFactor(ctx, body, "recovery_regenerate");
  if (error) return error;
  const res = await regenerateRecoveryCodes(ctx.user);
  if (!res.ok) return json({ error: "回復コードを再生成できませんでした" }, 400);
  await reissueSession(ctx, { stepUp: true });
  return json({ ok: true, recoveryCodes: res.recoveryCodes });
}
