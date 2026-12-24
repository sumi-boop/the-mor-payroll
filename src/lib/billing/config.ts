/**
 * 課金(Stripe)の設定。環境変数だけから読み、値はコードにもログにも出さない。
 * どれか1つでも欠ける・形式が不正なら ok:false(fail closed)。理由は「どの設定名か」だけを返し、値は返さない。
 */
import type { Plan } from "./plans";

export type BillingConfig = Readonly<{
  /** Stripe API 用のキー(制限付きキー推奨) */
  apiKey: string;
  /** 公開URLの origin(末尾スラッシュなし) */
  baseUrl: string;
  /** プラン ⇄ Price ID の固定対応(環境変数で渡し、他のPrice IDはプランとして扱わない) */
  prices: Readonly<Record<Plan, string>>;
  /** 利用規約への同意をCheckoutで必須にする(法務承認 + 公開URLが揃ったときだけ true) */
  collectConsent: boolean;
}>;

export type ConfigResult =
  | { ok: true; config: BillingConfig }
  | { ok: false; reason: "stripe_not_configured" | "legal_not_approved" | "base_url_invalid" | "price_invalid"; missing: string[] };

type Env = Readonly<Record<string, string | undefined>>;

const KEY_RE = /^(rk|sk)_(test|live)_[A-Za-z0-9]{8,}$/;
const PRICE_RE = /^price_[A-Za-z0-9_]{1,200}$/;
const WEBHOOK_SECRET_RE = /^whsec_[A-Za-z0-9+/=_-]{8,}$/;

const get = (env: Env, name: string) => {
  const v = env[name]?.trim();
  return v ? v : undefined;
};

/** 法務承認は、文字列 "true" だけを承認とみなす(未設定・"1"・"yes"・大文字小文字違いは未承認) */
export function isLegalApproved(env: Env = process.env): boolean {
  return get(env, "TALMO_LEGAL_APPROVED") === "true";
}

/**
 * 公開URL。https の origin のみ(パス・認証情報・query・fragmentは不可)。
 * http は localhost / 127.0.0.1 かつ本番以外のときだけ許す。
 */
export function parsePublicBaseUrl(raw: string | undefined, env: Env = process.env): string | null {
  if (!raw) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) return null;
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol === "https:") return u.origin;
  if (u.protocol === "http:" && local && env.NODE_ENV !== "production") return u.origin;
  return null;
}

/** Checkout / Portal を作るための設定。法務未承認・公開URL未設定/不正・キー/Price ID 未設定/不正はすべて停止 */
export function loadBillingConfig(env: Env = process.env): ConfigResult {
  const missing: string[] = [];
  const key = get(env, "STRIPE_RESTRICTED_KEY");
  if (!key || !KEY_RE.test(key)) missing.push("STRIPE_RESTRICTED_KEY");
  if (missing.length) return { ok: false, reason: "stripe_not_configured", missing };

  const std = get(env, "STRIPE_STANDARD_PRICE_ID");
  const pro = get(env, "STRIPE_PRO_PRICE_ID");
  if (!std) missing.push("STRIPE_STANDARD_PRICE_ID");
  if (!pro) missing.push("STRIPE_PRO_PRICE_ID");
  if (missing.length) return { ok: false, reason: "stripe_not_configured", missing };
  // 2つのPriceが同じ・形式が不正なものは、プランの取り違えにつながるため停止
  if (!PRICE_RE.test(std!)) missing.push("STRIPE_STANDARD_PRICE_ID");
  if (!PRICE_RE.test(pro!)) missing.push("STRIPE_PRO_PRICE_ID");
  if (std === pro && !missing.length) missing.push("STRIPE_PRO_PRICE_ID");
  if (missing.length) return { ok: false, reason: "price_invalid", missing };

  if (!isLegalApproved(env)) return { ok: false, reason: "legal_not_approved", missing: ["TALMO_LEGAL_APPROVED"] };

  const baseUrl = parsePublicBaseUrl(get(env, "TALMO_PUBLIC_BASE_URL"), env);
  if (!baseUrl) return { ok: false, reason: "base_url_invalid", missing: ["TALMO_PUBLIC_BASE_URL"] };

  return { ok: true, config: { apiKey: key!, baseUrl, prices: { STANDARD: std!, PRO: pro! }, collectConsent: true } };
}

/** Customer Portal は法務承認を要しない(既存契約者の管理・解約を止めない)。キーと公開URLだけ要る */
export function loadPortalConfig(env: Env = process.env): { ok: true; apiKey: string; baseUrl: string } | { ok: false; missing: string[] } {
  const key = get(env, "STRIPE_RESTRICTED_KEY");
  const baseUrl = parsePublicBaseUrl(get(env, "TALMO_PUBLIC_BASE_URL"), env);
  const missing: string[] = [];
  if (!key || !KEY_RE.test(key)) missing.push("STRIPE_RESTRICTED_KEY");
  if (!baseUrl) missing.push("TALMO_PUBLIC_BASE_URL");
  return missing.length ? { ok: false, missing } : { ok: true, apiKey: key!, baseUrl: baseUrl! };
}

/** Webhook の署名シークレット。未設定・形式不正なら null(Webhookは503で停止) */
export function loadWebhookSecret(env: Env = process.env): string | null {
  const s = get(env, "STRIPE_WEBHOOK_SECRET");
  return s && WEBHOOK_SECRET_RE.test(s) ? s : null;
}

/** Webhook が Price ID → プランを引くための固定対応。Price ID が未設定のプランは null のまま(未知のPrice = 権限なし) */
export function loadPriceMap(env: Env = process.env): Readonly<Record<Plan, string | null>> {
  const ok = (v: string | undefined) => (v && PRICE_RE.test(v) ? v : null);
  const std = ok(get(env, "STRIPE_STANDARD_PRICE_ID"));
  const pro = ok(get(env, "STRIPE_PRO_PRICE_ID"));
  return { STANDARD: std, PRO: pro && pro !== std ? pro : null };
}

/**
 * TALMO_COMPLIMENTARY_COMPANY_ID: 無償利用にする法人(1つだけ)の恒久ID。引数の法人IDは、DBから引いたActorの値を渡すこと。
 * 完全一致だけを無償利用とする(法人名・部分一致・複数指定は扱わない)。未設定・空なら、どの法人も該当しない。
 */
export function isComplimentaryCompany(companyId: string, env: Env = process.env): boolean {
  const id = get(env, "TALMO_COMPLIMENTARY_COMPANY_ID");
  return id !== undefined && id === companyId;
}

export type EnforceMode = "enforce" | "off";

/**
 * TALMO_ENFORCE_SUBSCRIPTION。
 * - "false" だけが明示的な無効(先行試験用)。"true" は有効。
 * - 未設定・空・それ以外の値は fail closed(有効扱い)。曖昧な値で契約確認が外れることはない。
 */
export function enforceMode(env: Env = process.env): EnforceMode {
  const v = get(env, "TALMO_ENFORCE_SUBSCRIPTION");
  return v === "false" ? "off" : "enforce";
}
