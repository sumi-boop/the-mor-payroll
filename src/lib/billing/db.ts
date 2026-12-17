/**
 * 課金のDB関数(schema app_billing)の呼び出し。生SQLを使うのはこのファイルと、法人コンテキストを設定する tenantContext.ts だけ。
 *  - begin/attach/fail/is_entitled: 検証済みの法人コンテキスト(withTenant)の中で呼ぶ。法人IDは引数に取らない(DBが文脈から決める)。
 */
import type { Prisma } from "@prisma/client";

type Db = Prisma.TransactionClient;

export async function beginCheckout(tx: Db, plan: string): Promise<string> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT app_billing.begin_checkout(${plan}) AS id`;
  return rows[0].id;
}

export async function attachCheckout(tx: Db, recordId: string, stripeSessionId: string): Promise<void> {
  await tx.$executeRaw`SELECT app_billing.attach_checkout(${recordId}, ${stripeSessionId})`;
}

export async function failCheckout(tx: Db, recordId: string): Promise<void> {
  await tx.$executeRaw`SELECT app_billing.fail_checkout(${recordId})`;
}

export async function isEntitled(tx: Db): Promise<boolean> {
  const rows = await tx.$queryRaw<{ ok: boolean }[]>`SELECT app_billing.is_entitled() AS ok`;
  return rows[0]?.ok === true;
}
