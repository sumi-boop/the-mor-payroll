import { z } from "zod";
import { openTwoFactorRequest, checkSecondFactor, json, reconfirmPassword, secondFactorFields } from "@/lib/auth/twoFactorHttp";
import { getTwoFactorStatus, startSetup } from "@/lib/auth/twoFactor";
import { isTotpEncryptionConfigured } from "@/lib/auth/totpCrypto";
import { getPartialSession } from "@/lib/auth/dal";
import { isStepUpFresh } from "@/lib/auth/session";
import { STEP_UP_REQUIRED_BODY } from "@/lib/auth/apiAuth";

export const dynamic = "force-dynamic";

/**
 * 2FAの設定開始。パスワードを再確認 → 新しい秘密を作る(応答で一度だけ返す。QRはこの値から画面内で生成する)。
 * すでに有効な場合(再設定)は、さらに現在のTOTPまたは回復コードが要る。この時点では有効化されない(確認のTOTP入力で初めて切り替わる)。
 */
export async function POST(request: Request) {
  const r = await openTwoFactorRequest(request, { schema: z.strictObject({ password: z.string().min(1).max(200), ...secondFactorFields }), allowStates: ["ok", "setup_required"] });
  if ("error" in r) return r.error;
  const { ctx, body } = r;
  if (!isTotpEncryptionConfigured()) return json({ error: "2段階認証の設定は現在利用できません。管理者に連絡してください" }, 503);

  const bad = await reconfirmPassword(ctx.user.userId, body.password);
  if (bad) return bad;
  const status = await getTwoFactorStatus(ctx.user, ctx.requiredByRole);
  if (status.enabled) {
    const { error } = await checkSecondFactor(ctx, body, "setup");
    if (error) return error;
  }
  // パスキーだけを持つ利用者が認証アプリを追加する場合も、「すでに第二要素がある」ので、直近のstep-up(パスキーまたはTOTP)が済んだ2FA完了済みセッションだけに許す
  else if (((await getPartialSession())?.passkeyCount ?? 0) > 0 && !(ctx.state === "ok" && isStepUpFresh(ctx.session))) {
    return json(STEP_UP_REQUIRED_BODY, 403);
  }
  const out = await startSetup(ctx.user);
  return json({ ok: true, reset: status.enabled, secret: out.secret, otpauthUri: out.otpauthUri });
}
