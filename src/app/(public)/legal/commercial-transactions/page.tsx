import type { Metadata } from "next";
import { CONTACT_PHONE } from "@/lib/contact";
import { BILLING_TERMS, LEGAL_UPDATED_AT, OPERATOR_NAME, SERVICE_NAME } from "@/lib/legal/conditions";

export const metadata: Metadata = { title: "特定商取引法に基づく表示 | TALMO" };

const DISCLOSE = "請求があった場合に、遅滞なく開示します。";

const ROWS: { label: string; value: string[] }[] = [
  { label: "サービス名", value: [SERVICE_NAME] },
  { label: "運営", value: [OPERATOR_NAME] },
  { label: "販売事業者", value: [DISCLOSE] },
  { label: "運営責任者(代表者)", value: [DISCLOSE] },
  { label: "所在地", value: [DISCLOSE] },
  { label: "電話番号", value: [CONTACT_PHONE, "お問い合わせは電話で受け付けます。"] },
  { label: "販売価格", value: ["STANDARD: 月額7,700円(税込)・25人・3店舗まで", "PRO: 月額16,500円(税込)・60人・10店舗まで"] },
  { label: "料金以外に必要な費用", value: ["上限内での従量課金はありません。上限を超える場合は自動では課金せず、プランの変更または個別にご案内します。インターネット接続の通信費はお客様の負担です。"] },
  { label: "お支払い方法・時期", value: ["Stripeを通じたクレジットカード等の決済です。お申込み日に初回の決済を行い、以後、毎月同じ日に自動で更新・決済されます。", "お支払いに失敗した場合も、データを直ちに削除することはありません。7日間の猶予期間のあと、ご利用を制限することがあります。"] },
  { label: "サービスの提供時期", value: ["決済の完了と契約状態の反映が確認できてから、ご利用を開始できます。"] },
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
