import { z } from "zod";
import { openTwoFactorRequest, json, reissueSession } from "@/lib/auth/twoFactorHttp";
import { finishRegistration, getWebAuthnConfig, listPasskeys, registrationResponseSchema } from "@/lib/auth/passkey";
import { bindingOf, passkeyFailure, rateLimited, registrationMode } from "@/lib/auth/passkeyHttp";
import { BODY_LIMITS } from "@/lib/http/bodyLimit";

export const dynamic = "force-dynamic";

/**
 * パスキー登録の完了。チャレンジは検証の前に消費する。成功すると twoFactorVersion が上がり(他端末のセッションは失効)、
 * このセッションは「2FA完了・step-up更新」で作り直す(ユーザー検証つきの署名を確認したため)。回復コードは発行しない(2つ目のパスキーの登録を促す)。
 */
export async function POST(request: Request) {
  const r = await openTwoFactorRequest(request, {
    schema: z.strictObject({ response: registrationResponseSchema, label: z.string().max(100).optional() }),
    allowStates: ["ok", "setup_required"],
    bodyLimit: BODY_LIMITS.passkey,
  });
  if ("error" in r) return r.error;
  const { ctx, body } = r;
  if (!getWebAuthnConfig()) return passkeyFailure({ ok: false, reason: "unavailable" });
  const m = registrationMode(ctx);
  if (!m.ok) return m.res;
  const limited = rateLimited(ctx.user.userId, "passkey-register-verify", 10);
  if (limited) return limited;
  const out = await finishRegistration(ctx.user, bindingOf(ctx.session), m.mode, body.response as never, body.label);
  if (!out.ok) return passkeyFailure(out);
  await reissueSession(ctx, { twoFactorVersion: out.twoFactorVersion, tf: true, stepUp: true });
  return json({ ok: true, mode: out.mode, passkeys: await listPasskeys(ctx.user) });
}
