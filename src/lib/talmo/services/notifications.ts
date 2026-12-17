/**
 * 通知(受信箱・通知設定・管理者の配信履歴/再試行)。
 * - 受信箱: 本人だけ(RLSも本人の行だけ)。キーセット方式のページング。既読にできるのは自分の通知だけ。
 * - 通知設定: メールの受け取り(種別ごとのopt-in。既定OFF)。セキュリティ通知は設定できない(常に送る)。
 * - 配信履歴・再試行: 給与担当のみ(自法人)。件名・状態・エラー識別子だけ(本文のリンクの秘密・宛先メールは持たない/返さない)。
 */
import { type Actor, type Db, HttpError, requireRole, scoped } from "../authz";
import { checkRateLimit } from "../rateLimit";
import { tenantDb } from "../tenant";
import { BLOCKED_REASON_LABEL, DELIVERY_STATUS_LABEL, PREFERENCE_TYPES, TYPE_LABEL, isPreferenceType } from "@/lib/notify/types";
import { notifyConfigStatus, SCHEDULER_STALE_MS } from "@/lib/notify/config";
import { lastTick, retryDeliveryDb } from "@/lib/notify/notifyDb";

const MAX_PAGE = 50;

function encodeCursor(createdAt: Date, id: string) {
  return Buffer.from(JSON.stringify([createdAt.toISOString(), id])).toString("base64url");
}
function decodeCursor(c: string | undefined): { createdAt: Date; id: string } | null {
  if (!c) return null;
  try {
    const [t, id] = JSON.parse(Buffer.from(c, "base64url").toString("utf8")) as [string, string];
    const d = new Date(t);
    if (Number.isNaN(d.getTime()) || typeof id !== "string" || id.length === 0 || id.length > 100) throw new Error();
    return { createdAt: d, id };
  } catch {
    throw new HttpError(400, "ページの指定が正しくありません");
  }
}

const clampLimit = (n: number | undefined) => Math.min(Math.max(Math.trunc(n ?? 20) || 20, 1), MAX_PAGE);

