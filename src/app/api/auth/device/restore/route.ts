import type { NextRequest } from "next/server";
import { z } from "zod";
import { fail, guardPublic, json, limitBy, readJson } from "@/lib/auth/publicApi";
import { prisma } from "@/lib/db";
import { getPartialSession } from "@/lib/auth/dal";
import { createSession, newSessionId } from "@/lib/auth/session";
import { hashIfWellFormed } from "@/lib/auth/secretToken";
import { safeRelativeNext } from "@/lib/auth/safeNext";
import { clearTrustedDeviceCookie, readTrustedDeviceToken, setTrustedDeviceCookie } from "@/lib/auth/trustedDevice";
import { tdAuthenticate } from "@/lib/auth/trustedDeviceDb";

export const dynamic = "force-dynamic";

const Body = z.strictObject({ next: z.string().max(2048).optional() });

/**
 * 端末保持のCookieから業務セッションを作り直す(ログイン画面の自動復旧。失敗しても通常のログインへ進めるだけ)。
 *  - 同一オリジン確認・IPごとの上限・端末ごとの上限。応答は no-store。失敗の理由は区別しない(常に401)。
 *  - すでに有効な業務セッションがあるときは何もしない(8時間のセッションを延長しない)。
 *  - 作るセッションは2FA完了済み(tf=true)・step-up なし。8時間の起点はこの復旧の時刻。
 *  - 役割・在籍・有効状態・パスワード指紋・各バージョンの再検証はDB関数(trusted_device_authenticate)が行う。
 */
export async function POST(request: NextRequest) {
  try {
    return await handle(request);
  } catch (e) {
    return fail(e);
  }
}

async function handle(request: NextRequest) {
  guardPublic(request, "device-restore", 20);
  const parsed = Body.safeParse(await readJson(request));
  if (!parsed.success) return json({ error: "入力内容を確認してください" }, 400);
  const next = safeRelativeNext(parsed.data.next) ?? "/";

  const existing = await getPartialSession();
  if (existing) {
    // 有効な業務セッションがある: 延長も作り直しもしない。2FA未完了なら復旧の対象外(通常の流れで確認する)
    return existing.state === "ok" ? json({ ok: true, next, existing: true }) : json({ error: "ログインが必要です" }, 401);
  }

  const token = await readTrustedDeviceToken();
  const hash = hashIfWellFormed(token);
  if (!token || !hash) return json({ error: "ログインが必要です" }, 401);
  limitBy(hash, "device-restore-token", 10);

  const now = new Date();
  const r = await tdAuthenticate(prisma, hash, now);
  if (r.status !== "ok" || r.role !== "employee") {
    // 失効・期限切れ・状態変更・不明: Cookieを消して通常のログインへ(消すので、ログイン画面で再試行を繰り返さない)
    await clearTrustedDeviceCookie();
    return json({ error: "ログインが必要です" }, 401);
  }

  await createSession({
    userId: r.userId,
    loginId: r.loginId,
    name: r.name,
    role: r.role,
    credentialVersion: r.credentialVersion,
    sessionVersion: r.sessionVersion,
    twoFactorVersion: r.twoFactorVersion,
    tf: true,
    stepUpAt: null,
    authAt: Math.floor(now.getTime() / 1000),
    // この端末に結び付ける。以後は毎リクエスト端末の有効性をDBで確認し(ログアウトで即失効)、本人情報・口座・給与明細はstep-upが必須になる
    trustedDeviceId: r.deviceId,
    sid: newSessionId(),
  });
  // 端末保持のCookieの期限は、DBが返した規則どおり(最後の使用から30日・初回から90日の早い方)に揃える。トークンは変えない
  await setTrustedDeviceCookie(token, new Date(r.expiresAtMs));
  return json({ ok: true, next });
}
