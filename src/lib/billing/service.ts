/**
 * Checkout Session / Customer Portal の作成と契約状態の参照。
 * - 呼べるのはログイン済みの給与担当だけ。法人は Actor(DBから引いた本人の範囲)で決まり、body/query の法人IDは読まない。
 * - Stripe への通信はDBトランザクションの外で行う(接続を長く握らない)。DBの記録(Session IDと法人の対応)が先、Stripeが後。
 * - 秘密値・Stripeの応答本文・個人情報はログにもエラーにも出さない。
 */
import { randomInt } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { type Actor, HttpError, requireRole } from "@/lib/talmo/authz";
import { withTenant } from "@/lib/talmo/tenantContext";
import { isComplimentaryCompany, loadBillingConfig, loadPortalConfig } from "./config";
import { attachCheckout, beginCheckout, failCheckout } from "./db";
import { type Plan, PLANS } from "./plans";
import type { StripeLike } from "./types";

export type BillingDeps = { stripe: (apiKey: string) => StripeLike; env?: Readonly<Record<string, string | undefined>> };

const UNAVAILABLE = "現在、お申込みを受け付けていません。時間をおいて再度お試しください";

/** `talmo_web_` + ランダム英小文字8字 */
export function newIntegrationIdentifier(): string {
  let s = "";
  for (let i = 0; i < 8; i++) s += String.fromCharCode(97 + randomInt(26));
  return `talmo_web_${s}`;
}

/** DB関数の拒否を、利用者に返す固定の文言へ(SQLの文面・内部情報は返さない) */
function mapDbError(e: unknown): HttpError {
  if (e instanceof HttpError) return e;
  const msg = e instanceof Error ? e.message : "";
  if (/subscription already exists/.test(msg)) return new HttpError(409, "すでに契約があります。変更・解約は「契約の管理」から行ってください");
  if (/payroll role is required|tenant context/.test(msg)) return new HttpError(403, "この操作を行う権限がありません");
  return new HttpError(500, "処理に失敗しました。時間をおいて再度お試しください");
}

export async function createCheckout(db: PrismaClient, actor: Actor, rawPlan: unknown, deps: BillingDeps): Promise<{ url: string }> {
  requireRole(actor, "payroll");
  if (typeof rawPlan !== "string" || !(PLANS as readonly string[]).includes(rawPlan)) throw new HttpError(400, "プランの指定が正しくありません");
  const plan = rawPlan as Plan;
  // 無償利用の法人には、受付中でも有料契約を作らせない(DB・Stripeに触れる前に停止)。Portal(既存契約の解約)は止めない
  if (isComplimentaryCompany(actor.companyId, deps.env ?? process.env)) throw new HttpError(409, "無償利用のため、お申込みは不要です");

  // 法務未承認・公開URL未設定・キーやPrice IDの不備は、Stripeにもテーブルにも触れる前に停止する(誤契約の防止)
  const cfg = loadBillingConfig(deps.env ?? process.env);
  if (!cfg.ok) throw new HttpError(503, UNAVAILABLE);
  const { config } = cfg;

  let recordId: string;
  let customerId: string | null;
  try {
    ({ recordId, customerId } = await withTenant(db, actor, async (tx) => {
      const recordId = await beginCheckout(tx, plan);
      const acct = await tx.billingAccount.findFirst({ where: { companyId: actor.companyId }, select: { stripeCustomerId: true } });
      return { recordId, customerId: acct?.stripeCustomerId ?? null };
    }));
  } catch (e) {
    throw mapDbError(e);
  }

  const stripe = deps.stripe(config.apiKey);
  let session: { id: string; url: string | null };
  try {
    const terms = `${config.baseUrl}/legal/terms`;
    const privacy = `${config.baseUrl}/legal/privacy`;
    const commercial = `${config.baseUrl}/legal/commercial-transactions`;
    session = await stripe.checkout.sessions.create(
      {
        mode: "subscription",
        line_items: [{ price: config.prices[plan], quantity: 1 }],
        client_reference_id: recordId,
        success_url: `${config.baseUrl}/billing/success`,
        cancel_url: `${config.baseUrl}/billing/cancel`,
        integration_identifier: newIntegrationIdentifier(),
        locale: "ja",
        ...(customerId ? { customer: customerId } : {}),
        // 法務承認・公開URLが揃った場合だけここへ来る(loadBillingConfig)。同意を必須にする
        ...(config.collectConsent
          ? {
              consent_collection: { terms_of_service: "required" },
              custom_text: { terms_of_service_acceptance: { message: `[利用規約](${terms})、[プライバシーポリシー](${privacy})、[特定商取引法に基づく表示](${commercial})を確認し、自動更新・解約・返金の条件に同意します。` } },
            }
          : {}),
        // payment_method_types は渡さない(動的な支払方法)。無料トライアル・自動税計算(Stripe Tax)・数量変更は使わない
      },
      { idempotencyKey: recordId }
    );
  } catch {
    await withTenant(db, actor, (tx) => failCheckout(tx, recordId)).catch(() => undefined);
    throw new HttpError(502, UNAVAILABLE);
  }
  if (!session.url) {
    await withTenant(db, actor, (tx) => failCheckout(tx, recordId)).catch(() => undefined);
    throw new HttpError(502, UNAVAILABLE);
  }

  try {
    await withTenant(db, actor, (tx) => attachCheckout(tx, recordId, session.id));
  } catch {
    // 記録できなかったSessionは使わせない(Webhookで結び付かないまま課金されるのを防ぐ)
    await stripe.checkout.sessions.expire(session.id).catch(() => undefined);
    await withTenant(db, actor, (tx) => failCheckout(tx, recordId)).catch(() => undefined);
    throw new HttpError(500, "処理に失敗しました。時間をおいて再度お試しください");
  }
  return { url: session.url };
}

