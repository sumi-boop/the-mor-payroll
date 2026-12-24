/**
 * 契約状態による業務APIの制限(TALMO_ENFORCE_SUBSCRIPTION)。
 * - "false"(明示)のときだけ制限しない。"true"・未設定・異常値は制限する(fail closed)。
 * - 制限するときは、自法人の契約が有効(active/trialing、または支払失敗の猶予内でプラン判明)でなければ 403。
 * - TALMO_COMPLIMENTARY_COMPANY_ID に一致する法人は、契約がなくても制限しない(無償利用。契約の記録は変えない)。
 * - 対象は業務API(/api/talmo/*)。ログイン・規約・プライバシー・料金・Checkout・Portal・Webhook・ヘルスチェックは別ルートで、ここを通らない。
 */
import type { PrismaClient } from "@prisma/client";
import { type Actor, HttpError } from "@/lib/talmo/authz";
import { withTenant } from "@/lib/talmo/tenantContext";
import { enforceMode, isComplimentaryCompany } from "./config";
import { isEntitled } from "./db";

/** 制限の対象外にする業務APIの経路(本人確認の表示用。業務データに触れない) */
// お知らせ(本人の受信箱・既読・通知設定)も対象外: 契約の案内やセキュリティ通知を、契約が止まっていても本人が確認できるようにする
const EXEMPT = new Set(["GET me", "GET notifications", "GET notifications/unread-count", "POST notifications/read", "GET notifications/preferences", "POST notifications/preferences"]);

export const SUBSCRIPTION_REQUIRED_MESSAGE = "契約が有効ではないため、この操作はできません。給与担当の方は料金ページからお手続きください";

export async function enforceSubscription(
  db: PrismaClient,
  actor: Actor,
  routeKey: string,
  env: Readonly<Record<string, string | undefined>> = process.env
): Promise<void> {
  if (enforceMode(env) === "off") return;
  if (EXEMPT.has(routeKey)) return;
  if (isComplimentaryCompany(actor.companyId, env)) return;
  const ok = await withTenant(db, actor, (tx) => isEntitled(tx));
  if (!ok) throw new HttpError(403, SUBSCRIPTION_REQUIRED_MESSAGE);
}
