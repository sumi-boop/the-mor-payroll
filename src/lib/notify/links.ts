/** 招待・パスワード再設定リンクのパス。トークンはURLのフラグメント(#t=)に置く(サーバーのログ・Refererに出ない) */
export const INVITE_PATH = "/invite";
export const RESET_PATH = "/reset-password";
export const inviteLinkPath = (token: string) => `${INVITE_PATH}#t=${token}`;
export const resetLinkPath = (token: string) => `${RESET_PATH}#t=${token}`;
