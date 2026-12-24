import { z } from "zod";
import { openTwoFactorRequest, json } from "@/lib/auth/twoFactorHttp";
import { beginAuthentication, getWebAuthnConfig } from "@/lib/auth/passkey";
import { bindingOf, passkeyFailure, rateLimited } from "@/lib/auth/passkeyHttp";

export const dynamic = "force-dynamic";

/**
 * パスキーでの確認の開始。purpose=login はパスワード後の2FA確認(state=verify_required)、purpose=step_up は高感度操作の前の追加確認(state=ok)。
 * 用途ごとに別のチャレンジで、他の用途には使えない。
 */
export async function POST(request: Request) {
  const r = await openTwoFactorRequest(request, { schema: z.strictObject({ purpose: z.enum(["login", "step_up"]) }), allowStates: ["ok", "verify_required"] });
  if ("error" in r) return r.error;
  const { ctx, body } = r;
  if ((body.purpose === "login") !== (ctx.state === "verify_required")) return json({ error: "この操作はいまは実行できません" }, 403);
  if (!getWebAuthnConfig()) return passkeyFailure({ ok: false, reason: "unavailable" });
  const limited = rateLimited(ctx.user.userId, "passkey-options", 20);
  if (limited) return limited;
  const out = await beginAuthentication(ctx.user, bindingOf(ctx.session), body.purpose);
  if (!out.ok) return passkeyFailure(out);
  return json({ ok: true, options: out.options });
}
