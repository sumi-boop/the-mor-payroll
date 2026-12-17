import { z } from "zod";
import { openTwoFactorRequest, checkSecondFactor, json, reconfirmPassword, secondFactorFields } from "@/lib/auth/twoFactorHttp";
import { getTwoFactorStatus, startSetup } from "@/lib/auth/twoFactor";
import { isTotpEncryptionConfigured } from "@/lib/auth/totpCrypto";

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
  const out = await startSetup(ctx.user);
  return json({ ok: true, reset: status.enabled, secret: out.secret, otpauthUri: out.otpauthUri });
}
