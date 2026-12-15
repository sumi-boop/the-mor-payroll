import {
  type Actor,
  type Db,
  HttpError,
  assertEmployeeInStore,
  assertStoreManager,
  auditLog,
  employeeStoreIds,
  isUniqueViolation,
  requireEmployeeId,
  requireRole,
} from "../authz";
import {
  daysBetween,
  eachDate,
  isValidDate,
  isValidTime,
  shiftInstants,
  weekdayOf,
} from "../time";

const MAX_PERIOD_DAYS = 31;

async function loadPeriod(db: Db, periodId: string) {
  const period = await db.shiftPeriod.findUnique({ where: { id: periodId }, include: { store: true } });
  if (!period) throw new HttpError(404, "シフト期間が見つかりません");
  return period;
}

/** 店長: 担当店舗のシフト期間。存在しない/担当外はどちらも403 */
async function managerPeriod(db: Db, actor: Actor, periodId: string) {
  const period = await db.shiftPeriod.findUnique({ where: { id: periodId }, include: { store: true } });
  if (!period || actor.role !== "manager" || !actor.managedStoreIds.includes(period.storeId)) {
    throw new HttpError(403, "この店舗の操作を行う権限がありません");
  }
  return period;
}

export async function createPeriod(
  db: Db,
  actor: Actor,
  input: { storeId: string; startDate: string; endDate: string }
) {
  assertStoreManager(actor, input.storeId);
  if (!isValidDate(input.startDate) || !isValidDate(input.endDate) || input.startDate > input.endDate) {
    throw new HttpError(400, "対象期間が正しくありません");
  }
  if (daysBetween(input.startDate, input.endDate) + 1 > MAX_PERIOD_DAYS) {
    throw new HttpError(400, `対象期間は${MAX_PERIOD_DAYS}日以内にしてください`);
  }
  const existing = await db.shiftPeriod.findUnique({
    where: { storeId_startDate: { storeId: input.storeId, startDate: input.startDate } },
  });
  if (existing) {
    if (existing.endDate !== input.endDate) throw new HttpError(409, "同じ開始日の期間が既にあります");
    return existing;
  }
  try {
    const created = await db.shiftPeriod.create({ data: input });
    await auditLog(db, actor, "shift_period_create", "ShiftPeriod", created.id);
    return created;
  } catch (e) {
    if (isUniqueViolation(e)) throw new HttpError(409, "同じ開始日の期間が既にあります");
    throw e;
  }
}

/** 従業員: 所属・応援先店舗のシフト期間(提出画面用) */
export async function listMyPeriods(db: Db, actor: Actor) {
  const employeeId = requireEmployeeId(actor);
  const storeIds = await employeeStoreIds(db, employeeId, actor.companyId);
  const periods = await db.shiftPeriod.findMany({
    where: { storeId: { in: storeIds } },
    include: { store: { select: { name: true } } },
    orderBy: { startDate: "desc" },
    take: 12,
  });
  const prefs = await db.shiftPreference.findMany({
    where: { employeeId, periodId: { in: periods.map((p) => p.id) } },
    orderBy: { date: "asc" },
  });
  return periods.map((p) => ({
    id: p.id,
    storeId: p.storeId,
    storeName: p.store.name,
    startDate: p.startDate,
    endDate: p.endDate,
    status: p.status,
    publishedVersion: p.publishedVersion,
    preferences: prefs
      .filter((x) => x.periodId === p.id)
      .map((x) => ({ date: x.date, kind: x.kind, startTime: x.startTime, endTime: x.endTime, note: x.note })),
  }));
}

export type PreferenceInput = {
  date: string;
  kind: string;
  startTime?: string | null;
  endTime?: string | null;
  note?: string | null;
};

