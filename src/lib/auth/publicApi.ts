import "server-only";
import { NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { HttpError } from "@/lib/talmo/httpError";
import { isSameOriginRequest } from "@/lib/talmo/csrf";
import { checkRateLimit } from "@/lib/talmo/rateLimit";

/** 未ログインの公開APIの応答ヘッダー: 保存させない・検索に載せない・Refererを出さない */
export const PUBLIC_HEADERS = {
  "Cache-Control": "no-store, private",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
} as const;

export function clientIp(headers: { get(n: string): string | null }): string {
  const xff = headers.get("x-forwarded-for");
  const first = xff?.split(",")[0]?.trim();
  return first && first.length <= 64 ? first : headers.get("x-real-ip")?.slice(0, 64) ?? "unknown";
}

/** 同一オリジン確認 + IPごと・全体の簡易レート制限(メモリ内。複数インスタンスでは各インスタンスごと。DB側にも制限あり) */
export function guardPublic(request: Request, name: string, perIp: number): void {
  if (!isSameOriginRequest(request.headers)) throw new HttpError(403, "この操作を行う権限がありません");
  checkRateLimit(`ip:${clientIp(request.headers)}`, name, perIp);
  checkRateLimit("all", name, perIp * 40); // IPを偽装した分散アクセスへの全体の上限
}

/** 任意の値(トークンのhash・ログインID)をキーにする制限。値そのものをキーに残さない */
export function limitBy(value: string, name: string, max: number, windowMs = 60_000): void {
  checkRateLimit(createHash("sha256").update(value).digest("hex").slice(0, 24), name, max, windowMs);
}

export async function readJson(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > 4096) throw new HttpError(413, "リクエストが大きすぎます");
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "リクエストの形式が不正です");
  }
}

export function json(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: PUBLIC_HEADERS });
}

export function fail(e: unknown) {
  if (e instanceof HttpError) return json({ error: e.message }, e.status);
  // 例外の中身(トークン・入力値を含みうる)はログに出さず、種別だけ残す
  console.error("public auth api error:", e instanceof Error ? e.name : "unknown");
  return json({ error: "処理に失敗しました。時間をおいて再度お試しください" }, 500);
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
