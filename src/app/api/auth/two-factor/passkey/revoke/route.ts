import { z } from "zod";
import { openTwoFactorRequest, json, reconfirmPassword, reissueSession } from "@/lib/auth/twoFactorHttp";
import { listPasskeys, revokePasskey } from "@/lib/auth/passkey";
import { bindingOf, rateLimited } from "@/lib/auth/passkeyHttp";
import { isStepUpFresh } from "@/lib/auth/session";
import { STEP_UP_REQUIRED_BODY } from "@/lib/auth/apiAuth";

export const dynamic = "force-dynamic";

/**
 * パスキーの失効。2FA完了済みで直近のstep-upがあるセッションに、パスワードの再確認を加える。
 * 特権ロールは最後の第二要素(他のパスキーも認証アプリも残らない状態)にできない(DBが拒否する)。成功すると他端末のセッションは失効する。
 */
export async function POST(request: Request) {
  const r = await openTwoFactorRequest(request, { schema: z.strictObject({ passkeyId: z.string().min(1).max(64), password: z.string().min(1).max(200) }), allowStates: ["ok"] });
  if ("error" in r) return r.error;
  const { ctx, body } = r;
  if (!isStepUpFresh(ctx.session)) return json(STEP_UP_REQUIRED_BODY, 403);
  const limited = rateLimited(ctx.user.userId, "passkey-revoke", 10);
  if (limited) return limited;
  const bad = await reconfirmPassword(ctx.user.userId, body.password);
  if (bad) return bad;
  const out = await revokePasskey(ctx.user, bindingOf(ctx.session), body.passkeyId);
  if (!out.ok) {
    if (out.reason === "last_factor") return json({ error: "最後の2段階認証は削除できません。先に別のパスキーまたは認証アプリを登録してください", code: "last_factor" }, 400);
    if (out.reason === "stale") return json({ error: "ログインの状態が更新されました。もう一度お試しください", code: "passkey_stale" }, 409);
    return json({ error: "パスキーが見つかりません" }, 404);
  }
  await reissueSession(ctx, { twoFactorVersion: out.twoFactorVersion, tf: true, stepUp: false });
  return json({ ok: true, passkeys: await listPasskeys(ctx.user) });
}
