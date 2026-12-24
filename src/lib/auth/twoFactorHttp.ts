import "server-only";
/** 2FA APIルート共通: 同一オリジン確認 → セッション(2FA未完了も可)→ 本文 → 利用者の特定。パスワード再確認とセッション再発行の部品 */
import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { isSameOriginRequest } from "@/lib/talmo/csrf";
import { findTenantUserById, HttpError } from "@/lib/talmo/authz";
import { checkRateLimit } from "@/lib/talmo/rateLimit";
import { requireApiPartialSession } from "./apiAuth";
import type { AuthState } from "./dal";
import { requiresTwoFactor } from "./twoFactorPolicy";
import { verifyPassword } from "./password";
import { createSession, type SessionPayload } from "./session";
import { verifySecondFactor, type SecondFactorInput, type TfUser, type VerifyResult } from "./twoFactor";
import { BODY_LIMITS, BodyLimitError, readJsonBody } from "@/lib/http/bodyLimit";

export const NO_STORE = { "Cache-Control": "no-store, private", "X-Content-Type-Options": "nosniff" } as const;
export const json = (body: unknown, status = 200, extra: Record<string, string> = {}) => NextResponse.json(body, { status, headers: { ...NO_STORE, ...extra } });

export type TfCtx = { user: TfUser; session: SessionPayload; state: AuthState; requiredByRole: boolean };

export const secondFactorFields = { code: z.string().max(32).optional(), recoveryCode: z.string().max(40).optional() };

/** 認証済み(2FA未完了も可)の利用者だけを通す。旧管理者(legacy)は2FAの対象外 */
export async function openTwoFactorRequest<S extends z.ZodType>(
  request: Request,
  opts: { schema?: S; allowStates: AuthState[]; method?: "GET" | "POST"; bodyLimit?: number }
): Promise<{ ctx: TfCtx; body: S extends z.ZodType ? z.infer<S> : undefined } | { error: NextResponse }> {
  if ((opts.method ?? "POST") === "POST" && !isSameOriginRequest(request.headers)) return { error: json({ error: "この操作を行う権限がありません" }, 403) };
  const auth = await requireApiPartialSession();
  if ("error" in auth) return auth;
  if (!auth.v.companyId || auth.session.role === "admin") return { error: json({ error: "この操作は対象外です" }, 403) };
  if (!opts.allowStates.includes(auth.state)) {
    // 状態が合わないときは、次に進むべき先を示す(2FA完了前は検証/設定のみ。完了後の変更操作は検証済みであること)
    return { error: json({ error: auth.state === "ok" ? "この操作はいまは実行できません" : "先に2段階認証を完了してください", code: "two_factor_required", state: auth.state }, 403) };
  }
  let body: unknown = undefined;
  if (opts.schema) {
    let raw: unknown;
    try {
      raw = await readJsonBody(request, opts.bodyLimit ?? BODY_LIMITS.twoFactor);
    } catch (e) {
      if (e instanceof BodyLimitError) return { error: json({ error: e.message }, 413) };
      raw = undefined; // 不正なJSONは下の入力検証で400
    }
    const parsed = opts.schema.safeParse(raw);
    if (!parsed.success) return { error: json({ error: "入力内容を確認してください" }, 400) };
    body = parsed.data;
  }
  const user: TfUser = { userId: auth.session.userId, companyId: auth.v.companyId, role: auth.session.role };
  return { ctx: { user, session: auth.session, state: auth.state, requiredByRole: requiresTwoFactor(auth.session.role) }, body: body as never };
}

/** パスワードの再確認(2FAの設定・変更の前)。利用者ごとに1分10回まで。失敗の文言は常に同じ */
export async function reconfirmPassword(userId: string, password: string): Promise<NextResponse | null> {
  try {
    checkRateLimit(userId, "two-factor-password", 10);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    throw e;
  }
  const row = await findTenantUserById(prisma, userId);
  if (!row?.isActive || !(await verifyPassword(password, row.passwordHash))) return json({ error: "パスワードが正しくありません" }, 400);
  return null;
}

/** 第二要素の検証の結果をHTTP応答へ(成功時は null)。失敗の理由は区別しない */
export function secondFactorFailure(r: VerifyResult): NextResponse | null {
  if (r.ok) return null;
  if (r.reason === "locked") {
    const min = Math.max(1, Math.ceil((r.retryAfterSec ?? 60) / 60));
    return json({ error: `確認に複数回失敗したため、しばらく待ってからお試しください(約${min}分)`, code: "two_factor_locked" }, 429, { "Retry-After": String(r.retryAfterSec ?? 60) });
  }
  if (r.reason === "not_enabled") return json({ error: "2段階認証が有効になっていません" }, 400);
  return json({ error: "コードが正しくありません。認証アプリの最新のコードか、未使用の回復コードを入力してください(同じコードは続けて使えません。30秒ほど待ってください)" }, 400);
}

export async function checkSecondFactor(ctx: TfCtx, input: SecondFactorInput, purpose: string): Promise<{ result: VerifyResult; error: NextResponse | null }> {
  const result = await verifySecondFactor(ctx.user, input, purpose);
  return { result, error: secondFactorFailure(result) };
}

/** 検証済みの内容でセッションを作り直す(2FA完了・step-up更新・バージョン更新)。同じ端末は引き続きログイン状態 */
export async function reissueSession(ctx: TfCtx, patch: { twoFactorVersion?: number; tf?: boolean; stepUp: boolean }) {
  await createSession({
    ...ctx.session,
    twoFactorVersion: patch.twoFactorVersion ?? ctx.session.twoFactorVersion,
    tf: patch.tf ?? true,
    stepUpAt: patch.stepUp ? Math.floor(Date.now() / 1000) : ctx.session.stepUpAt,
    // 2FA未完了 → 完了へ変わるときだけ、期間の起点を更新する(8時間は第二要素の確認から)。以後の再発行では動かさない
    authAt: ctx.session.tf ? ctx.session.authAt : Math.floor(Date.now() / 1000),
  });
}