export async function createPortal(db: PrismaClient, actor: Actor, deps: BillingDeps): Promise<{ url: string }> {
  requireRole(actor, "payroll");
  const cfg = loadPortalConfig(deps.env ?? process.env);
  if (!cfg.ok) throw new HttpError(503, "現在、契約の管理画面を開けません。時間をおいて再度お試しください");

  const customerId = await withTenant(db, actor, async (tx) => {
    const a = await tx.billingAccount.findFirst({ where: { companyId: actor.companyId }, select: { stripeCustomerId: true } });
    return a?.stripeCustomerId ?? null;
  });
  if (!customerId) throw new HttpError(409, "契約情報がありません。先にお申込みください");

  try {
    const s = await deps.stripe(cfg.apiKey).billingPortal.sessions.create({ customer: customerId, return_url: `${cfg.baseUrl}/pricing` });
    return { url: s.url };
  } catch {
    throw new HttpError(502, "現在、契約の管理画面を開けません。時間をおいて再度お試しください");
  }
}

export type BillingStatus = {
  plan: Plan | null;
  status: string;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  inGrace: boolean;
  hasCustomer: boolean;
  /** 無償利用の法人。ほかの項目はStripeの契約の記録そのまま(無償利用でも書き換えない) */
  complimentary: boolean;
};

/** 自法人の契約状態(Stripe ID・Price ID・内部の分類は返さない) */
export async function getBillingStatus(db: PrismaClient, actor: Actor, env: Readonly<Record<string, string | undefined>> = process.env): Promise<BillingStatus> {
  requireRole(actor, "payroll");
  const complimentary = isComplimentaryCompany(actor.companyId, env);
  const a = await withTenant(db, actor, (tx) =>
    tx.billingAccount.findFirst({
      where: { companyId: actor.companyId },
      select: { plan: true, status: true, currentPeriodEnd: true, cancelAtPeriodEnd: true, graceUntil: true, stripeCustomerId: true },
    })
  );
  if (!a) return { plan: null, status: "none", currentPeriodEnd: null, cancelAtPeriodEnd: false, inGrace: false, hasCustomer: false, complimentary };
  return {
    plan: a.plan === "STANDARD" || a.plan === "PRO" ? a.plan : null,
    status: a.status,
    currentPeriodEnd: a.currentPeriodEnd?.toISOString() ?? null,
    cancelAtPeriodEnd: a.cancelAtPeriodEnd,
    inGrace: a.status === "past_due" && !!a.graceUntil && a.graceUntil.getTime() > Date.now(),
    hasCustomer: !!a.stripeCustomerId,
    complimentary,
  };
}
