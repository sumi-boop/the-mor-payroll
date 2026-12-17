/** 通知・メール送信まわりの設定の読み取り(値そのものは返さない・ログに出さない。有無と状態だけ) */
import { parsePublicBaseUrl } from "@/lib/billing/config";
import { isPiiEncryptionConfigured } from "@/lib/talmo/pii";
import { resolveEmailProvider, type Env } from "./email";

export const publicBaseUrl = (env: Env = process.env) => parsePublicBaseUrl(env.TALMO_PUBLIC_BASE_URL, env);

/** 秘密リンクをメールに載せられるか(公開URLと暗号鍵が要る)。載せられないときは「リンクのコピー」だけで運用する */
export function canEmailSecretLinks(env: Env = process.env): boolean {
  return publicBaseUrl(env) !== null && isPiiEncryptionConfigured(env as NodeJS.ProcessEnv);
}

const MIN_SCHEDULER_SECRET = 32;
export const schedulerSecret = (env: Env = process.env): string | null => {
  const s = env.TALMO_SCHEDULER_SECRET?.trim();
  return s && s.length >= MIN_SCHEDULER_SECRET ? s : null;
};

/** 定時実行が止まっているとみなす経過時間(外部cronは5〜15分間隔を想定) */
export const SCHEDULER_STALE_MS = 30 * 60 * 1000;

export type NotifyConfigStatus = {
  email: { configured: boolean; provider: string | null; reason: string | null };
  secretLinksByEmail: boolean;
  publicBaseUrl: boolean;
  piiKey: boolean;
  scheduler: { secretConfigured: boolean };
};

export function notifyConfigStatus(env: Env = process.env): NotifyConfigStatus {
  const { status } = resolveEmailProvider(env);
  return {
    email: { configured: status.configured, provider: status.name, reason: status.configured ? null : status.reason },
    secretLinksByEmail: canEmailSecretLinks(env),
    publicBaseUrl: publicBaseUrl(env) !== null,
    piiKey: isPiiEncryptionConfigured(env as NodeJS.ProcessEnv),
    scheduler: { secretConfigured: schedulerSecret(env) !== null },
  };
}
