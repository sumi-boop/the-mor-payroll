/**
 * 通知のDB関数(schema app_notify)の呼び出し。生SQLを使うのはこのファイルと accountDb.ts などの限られたファイルだけ(静的試験で固定)。
 *  - enqueue / retry_delivery: 検証済みの法人コンテキスト(withTenant)の中で呼ぶ。法人IDは引数に取らない(DBが文脈から決める)。
 *  - claim / finish / block / sync / scan / purge / record_tick / last_tick: 定時実行・送信ワーカー(法人コンテキストの外)。
 */
import type { Prisma, PrismaClient } from "@prisma/client";

type Db = Prisma.TransactionClient | PrismaClient;

export async function enqueueNotification(
  tx: Db,
  m: { type: string; dedupeKey: string; userIds: string[]; title: string; body: string; linkPath: string | null }
): Promise<number> {
  if (m.userIds.length === 0) return 0;
  const rows = await tx.$queryRaw<{ n: number }[]>`
    SELECT app_notify.enqueue(${m.type}, ${m.dedupeKey}, ${m.userIds}::text[], ${m.title}, ${m.body}, ${m.linkPath}) AS n`;
  return Number(rows[0]?.n ?? 0);
}

export async function retryDeliveryDb(tx: Db, id: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ ok: boolean }[]>`SELECT app_notify.retry_delivery(${id}) AS ok`;
  return rows[0]?.ok === true;
}

export type ClaimedDelivery = {
  id: string;
  companyId: string;
  kind: string;
  subject: string;
  bodyText: string;
  linkPath: string | null;
  secretPayload: string | null;
  secretKeyVersion: number | null;
  refId: string | null;
  employeeId: string | null;
  encryptedEmail: string | null;
  emailKeyVersion: number | null;
  attempts: number;
};

export async function claimDeliveries(db: Db, now: Date, limit: number): Promise<ClaimedDelivery[]> {
  return db.$queryRaw<ClaimedDelivery[]>`SELECT * FROM app_notify.claim_deliveries(${now}::timestamptz, ${limit}::int)`;
}

export async function finishDelivery(db: Db, id: string, now: Date, r: { ok: boolean; provider: string; messageId?: string; errorCode?: string }): Promise<string> {
  const rows = await db.$queryRaw<{ s: string }[]>`
    SELECT app_notify.finish_delivery(${id}, ${now}::timestamptz, ${r.ok}, ${r.provider}, ${r.messageId ?? null}, ${r.errorCode ?? null}) AS s`;
  return rows[0].s;
}

export async function blockDelivery(db: Db, id: string, reason: "provider_unconfigured" | "no_email"): Promise<void> {
  await db.$executeRaw`SELECT app_notify.block_delivery(${id}, ${reason})`;
}

export async function syncProviderState(db: Db, configured: boolean): Promise<number> {
  const rows = await db.$queryRaw<{ n: number }[]>`SELECT app_notify.sync_provider_state(${configured}) AS n`;
  return Number(rows[0].n);
}

export async function scanShiftDeadlines(db: Db, now: Date): Promise<{ reminders: number; closed: number }> {
  const rows = await db.$queryRaw<{ r: { reminders: number; closed: number } }[]>`SELECT app_notify.scan_shift_deadlines(${now}::timestamptz) AS r`;
  return rows[0].r;
}

export async function purgeExpired(db: Db, now: Date): Promise<{ notifications: number; deliveries: number }> {
  const rows = await db.$queryRaw<{ r: { notifications: number; deliveries: number } }[]>`SELECT app_notify.purge_expired(${now}::timestamptz) AS r`;
  return rows[0].r;
}

export async function recordTick(db: Db, now: Date, summary: Record<string, unknown>): Promise<void> {
  await db.$executeRaw`SELECT app_notify.record_tick(${now}::timestamptz, ${JSON.stringify(summary)}::jsonb)`;
}

export async function lastTick(db: Db): Promise<Date | null> {
  const rows = await db.$queryRaw<{ t: Date | null }[]>`SELECT app_notify.last_tick() AS t`;
  return rows[0]?.t ?? null;
}
