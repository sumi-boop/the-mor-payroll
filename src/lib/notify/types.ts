/** 通知の種別。セキュリティ通知(security_*)はメールをオプトアウトできない */
export const PREFERENCE_TYPES = [
  "shift_recruit_open",
  "shift_deadline_reminder",
  "shift_deadline_closed",
  "shift_published",
  "shift_changed",
  "correction_decided",
  "payslip_published",
] as const;
export type PreferenceType = (typeof PREFERENCE_TYPES)[number];
export type NotificationType = PreferenceType | "security_password_changed";

export const TYPE_LABEL: Record<NotificationType, string> = {
  shift_recruit_open: "シフト募集の開始",
  shift_deadline_reminder: "シフト希望の提出期限が近いとき",
  shift_deadline_closed: "シフト希望の提出締切",
  shift_published: "シフトの公開",
  shift_changed: "公開後のシフト変更",
  correction_decided: "修正申請の承認・却下",
  payslip_published: "給与明細の公開",
  security_password_changed: "パスワード変更(セキュリティ通知)",
};

export const isSecurityType = (t: string) => t === "security_password_changed";
export const isPreferenceType = (t: string): t is PreferenceType => (PREFERENCE_TYPES as readonly string[]).includes(t);

/** 配信の状態(管理画面の表示) */
export const DELIVERY_STATUS_LABEL: Record<string, string> = {
  queued: "送信待ち",
  sending: "送信中",
  sent: "送信済み",
  failed: "失敗",
  blocked: "保留",
  expired: "期限切れ",
  canceled: "取消",
};
export const BLOCKED_REASON_LABEL: Record<string, string> = {
  provider_unconfigured: "メール送信が未設定です",
  no_email: "確認済みのメールアドレスがありません",
};
