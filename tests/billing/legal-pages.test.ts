/**
 * 法務公開ページ(利用規約・プライバシー・特商法表示)の整合。公開表示の整合を固定するもので、法的助言ではない。
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import TermsPage from "../../src/app/(public)/legal/terms/page";
import PrivacyPage from "../../src/app/(public)/legal/privacy/page";
import CommercialPage from "../../src/app/(public)/legal/commercial-transactions/page";
import { BillingTerms } from "../../src/app/(public)/legal/billing-terms";
import PublicLayout from "../../src/app/(public)/layout";
import { BILLING_TERMS, LEGAL_LINKS } from "../../src/lib/legal/conditions";

const root = process.cwd();
const read = (p: string) => fs.readFileSync(path.join(root, p), "utf8");
const html = (c: () => React.ReactElement) => renderToStaticMarkup(c()).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const raw = (c: () => React.ReactElement) => renderToStaticMarkup(c());

const terms = html(() => createElement(TermsPage));
const privacy = html(() => createElement(PrivacyPage));
const commercial = html(() => createElement(CommercialPage));

const PAGE_FILES = [
  "src/app/(public)/legal/terms/page.tsx",
  "src/app/(public)/legal/privacy/page.tsx",
  "src/app/(public)/legal/commercial-transactions/page.tsx",
  "src/app/(public)/legal/billing-terms.tsx",
  "src/app/(public)/pricing/page.tsx",
  "src/app/(public)/layout.tsx",
  "src/lib/legal/conditions.ts",
];

describe("利用規約", () => {
  it("必須項目を含む", () => {
    for (const w of ["事業を営む法人", "権限", "自動で更新", "解約", "日割りでの返金はありません", "停止", "給与担当", "専門的な判断", "禁止事項", "知的財産権", "秘密保持", "保守", "障害", "責任", "データ", "変更", "日本法", "電話(070-7379-0517)", "CLAIRE LAB"]) expect(terms, w).toContain(w);
  });
  it("裁判所名を断定しない", () => {
    expect(terms).not.toMatch(/(地方|簡易|高等)裁判所/);
    expect(terms).toContain("管轄を有する裁判所");
  });
});

describe("プライバシーポリシー", () => {
  it("取得情報・目的・委託先・安全管理・請求窓口を含む", () => {
    for (const w of ["氏名", "生年月日", "住所", "連絡先", "最寄駅", "勤怠", "給与", "控除", "暗号化", "監査", "契約", "マイナンバー", "対象外", "Stripe", "保存しません", "Render", "通知配信", "第三者へ提供しません", "AES-256-GCM", "TLS", "権限", "バックアップ", "2FA", "保持", "開示", "訂正", "利用停止", "削除", "070-7379-0517", "遅滞なく開示"]) expect(privacy, w).toContain(w);
  });
});

describe("特定商取引法に基づく表示", () => {
  it("固定条件を含み、事業者の法的氏名・所在地は請求時に書面または電子メールで送付とする", () => {
    for (const w of ["TALMO", "CLAIRE LAB", "070-7379-0517", "7,700円", "16,500円", "25人・3店舗", "60人・10店舗", "従量課金はありません", "毎月同じ日", "いつでも", "請求期間の末日", "日割りでの返金はありません", "決済の完了と契約状態の反映", "動作環境", "7日間の猶予"]) expect(commercial, w).toContain(w);
    expect(commercial.match(/お申込みの判断に間に合うよう、これを記載した書面または電子メールを遅滞なく送付します/g)?.length).toBe(3);
  });
});

describe("リンクと料金条件の一致", () => {
  it("公開layout(ヘッダー・フッター)・料金・Checkout直前表示に3法務ページへのリンクがある", () => {
    const layout = raw(() => createElement(PublicLayout, null, createElement("p", null, "x")));
    const before = raw(() => createElement(BillingTerms));
    for (const l of LEGAL_LINKS) {
      expect(layout.split(`href="${l.href}"`).length - 1, l.href).toBeGreaterThanOrEqual(1);
      expect(before, l.href).toContain(`href="${l.href}"`);
    }
    expect(read("src/app/(public)/pricing/page.tsx")).toContain("<BillingTerms />");
    // Checkout直前: 申込みボタンより前に条件を置く
    const pricing = read("src/app/(public)/pricing/page.tsx");
    expect(pricing.indexOf("<BillingTerms />")).toBeLessThan(pricing.indexOf("<PlanActions"));
    // Stripe Checkout の同意文にも3リンク
    const svc = read("src/lib/billing/service.ts");
    for (const l of LEGAL_LINKS) expect(svc).toContain(l.href);
  });
  it("料金・契約条件の文面が 規約・特商法・料金表示で同一", () => {
    const before = html(() => createElement(BillingTerms));
    for (const t of BILLING_TERMS) {
      expect(before).toContain(t);
      expect(terms).toContain(t);
    }
    for (const t of [BILLING_TERMS[2], BILLING_TERMS[3], BILLING_TERMS[4], BILLING_TERMS[5], BILLING_TERMS[6]]) expect(commercial).toContain(t);
    expect(BILLING_TERMS.join("")).toContain("7,700円(税込)");
    expect(BILLING_TERMS.join("")).toContain("16,500円(税込)");
  });
});

describe("草案文言・個人情報の混入なし", () => {
  it("草案・未定・法人設立後の文言がない", () => {
    for (const f of PAGE_FILES) expect(read(f), f).not.toMatch(/草案|未定|確定していません|法人の設立|設立後|05確認|契約には使用しません/);
    for (const t of [terms, privacy, commercial]) expect(t).not.toMatch(/草案|未定|確定していません|設立後/);
    expect(fs.existsSync(path.join(root, "src/app/(public)/legal/draft-banner.tsx"))).toBe(false);
  });
  it("法的氏名・住所・個人の電話などがソースにない(電話は定数のみ)", () => {
    for (const f of PAGE_FILES) {
      const t = read(f);
      expect(t, f).not.toMatch(/〒|[都道府県]\S{0,6}[市区町村]\S*\d|\d+-\d+-\d+(?!\d)|代表取締役|[\w.+-]+@[\w-]+\.[\w.]+|0\d0-\d{4}-\d{4}|0\d{9,10}/);
    }
  });
});

describe("料金ページの表示", () => {
  it("税込月額・上限・契約条件を描画し、草案表示がない", async () => {
    const { default: PricingPage } = await import("../../src/app/(public)/pricing/page");
    const t = html(() => PricingPage());
    for (const w of ["7,700円", "25人・3店舗まで", "16,500円", "60人・10店舗まで", "(税込)", ...BILLING_TERMS]) expect(t, w).toContain(w);
    expect(t).not.toMatch(/草案/);
  });
});
