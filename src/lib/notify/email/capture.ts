/**
 * 開発・試験用のcaptureドライバ: 送信せずメモリに溜める(外部へは一切出さない)。本番では選べない(index.ts が拒否する)。
 * 試験は getCapturedEmails() で内容(リンクのトークン等)を確認する。
 */
import { EmailSendError, type EmailMessage, type EmailProvider, type SendResult } from "./types";

const box: (EmailMessage & { at: Date })[] = [];

export const getCapturedEmails = () => box.slice();
export const clearCapturedEmails = () => {
  box.length = 0;
};

export function createCaptureProvider(opts: { failWith?: () => string | null } = {}): EmailProvider {
  return {
    name: "capture",
    async send(msg): Promise<SendResult> {
      const fail = opts.failWith?.();
      if (fail) {
        throw new EmailSendError(fail);
      }
      box.push({ ...msg, at: new Date() });
      return { providerMessageId: `capture-${box.length}` };
    },
  };
}
