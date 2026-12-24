import { z } from "zod";
import { openTwoFactorRequest, json, reissueSession } from "@/lib/auth/twoFactorHttp";
import { authenticationResponseSchema, finishAuthentication, getWebAuthnConfig } from "@/lib/auth/passkey";
import { bindingOf, passkeyFailure, rateLimited } from "@/lib/auth/passkeyHttp";
import { BODY_LIMITS } from "@/lib/http/bodyLimit";

export const dynamic = "force-dynamic";

/** パスキーでの確認の完了。成功するとセッションを「2FA完了・step-up更新」で作り直す(TOTP の verify と同じ扱い) */
export async function POST(request: Request) {
  const r = await openTwoFactorRequest(request, {
    schema: z.strictObject({ purpose: z.enum(["login", "step_up"]), response: authenticationResponseSchema }),
    allowStates: ["ok", "verify_required"],
    bodyLimit: BODY_LIMITS.passkey,
  });
  if ("error" in r) return r.error;
  const { ctx, body } = r;
  if ((body.purpose === "login") !== (ctx.state === "verify_required")) return json({ error: "この操作はいまは実行できません" }, 403);
  if (!getWebAuthnConfig()) return passkeyFailure({ ok: false, reason: "unavailable" });
  const limited = rateLimited(ctx.user.userId, "passkey-verify", 10);
  if (limited) return limited;
  const out = await finishAuthentication(ctx.user, bindingOf(ctx.session), body.purpose, body.response as never);
  if (!out.ok) return passkeyFailure(out);
  await reissueSession(ctx, { tf: true, stepUp: true });
  return json({ ok: true, method: "passkey" });
}
