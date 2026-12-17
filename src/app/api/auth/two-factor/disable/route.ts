import { z } from "zod";
import { openTwoFactorRequest, checkSecondFactor, json, reconfirmPassword, reissueSession, secondFactorFields } from "@/lib/auth/twoFactorHttp";
import { disableTwoFactor } from "@/lib/auth/twoFactor";

export const dynamic = "force-dynamic";

/** 2FAの無効化(従業員のみ)。パスワード + 現在のTOTPまたは回復コード。店長・給与担当は必須のため無効化できない(再設定のみ) */
export async function POST(request: Request) {
  const r = await openTwoFactorRequest(request, { schema: z.strictObject({ password: z.string().min(1).max(200), ...secondFactorFields }), allowStates: ["ok"] });
  if ("error" in r) return r.error;
  const { ctx, body } = r;
  if (ctx.requiredByRole) return json({ error: "店長・給与担当は2段階認証が必須のため、無効にはできません。認証アプリを変更する場合は「再設定」を行ってください" }, 403);
  const bad = await reconfirmPassword(ctx.user.userId, body.password);
  if (bad) return bad;
  const { error } = await checkSecondFactor(ctx, body, "disable");
  if (error) return error;
  const res = await disableTwoFactor(ctx.user);
  if (res.status !== "ok" || res.twoFactorVersion === null) return json({ error: "2段階認証を無効にできませんでした" }, 400);
  await reissueSession(ctx, { twoFactorVersion: res.twoFactorVersion, tf: true, stepUp: false });
  return json({ ok: true });
}
