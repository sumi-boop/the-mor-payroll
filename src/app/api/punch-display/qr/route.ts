import { z } from "zod";
import { prisma } from "@/lib/db";
import { fail, guardPublic, json, limitBy, readJson } from "@/lib/auth/publicApi";
import { issueDeviceQr } from "@/lib/talmo/services/punchDisplay";

export const dynamic = "force-dynamic";

/**
 * 店舗の共用端末が、いま表示するQRを取りに来る(30秒ごと)。Cookie(ログイン)は使わない。
 * 資格は「表示専用のトークン」だけで、QRの発行以外には使えない(個人情報・管理機能には入れない)。
 * トークンは本文(POST)で受け、URL・ログ・DBに残さない。レート制限: IPごと・全体 + 表示セッションごと。
 * 停止・期限切れ・発行者の権限喪失は410(端末はQRを消し、案内を出す)。
 */
export async function POST(request: Request) {
  try {
    guardPublic(request, "punch-display-qr", 30);
    const body = z.object({ token: z.string().max(100) }).safeParse(await readJson(request));
    if (!body.success) return json({ error: "表示の資格が正しくありません" }, 401);
    limitBy(body.data.token, "punch-display-qr-token", 12); // 更新は30秒ごと(毎分2回)。再試行の余裕を含めて上限を決める
    const r = await issueDeviceQr(prisma, body.data.token);
    if (!r.ok) return json({ error: r.message }, r.status);
    return json({ url: r.url, expiresAt: r.expiresAt, refreshSec: r.refreshSec, sessionExpiresAt: r.sessionExpiresAt, storeName: r.storeName });
  } catch (e) {
    return fail(e);
  }
}
