import "server-only";
/**
 * 連絡先・認証用メールの確認ページ用API(/api/auth/recovery-email/*)の共通処理。
 * - 通常のログイン(2FA完了済み)の本人だけ。個人セッション(店長の「従業員としてログイン」)は入口(proxy・dal)で拒否される。
 * - 状態を変えるのは POST の confirm だけ。inspect は読み取りで、何も確定しない。
 * - トークンは本文でだけ受け取る。応答・ログにトークン・アドレスは出さない(状態の種類だけ)。応答は保存させず、Refererを出さない。
 */
import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireApiSession } from "@/lib/auth/apiAuth";
import { fail, guardPublic, json, readJson } from "@/lib/auth/publicApi";
import { loadActor, type Actor } from "@/lib/talmo/authz";

const body = z.strictObject({ token: z.string().max(100) });

export async function openRecoveryEmailRequest(request: Request, name: string, perIp: number): Promise<{ actor: Actor; token: string } | { res: Response }> {
  try {
    guardPublic(request, name, perIp);
    const auth = await requireApiSession();
    if ("error" in auth) return { res: auth.error };
    const parsed = body.safeParse(await readJson(request));
    if (!parsed.success) return { res: json({ status: "invalid" }) };
    const actor = await loadActor(prisma, auth.session.userId, auth.session.sessionVersion);
    return { actor, token: parsed.data.token };
  } catch (e) {
    return { res: fail(e) };
  }
}

export { fail, json };