async function listMyNotificationsImpl(db: Db, actor: Actor, q: { cursor?: string; limit?: number; unreadOnly?: boolean }) {
  const take = clampLimit(q.limit);
  const cur = decodeCursor(q.cursor);
  const rows = await db.notification.findMany({
    where: {
      companyId: actor.companyId,
      recipientUserId: actor.userId,
      ...(q.unreadOnly ? { readAt: null } : {}),
      ...(cur ? { OR: [{ createdAt: { lt: cur.createdAt } }, { createdAt: cur.createdAt, id: { lt: cur.id } }] } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: take + 1,
    select: { id: true, type: true, title: true, body: true, linkPath: true, createdAt: true, readAt: true },
  });
  const page = rows.slice(0, take);
  const last = page[page.length - 1];
  return {
    items: page.map((n) => ({ ...n, createdAt: n.createdAt.toISOString(), readAt: n.readAt?.toISOString() ?? null })),
    nextCursor: rows.length > take && last ? encodeCursor(last.createdAt, last.id) : null,
    unreadCount: await db.notification.count({ where: { companyId: actor.companyId, recipientUserId: actor.userId, readAt: null } }),
  };
}

async function unreadCountImpl(db: Db, actor: Actor) {
  return { unreadCount: await db.notification.count({ where: { companyId: actor.companyId, recipientUserId: actor.userId, readAt: null } }) };
}

/** 既読化。ids または all。他人の通知・別法人の通知はRLSと条件で対象外(0件) */
async function markReadImpl(db: Db, actor: Actor, input: { ids?: string[]; all?: boolean }) {
  if (!input.all && !(input.ids && input.ids.length > 0)) throw new HttpError(400, "既読にする通知を指定してください");
  const r = await db.notification.updateMany({
    where: { companyId: actor.companyId, recipientUserId: actor.userId, readAt: null, ...(input.all ? {} : { id: { in: input.ids } }) },
    data: { readAt: new Date() },
  });
  return { updated: r.count };
}

async function getPreferencesImpl(db: Db, actor: Actor) {
  const prefs = await db.notificationPreference.findMany({ where: { companyId: actor.companyId, userId: actor.userId }, select: { type: true, emailEnabled: true } });
  const contact = await db.userContact.findFirst({ where: { companyId: actor.companyId, userId: actor.userId }, select: { emailVerifiedAt: true } });
  const on = new Map(prefs.map((p) => [p.type, p.emailEnabled]));
  return {
    emailContact: !contact ? "none" : contact.emailVerifiedAt ? "verified" : "unverified",
    items: PREFERENCE_TYPES.map((t) => ({ type: t, label: TYPE_LABEL[t], emailEnabled: on.get(t) ?? false })),
    securityNotice: "パスワード変更などのセキュリティ通知は、安全のため常にメールでもお知らせします(設定は変更できません)。",
  };
}

async function savePreferencesImpl(db: Db, actor: Actor, input: { items: { type: string; emailEnabled: boolean }[] }) {
  for (const it of input.items) if (!isPreferenceType(it.type)) throw new HttpError(400, "通知の種類が正しくありません");
  for (const it of input.items) {
    await db.notificationPreference.upsert({
      where: { userId_type: { userId: actor.userId, type: it.type } },
      create: { companyId: actor.companyId, userId: actor.userId, type: it.type, emailEnabled: it.emailEnabled },
      update: { emailEnabled: it.emailEnabled },
    });
  }
  return { ok: true };
}

// ---------------- 管理者(給与担当) ----------------

const DELIVERY_SELECT = {
  id: true, channel: true, kind: true, status: true, blockedReason: true, attempts: true, lastErrorCode: true, subject: true,
  recipientUserId: true, recipientEmployeeId: true, sentAt: true, nextAttemptAt: true, createdAt: true, refKind: true,
} as const; // 暗号文(secretPayload)は列権限で読めない

async function listDeliveriesImpl(db: Db, actor: Actor, q: { cursor?: string; limit?: number; status?: string; channel?: string }) {
  requireRole(actor, "payroll");
  const take = clampLimit(q.limit);
  const cur = decodeCursor(q.cursor);
  const rows = await db.notificationDelivery.findMany({
    where: {
      companyId: actor.companyId,
      ...(q.status ? { status: q.status } : {}),
      ...(q.channel ? { channel: q.channel } : {}),
      ...(cur ? { OR: [{ createdAt: { lt: cur.createdAt } }, { createdAt: cur.createdAt, id: { lt: cur.id } }] } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: take + 1,
    select: DELIVERY_SELECT,
  });
  const page = rows.slice(0, take);
  const last = page[page.length - 1];
  const userIds = [...new Set(page.map((r) => r.recipientUserId).filter((x): x is string => !!x))];
  const empIds = [...new Set(page.map((r) => r.recipientEmployeeId).filter((x): x is string => !!x))];
  const users = userIds.length ? await db.user.findMany({ where: { companyId: actor.companyId, id: { in: userIds } }, select: { id: true, name: true } }) : [];
  const emps = empIds.length ? await tenantDb(db, actor).employees.names(empIds) : [];
  const un = new Map(users.map((u) => [u.id, u.name]));
  const en = new Map(emps.map((e) => [e.id, e.name]));
  return {
    items: page.map((r) => ({
      id: r.id, channel: r.channel, kind: r.kind, kindLabel: TYPE_LABEL[r.kind as keyof typeof TYPE_LABEL] ?? (r.kind === "account_invitation" ? "アカウント招待" : r.kind === "password_reset" ? "パスワード再設定" : r.kind),
      status: r.status, statusLabel: DELIVERY_STATUS_LABEL[r.status] ?? r.status,
      blockedReason: r.blockedReason, blockedLabel: r.blockedReason ? BLOCKED_REASON_LABEL[r.blockedReason] ?? r.blockedReason : null,
      attempts: r.attempts, errorCode: r.lastErrorCode, subject: r.subject,
      recipientName: (r.recipientUserId && un.get(r.recipientUserId)) || (r.recipientEmployeeId && en.get(r.recipientEmployeeId)) || "(不明)",
      sentAt: r.sentAt?.toISOString() ?? null, createdAt: r.createdAt.toISOString(),
      retryable: r.channel === "email" && (r.status === "failed" || r.status === "blocked"),
    })),
    nextCursor: rows.length > take && last ? encodeCursor(last.createdAt, last.id) : null,
  };
}

async function retryDeliveryImpl(db: Db, actor: Actor, input: { id: string }) {
  requireRole(actor, "payroll");
  checkRateLimit(actor.userId, "notification-retry", 30);
  const ok = await retryDeliveryDb(db, input.id);
  if (!ok) throw new HttpError(409, "再試行できない配信です(送信済み・期限切れ・リンクの再発行が必要なものなど)");
  return { ok: true };
}

/** 状態の概況: メール送信/定時実行の設定、配信の件数 */
async function notifyOverviewImpl(db: Db, actor: Actor, opts: { now?: Date } = {}) {
  requireRole(actor, "payroll");
  const now = opts.now ?? new Date();
  const counts = await db.notificationDelivery.groupBy({ by: ["channel", "status"], where: { companyId: actor.companyId }, _count: { _all: true } });
  const cfg = notifyConfigStatus();
  // 定時実行の最終実行はDB関数で読む(法人情報を含まない共通の記録)
  const tick = await lastTick(db);
  const lastTickAt = tick;
  return {
    config: cfg,
    scheduler: {
      secretConfigured: cfg.scheduler.secretConfigured,
      lastTickAt: lastTickAt?.toISOString() ?? null,
      state: !cfg.scheduler.secretConfigured ? "unconfigured" : !lastTickAt ? "never_run" : now.getTime() - lastTickAt.getTime() > SCHEDULER_STALE_MS ? "stale" : "ok",
    },
    counts: counts.map((c) => ({ channel: c.channel, status: c.status, count: c._count._all })),
  };
}

export const listMyNotifications = scoped(listMyNotificationsImpl);
export const unreadCount = scoped(unreadCountImpl);
export const markRead = scoped(markReadImpl);
export const getPreferences = scoped(getPreferencesImpl);
export const savePreferences = scoped(savePreferencesImpl);
export const listDeliveries = scoped(listDeliveriesImpl);
export const retryDelivery = scoped(retryDeliveryImpl);
export const notifyOverview = scoped(notifyOverviewImpl);
