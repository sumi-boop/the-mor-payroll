import type { Metadata } from "next";
import { CONTACT_PHONE } from "@/lib/contact";
import { BILLING_TERMS, LEGAL_UPDATED_AT, OPERATOR_NAME, PLAN_TERMS, SERVICE_NAME } from "@/lib/legal/conditions";

export const metadata: Metadata = { title: "特定商取引法に基づく表示 | TALMO" };

const DISCLOSE = `ご希望の方は電話(${CONTACT_PHONE})へご連絡ください。お申込みの判断に間に合うよう、これを記載した書面または電子メールを遅滞なく送付します。`;

const ROWS: { label: string; value: string[] }[] = [
  { label: "サービス名", value: [SERVICE_NAME] },
  { label: "運営", value: [OPERATOR_NAME] },
  { label: "販売事業者", value: [DISCLOSE] },
  { label: "運営責任者(代表者)", value: [DISCLOSE] },
  { label: "所在地", value: [DISCLOSE] },
  { label: "電話番号", value: [CONTACT_PHONE, "お問い合わせは電話で受け付けます。"] },
  { label: "販売価格", value: Object.entries(PLAN_TERMS).map(([plan, t]) => `${plan}: 月額${t.price}(税込)・${t.people}人・${t.stores}店舗まで`) },
  { label: "料金以外に必要な費用", value: [BILLING_TERMS[5], "インターネット接続の通信費はお客様の負担です。"] },
  { label: "お支払い方法・時期", value: ["Stripeを通じたクレジットカード等の決済です。", BILLING_TERMS[1], BILLING_TERMS[6]] },
  { label: "サービスの提供時期", value: [BILLING_TERMS[4]] },
  { label: "解約・返金", value: [BILLING_TERMS[2], BILLING_TERMS[3]] },
  { label: "動作環境", value: ["インターネットに接続できる環境と、最新版の主要なウェブブラウザ(Chrome・Safari・Edge・Firefox)が必要です。"] },
  { label: "事業者向けサービス", value: ["本サービスは、事業を営む法人・個人事業主を対象とします。"] },
];

export default function CommercialTransactionsPage() {
  return (
    <article>
      <h1 className="text-2xl font-bold text-primary">特定商取引法に基づく表示</h1>
      <p className="mt-1 text-sm text-muted-foreground">最終更新: {LEGAL_UPDATED_AT}</p>
      <dl className="mt-6 divide-y divide-border border-y border-border">
        {ROWS.map((r) => (
          <div key={r.label} className="grid gap-1 py-3 sm:grid-cols-[12rem_1fr]">
            <dt className="font-bold">{r.label}</dt>
            <dd className="space-y-1 leading-relaxed">
              {r.value.map((v) => (
                <p key={v}>{v}</p>
              ))}
            </dd>
          </div>
        ))}
      </dl>
    </article>
  );
}
