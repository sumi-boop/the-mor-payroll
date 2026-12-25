/**
 * 公開法務ページ・料金ページ・Checkout直前表示が共有する固定条件。
 * 料金・解約・返金などの条件はここだけで定義し、各ページはこの定数を表示する(文面の食い違いを防ぐ)。
 * 法的氏名・住所などの個人情報はここにも置かない(特商法表示では、希望者に記載した書面または電子メールを遅滞なく送付する)。
 */
export const SERVICE_NAME = "TALMO";
export const OPERATOR_NAME = "CLAIRE LAB";
export const LEGAL_UPDATED_AT = "2026年12月25日";

export const LEGAL_LINKS = [
  { href: "/legal/terms", label: "利用規約" },
  { href: "/legal/privacy", label: "プライバシーポリシー" },
  { href: "/legal/commercial-transactions", label: "特定商取引法に基づく表示" },
] as const;

export const PLAN_TERMS = {
  STANDARD: { label: "スタンダード", price: "7,700円", people: 25, stores: 3 },
  PRO: { label: "プロ", price: "16,500円", people: 60, stores: 10 },
} as const;

/** 料金・契約条件(箇条書きで各ページに同一文面を表示する) */
export const BILLING_TERMS: readonly string[] = [
  "STANDARDは月額7,700円(税込)で、利用上限は25人・3店舗です。PROは月額16,500円(税込)で、利用上限は60人・10店舗です。",
  "お申込み時に初回の決済を行い、以降毎月同じ日に自動で更新・決済されます。該当する日がない月は、月末に更新・決済されます。",
  "解約は、契約の管理ポータルからいつでも行えます。解約しても請求期間の末日まで利用でき、請求期間の末日に終了します。",
  "法令上必要な場合、重複して請求した場合、TALMOが誤って請求した場合を除き、日割りでの返金はありません。",
  "決済の完了と契約状態の反映が確認できてから、ご利用を開始できます。",
  "上限内での従量課金はありません。上限を超える場合は自動では課金せず、プランの変更または個別にご案内します。",
  "お支払いに失敗した場合も、データを直ちに削除することはありません。7日間の猶予期間のあと、ご利用を制限することがあります。",
];
