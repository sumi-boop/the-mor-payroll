import type { Metadata } from "next";
import { CONTACT_PHONE } from "@/lib/contact";
import { DraftBanner } from "../draft-banner";

export const metadata: Metadata = { title: "利用規約(草案) | TALMO" };

const ARTICLES: { title: string; body: string[] }[] = [
  { title: "第1条(適用)", body: ["この規約は、給与・勤怠の補助サービス「TALMO」(以下「本サービス」)の利用条件を定める草案です。"] },
  { title: "第2条(提供者)", body: ["提供者の名称・所在地・代表者は、法人の設立と確認の完了後に記載します(現時点では確定していません)。"] },
  { title: "第3条(利用登録・権限)", body: ["本サービスは、法人ごとに利用者(従業員・店長・給与担当)の権限を分けて提供します。給与担当は、自社の利用者情報と契約の管理に責任を負います。"] },
  { title: "第4条(料金・支払)", body: ["料金は月額で、お申込み画面に税込で表示します。決済はStripeを通じて行い、カード情報は本サービスでは保存しません。", "支払いに失敗した場合は、一定の猶予期間のあと、本サービスの利用を停止することがあります。"] },
  { title: "第5条(解約)", body: ["契約の変更・解約は、契約の管理画面からいつでも行えます。解約後も、請求済みの期間の終了までは利用できます。"] },
  { title: "第6条(給与計算の確認)", body: ["本サービスの計算結果は、給与担当が確認し確定した上で利用してください。確定後の内容に基づく支払いは、利用者の責任で行います。"] },
  { title: "第7条(禁止事項)", body: ["法令・公序良俗に反する利用、他の利用者や第三者の情報の不正な取得、本サービスの運営を妨げる行為を禁止します。"] },
  { title: "第8条(免責・変更)", body: ["免責の範囲、規約の変更手続き、準拠法・管轄は、法人の確定後に定めます(草案時点では未定)。"] },
  { title: "第9条(お問い合わせ)", body: [`お問い合わせは電話(${CONTACT_PHONE})で受け付けます。`] },
];

export default function TermsPage() {
  return (
    <article>
      <DraftBanner />
      <h1 className="text-2xl font-bold text-primary">利用規約(草案)</h1>
      <p className="mt-1 text-sm text-muted-foreground">最終更新: 2026年12月17日(草案)</p>
      {ARTICLES.map((a) => (
        <section key={a.title} className="mt-6">
          <h2 className="text-lg font-bold">{a.title}</h2>
          {a.body.map((t) => (
            <p key={t} className="mt-2 leading-relaxed">{t}</p>
          ))}
        </section>
      ))}
    </article>
  );
}
