/**
 * 業務サービスから通知を積む入口。呼び出し元の業務トランザクション(検証済みの法人コンテキスト)の中で実行する。
 * 業務の変更と同時にコミット/ロールバックされるので、通知だけ消える・業務が失敗したのに通知が出る、が起きない。
 * 二重通知の防止: 一意キー(dedupeKey)。再実行・再試行・多重実行でも、同じ受信者・同じキーの通知は1件。
 * 受信者は「アカウントを持つ有効な利用者」だけ(アカウント未登録の従業員には通知されない)。
 */
import type { Db } from "./authz";
import type { Message } from "@/lib/notify/messages";
import { enqueueNotification } from "@/lib/notify/notifyDb";

/** 従業員ID → 有効な利用者ID(同法人。アカウント未登録・無効な利用者は除く) */
export async function userIdsOfEmployees(db: Db, companyId: string, employeeIds: string[]): Promise<string[]> {
  if (employeeIds.length === 0) return [];
  const users = await db.user.findMany({
    where: { companyId, isActive: true, employeeId: { in: employeeIds } },
    select: { id: true },
  });
  return users.map((u) => u.id);
}

/** 店舗に所属(主・応援)する在籍従業員の利用者ID */
export async function userIdsOfStoreMembers(db: Db, companyId: string, storeId: string): Promise<string[]> {
  const links = await db.employeeStore.findMany({ where: { companyId, storeId, employee: { status: "active" } }, select: { employeeId: true } });
  return userIdsOfEmployees(db, companyId, [...new Set(links.map((l) => l.employeeId))]);
}

export async function notify(db: Db, m: Message, dedupeKey: string, userIds: string[]): Promise<number> {
  return enqueueNotification(db, { type: m.type, dedupeKey, userIds, title: m.title, body: m.body, linkPath: m.linkPath });
}
