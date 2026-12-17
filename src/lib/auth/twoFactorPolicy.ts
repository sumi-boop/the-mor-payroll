/** 2FAの要否(純粋関数。サーバー・画面・proxyの全てから使える) */
/** 2FAが必須の役割(旧管理者 admin は旧給与アプリの別系統でここでは対象外。docs/TALMO_TWO_FACTOR_AUTH.md) */
export const TWO_FACTOR_REQUIRED_ROLES = ["manager", "payroll"] as const;
export const requiresTwoFactor = (role: string): boolean => (TWO_FACTOR_REQUIRED_ROLES as readonly string[]).includes(role);
