/**
 * 旧給与アプリ(単一テナント・role=admin)が扱ってよい範囲。
 *
 * 旧アプリのデータは companyId=null の従業員・監査ログだけ。TALMOの法人データ(companyId あり)は
 * 旧管理者のAPI・画面から読み書きできない。旧APIの Employee / AuditLog への問い合わせは、
 * 必ずこの条件を含めること(tests/talmo/tenant-boundary.test.ts が静的に検査する)。
 */
export const LEGACY_SCOPE = { companyId: null } as const;
