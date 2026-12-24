import "server-only";
import { cache } from "react";
import { redirect } from "next/navigation";
import { credentialFingerprint, getSessionFromCookies, type SessionPayload } from "./session";
import { prisma } from "@/lib/db";
import { findPayrollAccess, findTenantUserById } from "@/lib/talmo/authz";
import { requiresTwoFactor } from "./twoFactorPolicy";
import { tdSessionValid } from "./trustedDeviceDb";

/**
 * セッションの2FA状態(DBの現在値で決める。Cookieの値は「この版の2FAを完了したか」の申告にだけ使う)
 *  - ok              : 業務へ進める(2FA不要、または完了済み)
 *  - verify_required : 2FAが有効だが、このセッションでは未確認 → /login/two-factor
 *  - setup_required  : 店長・給与担当で2FA未設定 → /account/two-factor(設定するまで業務へ進めない)
 */
export type AuthState = "ok" | "verify_required" | "setup_required";

export { requiresTwoFactor };

/** payrollAccess: 店長への給与管理の明示付与(毎リクエストDBの現在値。Cookieには入れない。付与・取消は sessionVersion も増やす) */
export type ValidatedSession = { session: SessionPayload; state: AuthState; twoFactorEnabled: boolean; companyId: string | null; payrollAccess: boolean };

async function loadValidatedSession(): Promise<ValidatedSession | null> {
  const session = await getSessionFromCookies();
  if (!session) return null;
  // 旧管理者(admin)は legacy schema、TALMOの利用者(employee/manager/payroll)は法人つきのusers。
  // Cookieのroleは引き先の選択にだけ使い、権限はDBの現在値で決める
  if (session.role === "admin") {
    const legacy = await prisma.legacyUser.findUnique({
      where: { id: session.userId },
      select: { isActive: true, passwordHash: true, role: true },
    });
    if (!legacy?.isActive) return null;
    if ((await credentialFingerprint(legacy.passwordHash)) !== session.credentialVersion) return null;
    return { session: { ...session, role: legacy.role }, state: "ok", twoFactorEnabled: false, companyId: null, payrollAccess: false };
  }
  const user = await findTenantUserById(prisma, session.userId);
  if (!user?.isActive) return null;
  if ((await credentialFingerprint(user.passwordHash)) !== session.credentialVersion) return null;
  // DBのバージョンと違えば失効(パスワード変更・無効化・役割変更・2FAの変更・break-glass)
  if (user.sessionVersion !== session.sessionVersion || user.twoFactorVersion !== session.twoFactorVersion) return null;
  // 端末保持から復旧したセッションは、その端末がいまも有効(未失効・期限内・本人と法人が一致)であることを毎回DBで確認する。
  // ログアウトで失効すれば、同時の復旧で発行された業務Cookieも使えない。端末を持たない従来のセッションは対象外(従来どおり)
  if (session.trustedDeviceId !== undefined && !(await tdSessionValid(prisma, session.trustedDeviceId, user.id, user.companyId ?? "", new Date()))) return null;
  // 役割はCookie内の値ではなくDBの現在値を使う(役割変更・無効化を即時反映)
  let state: AuthState = "ok";
  if (user.twoFactorEnabled) state = session.tf ? "ok" : "verify_required";
  else if (requiresTwoFactor(user.role)) state = "setup_required"; // 2FA未設定の特権ロールは、tf の値にかかわらず業務へ進めない
  const payrollAccess = user.role === "manager" && (await findPayrollAccess(prisma, user.id, session.sessionVersion));
  return { session: { ...session, role: user.role }, state, twoFactorEnabled: user.twoFactorEnabled, companyId: user.companyId, payrollAccess };
}

/** 1リクエスト内で1回だけDBを引く */
export const getPartialSession = cache(loadValidatedSession);

/**
 * 2FAまで完了したセッションだけを返す。未ログイン・失効・2FA未完了は null(業務のAPI・ページはこれを使う。既定で fail closed)。
 */
export const getOptionalSession = cache(async (): Promise<SessionPayload | null> => {
  const v = await getPartialSession();
  return v && v.state === "ok" ? v.session : null;
});

/**
 * 業務のページ用。未ログインは /login、2FA未完了は検証/設定のページへリダイレクトする。
 */
export const verifySessionAccess = cache(async (): Promise<{ session: SessionPayload; payrollAccess: boolean }> => {
  const v = await getPartialSession();
  if (!v) redirect("/login");
  if (v.state === "verify_required") redirect("/login/two-factor");
  if (v.state === "setup_required") redirect("/account/two-factor");
  return { session: v.session, payrollAccess: v.payrollAccess };
});

export const verifySession = cache(async (): Promise<SessionPayload> => (await verifySessionAccess()).session);

/**
 * 2FAの検証・設定ページ用(2FA未完了でも見られる)。未ログイン・失効は /login へ。
 */
export const verifyPartialSession = cache(async (): Promise<ValidatedSession> => {
  const v = await getPartialSession();
  if (!v) redirect("/login");
  return v;
});
