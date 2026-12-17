import { z } from "zod";
import { fail, guardPublic, json, limitBy, readJson } from "@/lib/auth/publicApi";
import { acceptInvitation } from "@/lib/auth/accountFlows";
import { deleteSession } from "@/lib/auth/session";
import { HttpError } from "@/lib/talmo/httpError";

export const dynamic = "force-dynamic";

const Body = z.object({
  token: z.string().max(100),
  verifier: z.string().max(40),
  loginId: z.string().max(100),
  password: z.string().max(200),
  confirmPassword: z.string().max(200),
  emailNotify: z.boolean().optional(),
});

export async function POST(request: Request) {
  try {
    guardPublic(request, "invitation-accept", 10);
    const parsed = Body.safeParse(await readJson(request));
    if (!parsed.success) throw new HttpError(400, "入力内容を確認してください");
    limitBy(parsed.data.token, "invitation-accept-token", 10);
    const r = await acceptInvitation({ ...parsed.data, emailNotify: parsed.data.emailNotify === true });
    await deleteSession(); // この端末に別の利用者のログインが残っていても外す(登録後は新しいパスワードでログインし直す)
    return json(r);
  } catch (e) {
    return fail(e);
  }
}
