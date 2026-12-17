/**
 * メール送信プロバイダの選択(環境変数)。
 *   TALMO_EMAIL_PROVIDER = resend | capture  (未設定 = 送信しない)
 *   TALMO_EMAIL_FROM     = 送信元アドレス(resend では必須)
 *   TALMO_EMAIL_API_KEY  = プロバイダのAPIキー(resend では必須)
 * - 未設定・不備のときは「送信できない」状態として扱い、送信を成功扱いにしない(配信は blocked で残り、管理画面に出る)。
 * - capture は本番(NODE_ENV=production)では使えない(黙って捨てて成功に見えるのを防ぐ)。
 */
import { createCaptureProvider } from "./capture";
import { createResendProvider } from "./resend";
import type { EmailProvider, ProviderStatus } from "./types";

export type Env = Record<string, string | undefined>;
type Factory = (env: Env) => EmailProvider | null;

const FACTORIES = new Map<string, Factory>([
  ["capture", () => createCaptureProvider()],
  [
    "resend",
    (env) => {
      const apiKey = env.TALMO_EMAIL_API_KEY?.trim();
      const from = env.TALMO_EMAIL_FROM?.trim();
      return apiKey && from && /^[^\s<>@]+@[^\s<>@]+$|^[^<>]+<[^\s<>@]+@[^\s<>@]+>$/.test(from) ? createResendProvider({ apiKey, from }) : null;
    },
  ],
]);

/** 別サービスのドライバを足す口(試験・将来の差し替え用) */
export function registerEmailProvider(name: string, factory: Factory) {
  FACTORIES.set(name, factory);
}

let captureSingleton: EmailProvider | null = null;

export function resolveEmailProvider(env: Env = process.env): { status: ProviderStatus; provider: EmailProvider | null } {
  const name = env.TALMO_EMAIL_PROVIDER?.trim().toLowerCase();
  if (!name) return { status: { configured: false, name: null, reason: "not_set" }, provider: null };
  if (name === "capture" && env.NODE_ENV === "production") return { status: { configured: false, name, reason: "capture_in_production" }, provider: null };
  const factory = FACTORIES.get(name);
  if (!factory) return { status: { configured: false, name, reason: "unknown_provider" }, provider: null };
  const provider = name === "capture" ? (captureSingleton ??= factory(env)) : factory(env);
  if (!provider) return { status: { configured: false, name, reason: "missing_settings" }, provider: null };
  return { status: { configured: true, name }, provider };
}

export { getCapturedEmails, clearCapturedEmails } from "./capture";
export * from "./types";
