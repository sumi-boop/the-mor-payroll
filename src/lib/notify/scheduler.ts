import type { PrismaClient } from "@prisma/client";
import { dispatchOutbox, type DispatchResult } from "./dispatch";
import { purgeExpired, recordTick, scanShiftDeadlines } from "./notifyDb";

export type TickResult = { deadlines: { reminders: number; closed: number }; dispatch: DispatchResult; purged: { notifications: number; deliveries: number } };

/** 定時実行の1回分。再実行・多重実行しても同じ通知は1件(DBの一意キー)、同じ配信は二重に確保されない(SKIP LOCKED) */
export async function runSchedulerTick(db: PrismaClient, opts: { now?: Date; dispatch?: Parameters<typeof dispatchOutbox>[0] } = {}): Promise<TickResult> {
  const now = opts.now ?? new Date();
  const deadlines = await scanShiftDeadlines(db, now);
  const dispatch = await dispatchOutbox({ db, now, ...(opts.dispatch ?? {}) });
  const purged = await purgeExpired(db, now);
  await recordTick(db, now, { deadlines, sent: dispatch.sent, blocked: dispatch.blocked, failed: dispatch.failed });
  return { deadlines, dispatch, purged };
}