/** 希望勤務・休み希望の提出(同じ日の再提出は上書き。1日1件) */
export async function submitPreferences(
  db: Db,
  actor: Actor,
  input: { periodId: string; items: PreferenceInput[] }
) {
  const employeeId = requireEmployeeId(actor);
  const period = await loadPeriod(db, input.periodId);
  // 自分が所属・応援する店舗の期間だけ(他店舗は存在も伏せて404)
  const storeIds = await employeeStoreIds(db, employeeId, actor.companyId);
  if (!storeIds.includes(period.storeId)) throw new HttpError(404, "シフト期間が見つかりません");
  if (period.status === "published") throw new HttpError(409, "公開済みのため希望を変更できません。店長へ連絡してください");
  if (input.items.length === 0 || input.items.length > MAX_PERIOD_DAYS) {
    throw new HttpError(400, "提出内容が正しくありません");
  }
  const seen = new Set<string>();
  for (const it of input.items) {
    if (!isValidDate(it.date) || it.date < period.startDate || it.date > period.endDate) {
      throw new HttpError(400, "期間外の日付があります");
    }
    if (seen.has(it.date)) throw new HttpError(400, "同じ日付が重複しています");
    seen.add(it.date);
    if (it.kind === "work") {
      if (!it.startTime || !it.endTime || !isValidTime(it.startTime) || !isValidTime(it.endTime)) {
        throw new HttpError(400, "勤務希望には開始・終了時刻が必要です");
      }
    } else if (it.kind !== "off") {
      throw new HttpError(400, "希望の種類が正しくありません");
    }
  }
  await db.$transaction(
    input.items.map((it) =>
      db.shiftPreference.upsert({
        where: { periodId_employeeId_date: { periodId: period.id, employeeId, date: it.date } },
        create: {
          periodId: period.id,
          employeeId,
          date: it.date,
          kind: it.kind,
          startTime: it.kind === "work" ? it.startTime : null,
          endTime: it.kind === "work" ? it.endTime : null,
          note: it.note?.slice(0, 100) ?? null,
        },
        update: {
          kind: it.kind,
          startTime: it.kind === "work" ? it.startTime : null,
          endTime: it.kind === "work" ? it.endTime : null,
          note: it.note?.slice(0, 100) ?? null,
        },
      })
    )
  );
  await auditLog(db, actor, "shift_preference_submit", "ShiftPeriod", period.id, `count=${input.items.length}`);
  return { saved: input.items.length };
}

/** 従業員: 公開済みの自分のシフトだけ */
export async function getMyShifts(db: Db, actor: Actor, range: { from: string; to: string }) {
  const employeeId = requireEmployeeId(actor);
  const rows = await db.shiftAssignment.findMany({
    where: {
      employeeId,
      date: { gte: range.from, lte: range.to },
      period: { status: "published", store: { companyId: actor.companyId } },
    },
    include: { period: { select: { publishedVersion: true, store: { select: { name: true } } } } },
    orderBy: [{ date: "asc" }, { startAt: "asc" }],
  });
  return rows.map((r) => ({
    id: r.id,
    date: r.date,
    startAt: r.startAt.toISOString(),
    endAt: r.endAt.toISOString(),
    storeName: r.period.store.name,
    version: r.period.publishedVersion,
  }));
}

/** 店長: 希望・割当・固定勤務・必要人数を1画面分まとめて返す */
export async function getStoreBoard(db: Db, actor: Actor, periodId: string) {
  const period = await managerPeriod(db, actor, periodId);
  const members = await db.employeeStore.findMany({
    where: { storeId: period.storeId },
    include: { employee: { select: { id: true, name: true } } },
  });
  const memberIds = members.map((m) => m.employeeId);
  const [prefs, assignments, fixed] = await Promise.all([
    db.shiftPreference.findMany({ where: { periodId } }),
    db.shiftAssignment.findMany({ where: { periodId }, orderBy: [{ date: "asc" }, { startAt: "asc" }] }),
    db.fixedShift.findMany({ where: { storeId: period.storeId, employeeId: { in: memberIds } } }),
  ]);
  const days = eachDate(period.startDate, period.endDate).map((date) => {
    const count = assignments.filter((a) => a.date === date).length;
    return { date, assigned: count, required: period.store.requiredHeadcount, shortage: Math.max(0, period.store.requiredHeadcount - count) };
  });
  return {
    period: { id: period.id, storeId: period.storeId, storeName: period.store.name, startDate: period.startDate, endDate: period.endDate, status: period.status, publishedVersion: period.publishedVersion },
    members: members.map((m) => ({ employeeId: m.employeeId, name: m.employee.name, kind: m.kind })),
    preferences: prefs.map((p) => ({ employeeId: p.employeeId, date: p.date, kind: p.kind, startTime: p.startTime, endTime: p.endTime, note: p.note })),
    fixedShifts: fixed.map((f) => ({ employeeId: f.employeeId, weekday: f.weekday, startTime: f.startTime, endTime: f.endTime })),
    assignments: assignments.map((a) => ({ id: a.id, employeeId: a.employeeId, date: a.date, startAt: a.startAt.toISOString(), endAt: a.endAt.toISOString() })),
    days,
  };
}

