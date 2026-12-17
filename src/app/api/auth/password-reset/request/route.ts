import { z } from "zod";
import { fail, guardPublic, json, limitBy, readJson, sleep } from "@/lib/auth/publicApi";
import { requestPasswordReset } from "@/lib/auth/accountFlows";
import { kickDispatch } from "@/lib/notify/kick";

export const dynamic = "force-dynamic";

const SAME_RESPONSE = {
  ok: true,
  message: "入力されたログインIDで再設定できる場合は、登録済みのメールアドレスへ案内を送りました。届かない場合は、管理者に再設定リンクの発行を依頼してください。",
};

/**
 * パスワード再設定の本人申請。アカウントの有無・メール登録の有無・送信の可否にかかわらず、同じ応答・同じ程度の処理時間を返す(列挙対策)。
 * 申請は1人あたり1時間に3回まで(DB側でも制限。超えても同じ応答)。
 */
export async function POST(request: Request) {
  const started = Date.now();
  try {
    guardPublic(request, "password-reset-request", 5);
    const parsed = z.object({ loginId: z.string().max(200) }).safeParse(await readJson(request));
    if (parsed.success) {
      try {
        limitBy(parsed.data.loginId.trim().toLowerCase(), "password-reset-request-login", 3, 10 * 60_000); // 超過しても同じ応答(何もしない)
        await requestPasswordReset(parsed.data.loginId);
        kickDispatch();
      } catch (e) {
        console.error("password reset request error:", e instanceof Error ? e.name : "unknown"); // 応答には出さない
      }
    }
    await sleep(Math.max(0, 400 - (Date.now() - started)));
    return json(SAME_RESPONSE);
  } catch (e) {
    return fail(e);
  }
}
