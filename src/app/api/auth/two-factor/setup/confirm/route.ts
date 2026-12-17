import { z } from "zod";
import { openTwoFactorRequest, json, reissueSession } from "@/lib/auth/twoFactorHttp";
import { confirmSetup } from "@/lib/auth/twoFactor";

export const dynamic = "force-dynamic";

/** 設定の確認。正しいTOTPが入力されて初めて有効化される。回復コードをここで一度だけ返す(以後は表示できない) */
export async function POST(request: Request) {
  const r = await openTwoFactorRequest(request, { schema: z.strictObject({ code: z.string().max(32) }), allowStates: ["ok", "setup_required"] });
  if ("error" in r) return r.error;
  const { ctx, body } = r;
  const res = await confirmSetup(ctx.user, body.code);
  if (!res.ok) {
    if (res.reason === "locked") {
      const min = Math.max(1, Math.ceil((res.retryAfterSec ?? 60) / 60));
      return json({ error: `確認に複数回失敗したため、しばらく待ってからお試しください(約${min}分)`, code: "two_factor_locked" }, 429, { "Retry-After": String(res.retryAfterSec ?? 60) });
    }
    if (res.reason === "no_pending" || res.reason === "expired") return json({ error: "設定の有効時間が過ぎました。最初からやり直してください", code: "setup_expired" }, 400);
    return json({ error: "コードが正しくありません。認証アプリに表示されている6桁の最新のコードを入力してください" }, 400);
  }
  // 他の端末のセッションはバージョン更新で失効する。この端末は2FA完了・step-up済みで引き続き使える
  await reissueSession(ctx, { twoFactorVersion: res.twoFactorVersion, tf: true, stepUp: true });
  return json({ ok: true, recoveryCodes: res.recoveryCodes });
}
