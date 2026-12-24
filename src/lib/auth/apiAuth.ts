import "server-only";
import { NextResponse } from "next/server";
import { isStepUpFresh, type SessionPayload } from "./session";
import { getPartialSession, type AuthState, type ValidatedSession } from "./dal";

const NO_STORE = { "Cache-Control": "no-store, private" } as const;

export const TWO_FACTOR_REQUIRED_BODY = { error: "2段階認証が必要です。パスキーまたは認証アプリのコードで確認してください", code: "two_factor_required" } as const;
export const STEP_UP_REQUIRED_BODY = { error: "この操作には追加の本人確認が必要です。パスキーまたは認証アプリのコードで確認してください", code: "step_up_required" } as const;

/** 2FA完了済みのセッションだけ通す(既定)。2FA未完了は403(code: two_factor_required) */
export async function requireApiSession(): Promise<{ session: SessionPayload } | { error: NextResponse }> {
  const v = await getPartialSession();
  if (!v) return { error: NextResponse.json({ error: "認証が必要です" }, { status: 401, headers: NO_STORE }) };
  if (v.state !== "ok") return { error: NextResponse.json(TWO_FACTOR_REQUIRED_BODY, { status: 403, headers: NO_STORE }) };
  return { session: v.session };
}

/**
 * 2FAの検証・設定のAPI用。2FA未完了のセッションも通す(state を返す)。未ログイン・失効は401。
 */
export async function requireApiPartialSession(): Promise<{ v: ValidatedSession; session: SessionPayload; state: AuthState } | { error: NextResponse }> {
  const v = await getPartialSession();
  if (!v) return { error: NextResponse.json({ error: "認証が必要です" }, { status: 401, headers: NO_STORE }) };
  return { v, session: v.session, state: v.state };
}

/** step-up(直近の第二要素の確認)が有効時間内の2FA完了セッションだけ通す。高感度操作用 */
export async function requireApiStepUp(): Promise<{ session: SessionPayload } | { error: NextResponse }> {
  const auth = await requireApiSession();
  if ("error" in auth) return auth;
  if (!isStepUpFresh(auth.session)) return { error: NextResponse.json(STEP_UP_REQUIRED_BODY, { status: 403, headers: NO_STORE }) };
  return auth;
}

/**
 * 旧給与アプリ(法人・店舗を区別しない単一テナントの管理機能)のAPI用。
 * TALMOの役割(従業員・店長・給与担当)は法人の範囲を超えうるため、旧管理者(admin)だけに限定する。
 */
export async function requireApiAdmin(): Promise<{ session: SessionPayload } | { error: NextResponse }> {
  const auth = await requireApiSession();
  if ("error" in auth) return auth;
  if (auth.session.role !== "admin") {
    return { error: NextResponse.json({ error: "この操作を行う権限がありません" }, { status: 403 }) };
  }
  return auth;
}
