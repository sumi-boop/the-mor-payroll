"use client";
/**
 * ブラウザ側のパスキー操作(@simplewebauthn/browser)。サーバーが出した options をそのままブラウザへ渡し、結果をサーバーへ返すだけ。
 * 署名・鍵・チャレンジの扱いは自前で行わない。
 */
import { browserSupportsWebAuthn, startAuthentication, startRegistration } from "@simplewebauthn/browser";

const BASE = "/api/auth/two-factor/passkey";

export type PasskeyResult<T = Record<string, unknown>> = { ok: true; data: T } | { ok: false; error: string; status: number; code?: string; cancelled?: boolean };

async function post<T>(path: string, body: unknown): Promise<PasskeyResult<T>> {
  try {
    const res = await fetch(`${BASE}/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string; code?: string };
    if (!res.ok) return { ok: false, error: data.error ?? "処理に失敗しました", status: res.status, code: data.code };
    return { ok: true, data };
  } catch {
    return { ok: false, error: "通信に失敗しました。もう一度お試しください", status: 0 };
  }
}

export const passkeySupported = () => typeof window !== "undefined" && browserSupportsWebAuthn();

function ceremonyError(e: unknown): PasskeyResult<never> {
  const name = (e as { name?: string })?.name;
  if (name === "NotAllowedError" || name === "AbortError") return { ok: false, status: 0, cancelled: true, error: "パスキーの確認がキャンセルされたか、時間切れになりました。もう一度お試しください" };
  if (name === "InvalidStateError") return { ok: false, status: 0, error: "このパスキーはすでに登録されています" };
  return { ok: false, status: 0, error: "この端末・ブラウザではパスキーを使えませんでした。別の方法で確認してください" };
}

/** パスキーで確認する(purpose=login: パスワード後のログイン / step_up: 高感度操作の前) */
export async function authenticateWithPasskey(purpose: "login" | "step_up"): Promise<PasskeyResult<{ method: string }>> {
  if (!passkeySupported()) return { ok: false, status: 0, error: "このブラウザはパスキーに対応していません。別の方法で確認してください" };
  const opts = await post<{ options: Parameters<typeof startAuthentication>[0]["optionsJSON"] }>("authenticate/options", { purpose });
  if (!opts.ok) return opts;
  let response;
  try {
    response = await startAuthentication({ optionsJSON: opts.data.options });
  } catch (e) {
    return ceremonyError(e);
  }
  return post<{ method: string }>("authenticate/verify", { purpose, response });
}

/** パスキーを登録する(パスワードの再確認つき) */
export async function registerPasskey(password: string, label: string): Promise<PasskeyResult<{ mode: string }>> {
  if (!passkeySupported()) return { ok: false, status: 0, error: "このブラウザはパスキーに対応していません" };
  const opts = await post<{ options: Parameters<typeof startRegistration>[0]["optionsJSON"] }>("register/options", { password });
  if (!opts.ok) return opts;
  let response;
  try {
    response = await startRegistration({ optionsJSON: opts.data.options });
  } catch (e) {
    return ceremonyError(e);
  }
  return post<{ mode: string }>("register/verify", { response, label });
}

export function revokePasskey(passkeyId: string, password: string) {
  return post<{ ok: true }>("revoke", { passkeyId, password });
}
