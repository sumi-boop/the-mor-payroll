import { openTwoFactorRequest, json } from "@/lib/auth/twoFactorHttp";
import { getTwoFactorStatus } from "@/lib/auth/twoFactor";
import { isStepUpFresh } from "@/lib/auth/session";

export const dynamic = "force-dynamic";

/** 2FAの設定状況(秘密・hashは含めない)。2FA未完了のセッションも見られる(設定・検証の画面のため) */
export async function GET(request: Request) {
  const r = await openTwoFactorRequest(request, { allowStates: ["ok", "verify_required", "setup_required"], method: "GET" });
  if ("error" in r) return r.error;
  const { ctx } = r;
  // 検証待ちの間は、回復コードの残数などの詳細は出さない(本人確認前)
  if (ctx.state === "verify_required") return json({ state: ctx.state, required: true, enabled: true });
  const status = await getTwoFactorStatus(ctx.user, ctx.requiredByRole);
  return json({ state: ctx.state, ...status, stepUpActive: isStepUpFresh(ctx.session) });
}
