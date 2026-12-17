/** メール送信プロバイダの差し替え口。特定サービスに依存させない(ここを実装すれば別サービスへ替えられる) */
export type EmailMessage = {
  to: string;
  subject: string;
  text: string;
  /** 同じ配信の再送でも二重に送られないようにする(対応するサービスでは冪等キーとして使う) */
  idempotencyKey: string;
};
export type SendResult = { providerMessageId: string };

/** 送信失敗。code は [a-z0-9_] の短い識別子だけ(宛先・本文・鍵を含めない。DBの lastErrorCode にそのまま保存する) */
export class EmailSendError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "EmailSendError";
  }
}

export interface EmailProvider {
  readonly name: string;
  send(msg: EmailMessage): Promise<SendResult>;
}

export type ProviderStatus =
  | { configured: true; name: string }
  | { configured: false; name: string | null; reason: "not_set" | "unknown_provider" | "missing_settings" | "capture_in_production" };
