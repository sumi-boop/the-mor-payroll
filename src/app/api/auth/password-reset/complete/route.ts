import { z } from "zod";
import { fail, guardPublic, json, limitBy, readJson } from "@/lib/auth/publicApi";
import { completePasswordReset } from "@/lib/auth/accountFlows";
import { deleteSession } from "@/lib/auth/session";
import { HttpError } from "@/lib/talmo/httpError";
import { kickDispatch } from "@/lib/notify/kick";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    guardPublic(request, "password-reset-complete", 10);
    const parsed = z.object({ token: z.string().max(100), password: z.string().max(200), confirmPassword: z.string().max(200) }).safeParse(await readJson(request));
    if (!parsed.success) throw new HttpError(400, "入力内容を確認してください");
    limitBy(parsed.data.token, "password-reset-complete-token", 10);
    const r = await completePasswordReset(parsed.data);
    await deleteSession(); // この端末のログインも外す。パスワードが変わったので、他の端末のセッションもすべて無効になる
    kickDispatch(); // セキュリティ通知(パスワード変更)メールを早く送る
    return json(r);
  } catch (e) {
    return fail(e);
  }
}
