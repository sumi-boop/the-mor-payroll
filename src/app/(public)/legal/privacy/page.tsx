import type { Metadata } from "next";
import { CONTACT_PHONE } from "@/lib/contact";
import { DraftBanner } from "../draft-banner";

export const metadata: Metadata = { title: "プライバシーポリシー(草案) | TALMO" };

const SECTIONS: { title: string; body: string[] }[] = [
  { title: "1. 取り扱う情報", body: ["従業員の氏名・勤務実績・給与に関する情報、ログインに必要な情報、契約の管理に必要な情報(契約状態・プラン・Stripeの顧客番号)を取り扱います。", "カード番号などの決済情報は、決済事業者(Stripe)が取り扱い、本サービスでは保存しません。"] },
  { title: "2. 利用目的", body: ["給与・勤怠の計算と明細の作成、本人確認とアクセス制御、契約・請求の管理、問い合わせへの対応のために利用します。"] },
  { title: "3. 第三者への提供・委託", body: ["決済のためにStripeを利用します。システムの運用のためにクラウド事業者のサーバーとデータベースを利用します。法令に基づく場合を除き、本人の同意なく第三者へ提供しません。"] },
  { title: "4. 安全管理", body: ["法人ごとにデータを分離し、権限のある利用者だけが閲覧できるようにしています。個人情報を含む画面と通信は、保存・再利用されないように配信します。"] },
  { title: "5. 開示・訂正・削除", body: [`開示・訂正・削除などのご請求は、電話(${CONTACT_PHONE})で受け付けます。`] },
  { title: "6. 事業者情報", body: ["個人情報の取扱事業者の名称・所在地・代表者は、法人の設立と確認の完了後に記載します(現時点では確定していません)。"] },
];

export default function PrivacyPage() {
  return (
    <article>
      <DraftBanner />
      <h1 className="text-2xl font-bold text-primary">プライバシーポリシー(草案)</h1>
      <p className="mt-1 text-sm text-muted-foreground">最終更新: 2026年12月17日(草案)</p>
      {SECTIONS.map((s) => (
        <section key={s.title} className="mt-6">
          <h2 className="text-lg font-bold">{s.title}</h2>
          {s.body.map((t) => (
            <p key={t} className="mt-2 leading-relaxed">{t}</p>
          ))}
        </section>
      ))}
    </article>
  );
}
