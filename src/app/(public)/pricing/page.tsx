import type { Metadata } from "next";
import { loadBillingConfig } from "@/lib/billing/config";
import { PLAN_LABEL, PLANS, type Plan } from "@/lib/billing/plans";
import { PLAN_TERMS } from "@/lib/legal/conditions";
import { PlanActions } from "./plan-actions";
import { BillingTerms } from "../legal/billing-terms";

export const metadata: Metadata = { title: "料金 | TALMO" };
// 環境変数(受付可否)をリクエスト時に読む。ビルド時に固定しない
export const dynamic = "force-dynamic";

// 税込月額と上限は法務条件(src/lib/legal/conditions.ts)と同一の定数から表示する。Price ID等のStripe設定値はここに置かない
const PLAN_DETAIL: Record<Plan, { price: string; limit: string }> = {
  STANDARD: { price: PLAN_TERMS.STANDARD.price, limit: `${PLAN_TERMS.STANDARD.people}人・${PLAN_TERMS.STANDARD.stores}店舗まで` },
  PRO: { price: PLAN_TERMS.PRO.price, limit: `${PLAN_TERMS.PRO.people}人・${PLAN_TERMS.PRO.stores}店舗まで` },
};

export default function PricingPage() {
  // 法務承認・公開URL・Stripe設定が揃っていないときは、お申込みを受け付けない(誤契約の防止)
  const accepting = loadBillingConfig().ok;
  return (
    <div>
      <h1 className="text-2xl font-bold text-primary">料金</h1>
      <p className="mt-2 leading-relaxed">月額のご契約です。表示は税込の金額です。無料期間はありません。</p>
      {!accepting && (
        <div role="status" className="mt-4 border-2 border-accent p-3 text-sm">
          <span className="font-bold text-warn-text">現在、お申込みの受付を準備中です。</span>
          受付開始までお待ちください。
        </div>
      )}
      <ul className="mt-6 grid gap-4 sm:grid-cols-2">
        {PLANS.map((p) => (
          <li key={p} className="border border-border p-4">
            <h2 className="text-lg font-bold">{PLAN_LABEL[p]}</h2>
            <p className="mt-2">
              <span className="text-sm">月額</span>{" "}
              <span className="text-2xl font-bold">{PLAN_DETAIL[p].price}</span>{" "}
              <span className="text-sm">(税込)</span>
            </p>
            <p className="mt-1 text-sm leading-relaxed">{PLAN_DETAIL[p].limit}</p>
          </li>
        ))}
      </ul>
      <BillingTerms />
      <PlanActions accepting={accepting} />
    </div>
  );
}
