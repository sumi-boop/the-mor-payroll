import { openTwoFactorRequest, json } from "@/lib/auth/twoFactorHttp";
import { getTwoFactorStatus } from "@/lib/auth/twoFactor";
import { isStepUpFresh } from "@/lib/auth/session";
import { getPartialSession } from "@/lib/auth/dal";
import { getWebAuthnConfig, hasUsablePasskey, listPasskeys } from "@/lib/auth/passkey";

export const dynamic = "force-dynamic";

/** 2FAの設定状況(秘密・hashは含めない)。2FA未完了のセッションも見られる(設定・検証の画面のため) */
export async function GET(request: Request) {
  const r = await openTwoFactorRequest(request, { allowStates: ["ok", "verify_required", "setup_required"], method: "GET" });
  if ("error" in r) return r.error;
  const { ctx } = r;
  // 検証待ちの間は、回復コードの残数などの詳細は出さない(本人確認前)
  const v = await getPartialSession();
  const webauthnAvailable = getWebAuthnConfig() !== null;
  // 確認の方法(画面の既定を決めるため): パスキーが登録されていれば、サーバーが使えるときだけパスキーを既定にする
  if (ctx.state === "verify_required") return json({ state: ctx.state, required: true, enabled: true, methods: { passkey: (v?.passkeyCount ?? 0) > 0 && (await hasUsablePasskey(ctx.user)), totp: v?.totpEnabled === true }, webauthnAvailable });
  const status = await getTwoFactorStatus(ctx.user, ctx.requiredByRole);
  // パスキーを登録できるのは店長・給与担当(必須の役割)だけ
  const passkeys = ctx.requiredByRole ? await listPasskeys(ctx.user) : [];
  return json({
    state: ctx.state, ...status, stepUpActive: isStepUpFresh(ctx.session),
    passkeyCapable: ctx.requiredByRole, webauthnAvailable, passkeys, methods: { passkey: passkeys.some((k) => k.usable) && webauthnAvailable, totp: status.enabled },
  });
}
