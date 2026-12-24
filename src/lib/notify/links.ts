/** 招待・パスワード再設定リンクのパス。トークンはURLのフラグメント(#t=)に置く(サーバーのログ・Refererに出ない) */
export const INVITE_PATH = "/invite";
export const RESET_PATH = "/reset-password";
export const inviteLinkPath = (token: string) => `${INVITE_PATH}#t=${token}`;
export const resetLinkPath = (token: string) => `${RESET_PATH}#t=${token}`;
/** 連絡先・認証用メールの確認リンク。ログイン中の本人だけが確定できる(トークンはフラグメント。ページ自体は秘密を持たない) */
export const CONFIRM_RECOVERY_PATH = "/confirm-recovery-email";
export const recoveryConfirmLinkPath = (token: string) => `${CONFIRM_RECOVERY_PATH}#t=${token}`;
