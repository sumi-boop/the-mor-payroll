import "server-only";
import { cache } from "react";
import { redirect } from "next/navigation";
import { credentialFingerprint, getSessionFromCookies, type SessionPayload } from "./session";
import { prisma } from "@/lib/db";
import { findTenantUserById } from "@/lib/talmo/authz";

async function getValidatedSession(): Promise<SessionPayload | null> {
  const session = await getSessionFromCookies();
  if (!session) return null;
  // 旧管理者(admin)は legacy schema、TALMOの利用者(employee/manager/payroll)は法人つきのusers。
  // Cookieのroleは引き先の選択にだけ使い、権限はDBの現在値で決める
  const user =
    session.role === "admin"
      ? await prisma.legacyUser.findUnique({
          where: { id: session.userId },
          select: { isActive: true, passwordHash: true, role: true },
        })
      : await findTenantUserById(prisma, session.userId);
  if (!user?.isActive) return null;
  const currentVersion = await credentialFingerprint(user.passwordHash);
  // 役割はCookie内の値ではなくDBの現在値を使う(役割変更・無効化を即時反映)
  return currentVersion === session.credentialVersion ? { ...session, role: user.role } : null;
}

/**
 * セッションを検証する。未ログインの場合は /login へリダイレクトする。
 * React の cache() で1回のレンダリング内でのCookie読み取りを重複させない。
 */
export const verifySession = cache(async (): Promise<SessionPayload> => {
  const session = await getValidatedSession();
  if (!session) {
    redirect("/login");
  }
  return session;
});

/**
 * リダイレクトせずにセッションの有無だけを確認する(APIルート等で利用)
 */
export const getOptionalSession = cache(async (): Promise<SessionPayload | null> => {
  return getValidatedSession();
});
