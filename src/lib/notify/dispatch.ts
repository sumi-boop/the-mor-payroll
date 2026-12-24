/**
 * メール送信ワーカー(outbox → プロバイダ)。
 * - 設定が無いときは送信しない(配信は blocked: provider_unconfigured のまま残り、管理画面に出る。成功扱いにしない)。
 * - 送信対象は DB関数 claim_deliveries が SKIP LOCKED で確保する(多重実行・複数インスタンスでも同じ配信を二重送信しない)。
 * - 宛先は連絡先メール(暗号化)をここで復号する。宛先・本文・リンク・鍵はログ・例外・DBへ出さない(失敗は短い識別子だけ)。
 * - 秘密リンクは、送信直前に暗号化された一時保管から復号して本文の {{link}} に差し込む(DBの雛形には入っていない)。
 */
import type { PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/db";
import { PiiCryptoError, decryptBlob } from "@/lib/talmo/pii";
import { CONTACT_EMAIL_PURPOSE, SECRET_LINK_PURPOSE } from "./dispatch-constants";
import { LINK_PLACEHOLDER, notificationEmailText } from "./messages";
import { isSecurityType } from "./types";
import { publicBaseUrl } from "./config";
import { EmailSendError, resolveEmailProvider, type EmailProvider } from "./email";
import { blockDelivery, claimDeliveries, finishDelivery, syncProviderState } from "./notifyDb";


export type DispatchResult = { configured: boolean; claimed: number; sent: number; retried: number; failed: number; blocked: number };

export async function dispatchOutbox(opts: { limit?: number; now?: Date; db?: PrismaClient; provider?: EmailProvider | null; env?: Record<string, string | undefined> } = {}): Promise<DispatchResult> {
  const db = opts.db ?? prisma;
  const now = opts.now ?? new Date();
  const env = opts.env ?? process.env;
  const resolved = opts.provider !== undefined ? { provider: opts.provider, status: { configured: opts.provider !== null } } : resolveEmailProvider(env);
  const provider = resolved.provider;
  const out: DispatchResult = { configured: provider !== null, claimed: 0, sent: 0, retried: 0, failed: 0, blocked: 0 };

  // 設定の有無をキューへ反映(未設定: 送信待ち→保留 / 設定済み: 保留(未設定)→送信待ち)
  await syncProviderState(db, provider !== null);
  if (!provider) return out;

  const baseUrl = publicBaseUrl(env);
  const rows = await claimDeliveries(db, now, opts.limit ?? 20);
  out.claimed = rows.length;
  for (const d of rows) {
    try {
      if (!d.encryptedEmail || d.emailKeyVersion === null || !d.employeeId) {
        await blockDelivery(db, d.id, "no_email");
        out.blocked++;
        continue;
      }
      const to = decryptBlob(d.encryptedEmail, d.emailKeyVersion, CONTACT_EMAIL_PURPOSE, [d.companyId, d.employeeId]);
      let text: string;
      if (d.kind === "account_invitation" || d.kind === "password_reset" || d.kind === "recovery_email_confirm") {
        if (!d.secretPayload || d.secretKeyVersion === null || !d.refId) throw new EmailSendError("secret_unavailable");
        const link = decryptBlob(d.secretPayload, d.secretKeyVersion, SECRET_LINK_PURPOSE, [d.kind, d.refId]);
        text = d.bodyText.replace(LINK_PLACEHOLDER, link);
      } else {
        text = notificationEmailText({ body: d.bodyText, baseUrl, linkPath: d.linkPath, security: isSecurityType(d.kind) });
      }
      const res = await provider.send({ to, subject: d.subject, text, idempotencyKey: d.id });
      await finishDelivery(db, d.id, now, { ok: true, provider: provider.name, messageId: res.providerMessageId });
      out.sent++;
    } catch (e) {
      const code = e instanceof EmailSendError ? e.code : e instanceof PiiCryptoError ? `crypto_${e.kind}` : "send_failed";
      const status = await finishDelivery(db, d.id, now, { ok: false, provider: provider.name, errorCode: code });
      if (status === "failed") out.failed++;
      else out.retried++;
    }
  }
  return out;
}
