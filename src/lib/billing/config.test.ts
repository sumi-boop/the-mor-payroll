import { describe, it, expect } from "vitest";
import { enforceMode, isLegalApproved, loadBillingConfig, loadPortalConfig, loadPriceMap, loadWebhookSecret, parsePublicBaseUrl, isComplimentaryCompany } from "./config";
import { planForPrice } from "./plans";

// 実値に見える文字列をソースへ書かない(試験用のダミーは実行時に組み立てる)
const fake = (prefix: string) => prefix + "a1B2c3D4e5F6g7H8";
const GOOD = {
  STRIPE_RESTRICTED_KEY: fake("rk_test_"),
  STRIPE_STANDARD_PRICE_ID: "price_std_1",
  STRIPE_PRO_PRICE_ID: "price_pro_1",
  TALMO_PUBLIC_BASE_URL: "https://talmo.example.com",
  TALMO_LEGAL_APPROVED: "true",
};

describe("Checkout設定は欠けや不正で必ず停止する(fail closed)", () => {
  it("すべて揃えば有効。公開URLはoriginに正規化される", () => {
    const r = loadBillingConfig(GOOD);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.config.baseUrl).toBe("https://talmo.example.com");
      expect(r.config.prices).toEqual({ STANDARD: "price_std_1", PRO: "price_pro_1" });
    }
  });

  it.each([
    ["Stripeキー未設定", { STRIPE_RESTRICTED_KEY: undefined }, "stripe_not_configured"],
    ["Stripeキーの形式不正", { STRIPE_RESTRICTED_KEY: "not-a-key" }, "stripe_not_configured"],
    ["Price ID(スタンダード)未設定", { STRIPE_STANDARD_PRICE_ID: undefined }, "stripe_not_configured"],
    ["Price ID(プロ)未設定", { STRIPE_PRO_PRICE_ID: "" }, "stripe_not_configured"],
    ["Price IDの形式不正", { STRIPE_STANDARD_PRICE_ID: "prod_123" }, "price_invalid"],
    ["2つのPrice IDが同じ", { STRIPE_PRO_PRICE_ID: "price_std_1" }, "price_invalid"],
    ["法務未承認(未設定)", { TALMO_LEGAL_APPROVED: undefined }, "legal_not_approved"],
    ["法務未承認(true以外: True)", { TALMO_LEGAL_APPROVED: "True" }, "legal_not_approved"],
    ["法務未承認(1)", { TALMO_LEGAL_APPROVED: "1" }, "legal_not_approved"],
    ["公開URL未設定", { TALMO_PUBLIC_BASE_URL: undefined }, "base_url_invalid"],
    ["公開URLがhttp(本番相当)", { TALMO_PUBLIC_BASE_URL: "http://talmo.example.com" }, "base_url_invalid"],
    ["公開URLにパスがある", { TALMO_PUBLIC_BASE_URL: "https://talmo.example.com/app" }, "base_url_invalid"],
    ["公開URLに認証情報がある", { TALMO_PUBLIC_BASE_URL: "https://u:p@talmo.example.com" }, "base_url_invalid"],
  ])("%s → 停止", (_name, patch, reason) => {
    const r = loadBillingConfig({ ...GOOD, ...patch });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe(reason);
  });

  it("停止理由は設定の名前だけ。値(キー・Price ID)を含まない", () => {
    const r = loadBillingConfig({ ...GOOD, STRIPE_STANDARD_PRICE_ID: "prod_secretish" });
    expect(JSON.stringify(r)).not.toContain("prod_secretish");
    const k = loadBillingConfig({ ...GOOD, STRIPE_RESTRICTED_KEY: "bad_value_xyz" });
    expect(JSON.stringify(k)).not.toContain("bad_value_xyz");
  });

  it("localhostのhttpは本番以外だけ", () => {
    expect(parsePublicBaseUrl("http://localhost:3000", { NODE_ENV: "development" })).toBe("http://localhost:3000");
    expect(parsePublicBaseUrl("http://localhost:3000", { NODE_ENV: "production" })).toBeNull();
    expect(parsePublicBaseUrl("https://x.example.com/", {})).toBe("https://x.example.com");
  });

  it("法務承認は文字列 true だけ", () => {
    expect(isLegalApproved({ TALMO_LEGAL_APPROVED: "true" })).toBe(true);
    for (const v of [undefined, "", "false", "TRUE", "yes", "1", " "]) expect(isLegalApproved({ TALMO_LEGAL_APPROVED: v })).toBe(false);
  });

  it("Portalは法務承認を要さず、キーと公開URLだけ要る(既存契約者の管理を止めない)", () => {
    expect(loadPortalConfig({ ...GOOD, TALMO_LEGAL_APPROVED: undefined }).ok).toBe(true);
    expect(loadPortalConfig({ ...GOOD, STRIPE_RESTRICTED_KEY: undefined }).ok).toBe(false);
    expect(loadPortalConfig({ ...GOOD, TALMO_PUBLIC_BASE_URL: undefined }).ok).toBe(false);
  });

  it("Webhookシークレットは形式が合うものだけ", () => {
    expect(loadWebhookSecret({ STRIPE_WEBHOOK_SECRET: fake("whsec_") })).toBe(fake("whsec_"));
    expect(loadWebhookSecret({})).toBeNull();
    expect(loadWebhookSecret({ STRIPE_WEBHOOK_SECRET: "nope" })).toBeNull();
  });
});

describe("Price ID → プランの固定対応", () => {
  it("設定したPrice IDだけがプランになり、未知・空・未設定は権限なし(null)", () => {
    const prices = loadPriceMap(GOOD);
    expect(planForPrice("price_std_1", prices)).toBe("STANDARD");
    expect(planForPrice("price_pro_1", prices)).toBe("PRO");
    expect(planForPrice("price_other", prices)).toBeNull();
    expect(planForPrice(null, prices)).toBeNull();
    expect(planForPrice("price_x", loadPriceMap({}))).toBeNull();
    // 同じIDを2プランに割り当てた設定ではPROを無効にする(取り違えない)
    const dup = loadPriceMap({ STRIPE_STANDARD_PRICE_ID: "price_a", STRIPE_PRO_PRICE_ID: "price_a" });
    expect(planForPrice("price_a", dup)).toBe("STANDARD");
    expect(dup.PRO).toBeNull();
  });
});

describe("TALMO_COMPLIMENTARY_COMPANY_ID", () => {
  it("完全一致の1法人だけ。未設定・空・部分一致・大文字小文字違い・複数指定は該当しない", () => {
    expect(isComplimentaryCompany("company-a", { TALMO_COMPLIMENTARY_COMPANY_ID: "company-a" })).toBe(true);
    for (const v of [undefined, "", "  ", "company", "company-a2", "COMPANY-A", "*", "company-a,company-b"]) {
      expect(isComplimentaryCompany("company-a", { TALMO_COMPLIMENTARY_COMPANY_ID: v }), String(v)).toBe(false);
    }
    expect(isComplimentaryCompany("", { TALMO_COMPLIMENTARY_COMPANY_ID: "" })).toBe(false);
  });
});

describe("TALMO_ENFORCE_SUBSCRIPTION", () => {
  it('"false" だけが無効。true・未設定・空・異常値はすべて制限(fail closed)', () => {
    expect(enforceMode({ TALMO_ENFORCE_SUBSCRIPTION: "false" })).toBe("off");
    for (const v of ["true", undefined, "", "FALSE", "0", "off", "no", "  ", "tru"]) {
      expect(enforceMode({ TALMO_ENFORCE_SUBSCRIPTION: v }), String(v)).toBe("enforce");
    }
  });
});
