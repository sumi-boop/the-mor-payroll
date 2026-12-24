/**
 * 「従業員としてログイン」(パスワードのみ)の個人セッションの範囲。
 *
 * 店長が自分のシフト・希望・打刻だけを、第二要素なしで使うための限定された入口。店長・給与の業務は通常のログイン(2FA)が必要。
 *  - 使える操作は下の許可リスト(明示)だけ。ここに無い操作は、役割・URLにかかわらず常に拒否する。
 *  - 権限は従業員(employee)として、DBの現在値から作る。担当店舗は持たない。本人以外の従業員にはアクセスできない。
 *  - 本人情報・振込口座・給与・勤怠の修正・通勤手当・お知らせ・アカウント・2FAは、許可リストに入れない。
 */
import type { Actor, AuthUserRow, Db } from "./authz";
import { findTenantUserById, HttpError } from "./authz";
import { withTenant } from "./tenantContext";

/** 個人セッションで呼べる業務API(「メソッド パス」。UIが個人のシフト・希望・打刻に使うものだけ) */
export const PERSONAL_ROUTES: ReadonlySet<string> = new Set([
  "GET me",
  "GET employee/periods",
  "GET employee/preference-calendar",
  "POST employee/preferences",
  "GET employee/shifts",
  "GET employee/team-shifts",
  "GET employee/shift-cover",
  "POST employee/shift-cover",
  "POST employee/shift-cover/action",
  "GET employee/punch",
  "POST employee/punch/preview",
  "POST employee/punch/confirm",
]);

export function isPersonalRoute(method: string, path: string): boolean {
  return PERSONAL_ROUTES.has(`${method} ${path}`);
}

/** DBの現在値で、この利用者が個人セッションの対象か: 有効な店長で、同じ法人の在籍中の従業員に紐付いている */
export async function isEligiblePersonalUser(db: Db, user: AuthUserRow | null): Promise<boolean> {
  if (!user || !user.isActive || user.role !== "manager" || !user.companyId || !user.employeeId) return false;
  const { companyId, employeeId } = user;
  const emp = await withTenant(db, { companyId, userId: user.id }, (tx) =>
    tx.employee.findFirst({ where: { id: employeeId, companyId, status: "active" }, select: { id: true } })
  );
  return emp !== null;
}

/**
 * 個人セッションの実効Actor。役割は常に従業員、担当店舗は空、従業員IDはDBの紐付けだけから決める(リクエストの値は使わない)。
 * 対象外(役割変更・無効化・紐付けの解除・退職など)は401/403で拒否する。
 */
export async function loadPersonalActor(
  db: Db,
  userId: string,
  expected: { sessionVersion: number; twoFactorVersion: number }
): Promise<Actor> {
  const user = await findTenantUserById(db, userId);
  if (!user || !user.isActive) throw new HttpError(401, "認証が必要です");
  // 検証済みセッションの版がDBの現在値と違えば失効(パスワード変更・役割変更・2FAの変更など)
  if (user.sessionVersion !== expected.sessionVersion || user.twoFactorVersion !== expected.twoFactorVersion) throw new HttpError(401, "認証が必要です");
  if (!(await isEligiblePersonalUser(db, user))) throw new HttpError(403, "この操作を行う権限がありません");
  return { userId: user.id, role: "employee", companyId: user.companyId, employeeId: user.employeeId, managedStoreIds: [], payrollAccess: false };
}
