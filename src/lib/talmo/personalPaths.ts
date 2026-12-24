/** 個人セッション(「従業員としてログイン」)で開ける画面・APIの接頭辞(純粋な定数。proxyからも使う。許可の詳細は personalScope.ts) */
export const PERSONAL_PAGE_PATHS = ["/talmo/employee", "/talmo/punch"] as const;
/** 業務APIは許可リスト(personalScope.ts)でさらに絞る。認証系はログアウトだけ */
export const PERSONAL_API_PREFIXES = ["/api/talmo", "/api/auth/logout"] as const;
