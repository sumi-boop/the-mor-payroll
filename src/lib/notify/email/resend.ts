/**
 * Resend 用のドライバ(差し替え可能なドライバの1つ。契約・APIキーは未取得のため、設定されない限り使われない)。
 * 送信先・本文・APIキーは例外メッセージ・ログに出さない(失敗は短い識別子だけ)。
 */
import { EmailSendError, type EmailMessage, type EmailProvider, type SendResult } from "./types";

export function createResendProvider(opts: { apiKey: string; from: string; fetchImpl?: typeof fetch; timeoutMs?: number }): EmailProvider {
  const doFetch = opts.fetchImpl ?? fetch;
  return {
    name: "resend",
    async send(msg: EmailMessage): Promise<SendResult> {
      let res: Response;
      try {
        res = await doFetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${opts.apiKey}`, "Content-Type": "application/json", "Idempotency-Key": msg.idempotencyKey },
          body: JSON.stringify({ from: opts.from, to: [msg.to], subject: msg.subject, text: msg.text }),
          signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
        });
      } catch (e) {
        throw new EmailSendError(e instanceof Error && e.name === "TimeoutError" ? "provider_timeout" : "provider_network");
      }
      if (!res.ok) throw new EmailSendError(`provider_http_${res.status}`);
      const json = (await res.json().catch(() => ({}))) as { id?: unknown };
      return { providerMessageId: typeof json.id === "string" ? json.id.slice(0, 200) : "unknown" };
    },
  };
}
