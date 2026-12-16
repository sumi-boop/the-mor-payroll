import "server-only";
import { prisma } from "./db";

/**
 * 監査ログを記録する(旧給与アプリ・認証系の共通入口)。
 * 個人情報(住所・給与金額など)は detail に含めないこと。
 *
 * companyId は操作者(userId)のDB上の所属法人から決める。呼び出し側の指定は受け付けない。
 * 旧単一テナントの管理者(companyId=null)の記録は null のまま = 旧画面の履歴にだけ出る。
 * TALMOの利用者(法人あり)の記録は、その法人の監査ログにだけ出る。
 */
export async function recordAuditLog(params: {
  userId?: string | null;
  action: string;
  targetType?: string;
  targetId?: string;
  detail?: string;
  ipAddress?: string | null;
}) {
  const owner = params.userId
    ? await prisma.user.findUnique({ where: { id: params.userId }, select: { companyId: true } })
    : null;
  await prisma.auditLog.create({
    data: {
      userId: params.userId ?? null,
      companyId: owner?.companyId ?? null,
      action: params.action,
      targetType: params.targetType,
      targetId: params.targetId,
      detail: params.detail,
      ipAddress: params.ipAddress ?? undefined,
    },
  });
}
