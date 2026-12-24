import "server-only";
/** パスキーAPIルート共通: セッションの結び付き・失敗応答・レート制限・登録前の条件(新規は直近のパスワード認証、追加は直近のstep-up)の判定 */
import { NextResponse } from "next/server";
import { isStepUpFresh, type SessionPayload } from "./session";
import { checkRateLimit } from "@/lib/talmo/rateLimit";
import { HttpError } from "@/lib/talmo/authz";
import { json, type TfCtx } from "./twoFactorHttp";
import { STEP_UP_REQUIRED_BODY } from "./apiAuth";
import type { PasskeyFailure } from "./passkey";
import type { RegisterMode, SessionBinding } from "./passkeyDb";
import { requiresTwoFactor } from "./twoFactorPolicy";

/** パスワードだけで第一のパスキーを登録できる期間(パスワード認証からの経過秒)。ログイン直後の設定画面でだけ使う */
export const BOOTSTRAP_WINDOW_SEC = 15 * 60;

export const bindingOf = (s: SessionPayload): SessionBinding => ({ sid: s.sid, authAt: s.authAt, sessionVersion: s.sessionVersion, twoFactorVersion: s.twoFactorVersion });

export function passkeyFailure(f: PasskeyFailure | { ok: false; reason: string }): NextResponse {
  switch (f.reason) {
    case "unavailable": return json({ error: "パスキーは現在利用できません。管理者に連絡してください", code: "passkey_unavailable" }, 503);
    case "stale": return json({ error: "ログインの状態が更新されました。もう一度お試しください", code: "passkey_stale" }, 409);
    case "not_allowed": return json({ error: "この操作はいまは実行できません" }, 403);
    case "limit": return json({ error: "登録できるパスキーは10個までです。使わないものを削除してください" }, 400);
    case "no_passkey": return json({ error: "登録されたパスキーがありません" }, 400);
    case "duplicate": return json({ error: "このパスキーはすでに登録されています" }, 400);
    default: return json({ error: "パスキーを確認できませんでした。もう一度お試しください", code: "passkey_invalid" }, 400);
  }
}

export function rateLimited(userId: string, name: string, max: number): NextResponse | null {
  try {
    checkRateLimit(userId, name, max);
    return null;
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    throw e;
  }
}

/**
 * 登録の前提を判定してモードを返す(特権ロールだけ)。
 *  - 第二要素がまだ無い(setup_required): bootstrap。パスワードの再確認は呼び出し側。ここではパスワード認証が直近(15分)であること
 *  - すでにある(ok): add。直近(10分)のstep-up(パスキーまたはTOTP)が済んだ2FA完了済みセッションだけ
 */
export function registrationMode(ctx: TfCtx, nowMs = Date.now()): { ok: true; mode: RegisterMode } | { ok: false; res: NextResponse } {
  if (!requiresTwoFactor(ctx.user.role)) return { ok: false, res: json({ error: "この操作は対象外です" }, 403) };
  if (ctx.state === "setup_required") {
    if (nowMs / 1000 - ctx.session.authAt > BOOTSTRAP_WINDOW_SEC) return { ok: false, res: json({ error: "ログインからしばらく経ちました。いったんログアウトして、もう一度ログインしてください", code: "reauth_required" }, 403) };
    return { ok: true, mode: "bootstrap" };
  }
  if (ctx.state !== "ok" || !ctx.session.tf) return { ok: false, res: json({ error: "先に2段階認証を完了してください", code: "two_factor_required" }, 403) };
  if (!isStepUpFresh(ctx.session, nowMs)) return { ok: false, res: json(STEP_UP_REQUIRED_BODY, 403) };
  return { ok: true, mode: "add" };
}
