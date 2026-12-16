import "server-only";
import { prisma } from "./db";
import { findTenantUserById } from "./talmo/authz";
import { withTenant } from "./talmo/tenantContext";

/**
 * 監査ログを記録する(旧給与アプリ・認証系の共通入口)。
 * 個人情報(住所・給与金額など)は detail に含めないこと。
 *
 * 記録先は操作者(userId)から決める。呼び出し側の指定は受け付けない。
 * - TALMOの利用者(public.users): その法人のコンテキストで public.audit_logs へ(法人の監査ログにだけ出る)
 * - 旧給与アプリの管理者(legacy.users): legacy.audit_logs へ(旧画面の履歴にだけ出る)
 * - 利用者が確定しない記録(ログイン失敗など): legacy.audit_logs へ。TALMOの法人の監査ログには出ない
 *   (法人コード付きログインの導入時に、法人に依らない基盤の記録先を決める。docs Phase B 残件)
 */
export async function recordAuditLog(params: {
  userId?: string | null;
  action: string;
  targetType?: string;
  targetId?: string;
  detail?: string;
  ipAddress?: string | null;
}) {
  const common = {
    action: params.action,
    targetType: params.targetType,
    targetId: params.targetId,
    detail: params.detail,
    ipAddress: params.ipAddress ?? undefined,
  };
  if (params.userId) {
    const legacy = await prisma.legacyUser.findUnique({ where: { id: params.userId }, select: { id: true } });
    if (legacy) {
      await prisma.legacyAuditLog.create({ data: { userId: legacy.id, ...common } });
      return;
    }
    const tenantUser = await findTenantUserById(prisma, params.userId);
    if (tenantUser) {
      const { id: userId, companyId } = tenantUser;
      await withTenant(prisma, { companyId, userId }, (tx) => tx.auditLog.create({ data: { userId, companyId, ...common } }));
      return;
    }
  }
  await prisma.legacyAuditLog.create({ data: { userId: null, ...common } });
}
