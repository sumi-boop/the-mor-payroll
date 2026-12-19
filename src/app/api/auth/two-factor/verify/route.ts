import { z } from "zod";
import { openTwoFactorRequest, checkSecondFactor, json, reissueSession, secondFactorFields } from "@/lib/auth/twoFactorHttp";
import { getTwoFactorStatus } from "@/lib/auth/twoFactor";
import { issueTrustedDevice } from "@/lib/auth/trustedDevice";

export const dynamic = "force-dynamic";

/**
 * ログイン後の2FA確認(state=verify_required)と、高感度操作の前のstep-up(state=ok)を兼ねる。
 * TOTP または 回復コードのどちらか一方。成功するとセッションを「2FA完了・step-up更新」で作り直す。
 */
export async function POST(request: Request) {
  const r = await openTwoFactorRequest(request, {
    schema: z.strictObject({ ...secondFactorFields, rememberDevice: z.boolean().optional() }),
    allowStates: ["ok", "verify_required"],
  });
  if ("error" in r) return r.error;
  const { ctx, body } = r;
  const purpose = ctx.state === "verify_required" ? "login" : "step_up";
  const { result, error } = await checkSecondFactor(ctx, { code: body.code, recoveryCode: body.recoveryCode }, purpose);
  if (error) return error;
  await reissueSession(ctx, { tf: true, stepUp: true });
  const out: Record<string, unknown> = { ok: true, method: result.ok ? result.method : undefined };
  // 「この端末でログインを保持」: ログイン直後の認証アプリ(TOTP)のコードが通ったときだけ、2FA有効な従業員本人に発行する
  // (回復コードでは発行しない。step-upの確認・店長・給与担当でも発行しない)
  if (body.rememberDevice === true && ctx.state === "verify_required" && ctx.user.role === "employee" && result.ok && result.method === "totp") {
    try {
      out.deviceRemembered = await issueTrustedDevice(ctx.user);
    } catch {
      out.deviceRemembered = false; // 保持に失敗してもログイン自体は完了している
    }
  }
  if (result.ok && result.method === "recovery") {
    // 回復コードで入った: 残りの数を知らせ、再生成を促す(設定画面から)
    out.recoveryRemaining = (await getTwoFactorStatus(ctx.user, ctx.requiredByRole)).recoveryRemaining;
  }
  return json(out);
}