function snapshotOf(a: { employeeId: string; date: string; startAt: Date; endAt: Date }) {
  return { employeeId: a.employeeId, date: a.date, startAt: a.startAt.toISOString(), endAt: a.endAt.toISOString() };
}

async function publishSnapshot(db: Db, periodId: string, actorId: string): Promise<number> {
  const rows = await db.shiftAssignment.findMany({ where: { periodId }, orderBy: [{ date: "asc" }, { startAt: "asc" }] });
  const period = await db.shiftPeriod.update({
    where: { id: periodId },
    data: { status: "published", publishedVersion: { increment: 1 } },
  });
  await db.shiftPublication.create({
    data: {
      periodId,
      version: period.publishedVersion,
      snapshotJson: JSON.stringify(rows.map(snapshotOf)),
      publishedById: actorId,
    },
  });
  return period.publishedVersion;
}

/** シフトの追加・変更。公開後の変更は履歴に残し、新しい版として再公開する */
export async function saveAssignment(
  db: Db,
  actor: Actor,
  input: { periodId: string; employeeId: string; date: string; startTime: string; endTime: string; reason?: string }
) {
  const period = await managerPeriod(db, actor, input.periodId);
  if (!isValidDate(input.date) || input.date < period.startDate || input.date > period.endDate) {
    throw new HttpError(400, "期間外の日付です");
  }
  if (!isValidTime(input.startTime) || !isValidTime(input.endTime)) throw new HttpError(400, "時刻が正しくありません");
  await assertEmployeeInStore(db, input.employeeId, period.storeId);
  const published = period.status === "published";
  const reason = input.reason?.trim();
  if (published && !reason) throw new HttpError(400, "公開後の変更には理由が必要です");

  const { startAt, endAt } = shiftInstants(input.date, input.startTime, input.endTime);
  return db.$transaction(async (tx) => {
    const t = tx as unknown as Db;
    const before = await t.shiftAssignment.findUnique({
      where: { periodId_employeeId_date: { periodId: period.id, employeeId: input.employeeId, date: input.date } },
    });
    const saved = await t.shiftAssignment.upsert({
      where: { periodId_employeeId_date: { periodId: period.id, employeeId: input.employeeId, date: input.date } },
      create: { periodId: period.id, storeId: period.storeId, employeeId: input.employeeId, date: input.date, startAt, endAt },
      update: { startAt, endAt },
    });
    let version = period.publishedVersion;
    if (published) version = await publishSnapshot(t, period.id, actor.userId);
    await t.shiftChangeLog.create({
      data: {
        periodId: period.id,
        actorId: actor.userId,
        action: before ? "update" : "create",
        employeeId: input.employeeId,
        date: input.date,
        beforeJson: before ? JSON.stringify(snapshotOf(before)) : null,
        afterJson: JSON.stringify(snapshotOf(saved)),
        version,
        reason: reason ?? null,
      },
    });
    return { id: saved.id, version };
  });
}

export async function deleteAssignment(db: Db, actor: Actor, input: { periodId: string; employeeId: string; date: string; reason?: string }) {
  const period = await managerPeriod(db, actor, input.periodId);
  const published = period.status === "published";
  const reason = input.reason?.trim();
  if (published && !reason) throw new HttpError(400, "公開後の変更には理由が必要です");
  return db.$transaction(async (tx) => {
    const t = tx as unknown as Db;
    const before = await t.shiftAssignment.findUnique({
      where: { periodId_employeeId_date: { periodId: period.id, employeeId: input.employeeId, date: input.date } },
    });
    if (!before) throw new HttpError(404, "シフトが見つかりません");
    await t.shiftAssignment.delete({ where: { id: before.id } });
    let version = period.publishedVersion;
    if (published) version = await publishSnapshot(t, period.id, actor.userId);
    await t.shiftChangeLog.create({
      data: {
        periodId: period.id,
        actorId: actor.userId,
        action: "delete",
        employeeId: input.employeeId,
        date: input.date,
        beforeJson: JSON.stringify(snapshotOf(before)),
        version,
        reason: reason ?? null,
      },
    });
    return { version };
  });
}

