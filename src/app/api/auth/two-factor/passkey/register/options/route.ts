import { z } from "zod";
import { openTwoFactorRequest, json, reconfirmPassword } from "@/lib/auth/twoFactorHttp";
import { beginRegistration, getWebAuthnConfig } from "@/lib/auth/passkey";
import { bindingOf, passkeyFailure, rateLimited, registrationMode } from "@/lib/auth/passkeyHttp";

export const dynamic = "force-dynamic";

/**
 * パスキー登録の開始。パスワードを再確認し、登録の前提(新規=直近のパスワード認証 / 追加=直近のstep-up)を満たすときだけ、短命・一回限りのチャレンジを発行する。
 * RP ID・origin は環境変数から(リクエストのヘッダーは使わない)。ユーザー検証(UV)必須・発見可能な資格情報(passkey)を要求する。
 */
export async function POST(request: Request) {
  const r = await openTwoFactorRequest(request, { schema: z.strictObject({ password: z.string().min(1).max(200) }), allowStates: ["ok", "setup_required"] });
  if ("error" in r) return r.error;
  const { ctx, body } = r;
  if (!getWebAuthnConfig()) return passkeyFailure({ ok: false, reason: "unavailable" });
  const m = registrationMode(ctx);
  if (!m.ok) return m.res;
  const limited = rateLimited(ctx.user.userId, "passkey-register", 10);
  if (limited) return limited;
  const bad = await reconfirmPassword(ctx.user.userId, body.password);
  if (bad) return bad;
  const out = await beginRegistration(ctx.user, bindingOf(ctx.session), m.mode);
  if (!out.ok) return passkeyFailure(out);
  return json({ ok: true, mode: m.mode, options: out.options });
}