/** 固定勤務をシフト案に反映(休み希望の日・既にシフトがある日は飛ばす) */
export async function applyFixedShifts(db: Db, actor: Actor, input: { periodId: string }) {
  const period = await managerPeriod(db, actor, input.periodId);
  if (period.status === "published") throw new HttpError(409, "公開済みのため一括反映できません");
  const [fixed, prefs, existing] = await Promise.all([
    db.fixedShift.findMany({ where: { storeId: period.storeId } }),
    db.shiftPreference.findMany({ where: { periodId: period.id, kind: "off" } }),
    db.shiftAssignment.findMany({ where: { periodId: period.id } }),
  ]);
  const off = new Set(prefs.map((p) => `${p.employeeId}|${p.date}`));
  const have = new Set(existing.map((a) => `${a.employeeId}|${a.date}`));
  let created = 0;
  for (const date of eachDate(period.startDate, period.endDate)) {
    for (const f of fixed.filter((x) => x.weekday === weekdayOf(date))) {
      const key = `${f.employeeId}|${date}`;
      if (off.has(key) || have.has(key)) continue;
      const { startAt, endAt } = shiftInstants(date, f.startTime, f.endTime);
      await db.shiftAssignment.create({
        data: { periodId: period.id, storeId: period.storeId, employeeId: f.employeeId, date, startAt, endAt },
      });
      created++;
    }
  }
  await auditLog(db, actor, "shift_apply_fixed", "ShiftPeriod", period.id, `count=${created}`);
  return { created };
}

export async function publishPeriod(db: Db, actor: Actor, input: { periodId: string }) {
  const period = await managerPeriod(db, actor, input.periodId);
  const version = await db.$transaction(async (tx) => {
    const t = tx as unknown as Db;
    const v = await publishSnapshot(t, period.id, actor.userId);
    await t.shiftChangeLog.create({
      data: { periodId: period.id, actorId: actor.userId, action: "publish", version: v },
    });
    return v;
  });
  await auditLog(db, actor, "shift_publish", "ShiftPeriod", period.id, `version=${version}`);
  return { version };
}

export async function listChangeLogs(db: Db, actor: Actor, periodId: string) {
  await managerPeriod(db, actor, periodId);
  const logs = await db.shiftChangeLog.findMany({ where: { periodId }, orderBy: { createdAt: "asc" } });
  const emp = await db.employee.findMany({
    where: { id: { in: logs.map((l) => l.employeeId).filter((x): x is string => !!x) } },
    select: { id: true, name: true },
  });
  const names = new Map(emp.map((e) => [e.id, e.name]));
  return logs.map((l) => ({
    id: l.id,
    action: l.action,
    employeeName: l.employeeId ? (names.get(l.employeeId) ?? "") : "",
    date: l.date,
    before: l.beforeJson ? JSON.parse(l.beforeJson) : null,
    after: l.afterJson ? JSON.parse(l.afterJson) : null,
    version: l.version,
    reason: l.reason,
    createdAt: l.createdAt.toISOString(),
  }));
}

export async function listManagerStores(db: Db, actor: Actor) {
  requireRole(actor, "manager");
  const stores = await db.store.findMany({
    where: { id: { in: actor.managedStoreIds }, companyId: actor.companyId },
    orderBy: { name: "asc" },
  });
  const periods = await db.shiftPeriod.findMany({
    where: { storeId: { in: stores.map((s) => s.id) } },
    orderBy: { startDate: "desc" },
  });
  return stores.map((s) => ({
    id: s.id,
    name: s.name,
    requiredHeadcount: s.requiredHeadcount,
    periods: periods
      .filter((p) => p.storeId === s.id)
      .map((p) => ({ id: p.id, startDate: p.startDate, endDate: p.endDate, status: p.status, publishedVersion: p.publishedVersion })),
  }));
}
