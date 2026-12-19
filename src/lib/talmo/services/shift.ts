import {
  type Actor,
  type Db,
  HttpError,
  atomic,
  scoped,
  assertEmployeeInStore,
  assertStoreManager,
  auditLog,
  employeeStoreIds,
  isUniqueViolation,
  requireEmployeeId,
  requireRole,
} from "../authz";
import {
  addDays,
  daysBetween,
  eachDate,
  isValidDate,
  isValidTime,
  parseJst,
  shiftInstants,
  weekdayOf,
} from "../time";
import { type StaffingSlot, evaluateDay } from "../staffing";
import { type PlannedBreak, plannedWork } from "../shiftWork";
import { tenantDb } from "../tenant";
import { preferenceHoursError, preferenceHoursFromStore, type PreferenceHours } from "../preference-hours";
import { notify, userIdsOfEmployees, userIdsOfStoreMembers } from "../notify";
import * as msg from "@/lib/notify/messages";

const MAX_PERIOD_DAYS = 31;

/** 自法人の店舗のシフト期間。別法人・存在しないものは同じ404 */
async function loadPeriod(db: Db, actor: Actor, periodId: string) {
  const period = await tenantDb(db, actor).shiftPeriods.get(periodId);
  if (!period) throw new HttpError(404, "シフト期間が見つかりません");
  return period;
}

/** 店長: 担当店舗のシフト期間。存在しない/担当外/別法人はどれも403 */
async function managerPeriod(db: Db, actor: Actor, periodId: string) {
  const period = await tenantDb(db, actor).shiftPeriods.get(periodId);
  if (!period || actor.role !== "manager" || !actor.managedStoreIds.includes(period.storeId)) {
    throw new HttpError(403, "この店舗の操作を行う権限がありません");
  }
  return period;
}

/** 画面・APIの締切は JST の "YYYY-MM-DDTHH:mm"。DBにはUTCの時刻で保持する */
function parseDeadline(local: string | null | undefined): Date | null {
  if (local === null || local === undefined || local === "") return null;
  const m = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d)$/.exec(local);
  if (!m || !isValidDate(m[1])) throw new HttpError(400, "提出締切の日時が正しくありません");
  return parseJst(m[1], `${m[2]}:${m[3]}`);
}

async function createPeriodImpl(
  db: Db,
  actor: Actor,
  input: { storeId: string; startDate: string; endDate: string; submitDeadline?: string | null }
) {
  assertStoreManager(actor, input.storeId);
  const deadline = parseDeadline(input.submitDeadline);
  const base = { storeId: input.storeId, startDate: input.startDate, endDate: input.endDate };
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
    const created = await atomic(db, (t) => t.shiftPeriod.create({ data: { ...base, submitDeadline: deadline, companyId: actor.companyId } }));
    await auditLog(db, actor, "shift_period_create", "ShiftPeriod", created.id);
    // 募集開始の通知(店舗の所属・応援の従業員へ。作成と同じトランザクション。一意キー = 期間)
    const store = await tenantDb(db, actor).stores.get(input.storeId);
    await notify(
      db,
      msg.recruitOpen({ storeName: store?.name ?? "店舗", startDate: input.startDate, endDate: input.endDate, deadlineLocal: input.submitDeadline || null }),
      `shift_recruit_open:${created.id}`,
      await userIdsOfStoreMembers(db, actor.companyId, input.storeId)
    );
    return created;
  } catch (e) {
    if (isUniqueViolation(e)) throw new HttpError(409, "同じ開始日の期間が既にあります");
    throw e;
  }
}

/** 従業員: 所属・応援先店舗のシフト期間(提出画面用) */
async function listMyPeriodsImpl(db: Db, actor: Actor) {
  const employeeId = requireEmployeeId(actor);
  const storeIds = await employeeStoreIds(db, employeeId, actor.companyId);
  const periods = await db.shiftPeriod.findMany({
    where: { storeId: { in: storeIds } },
    include: { store: { select: { name: true, preferenceHoursMode: true, preferenceHoursOpen: true, preferenceHoursClose: true } } },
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
    preferenceHours: preferenceHoursFromStore(p.store),
    startDate: p.startDate,
    endDate: p.endDate,
    status: p.status,
    publishedVersion: p.publishedVersion,
    submitDeadline: p.submitDeadline?.toISOString() ?? null,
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
async function submitPreferencesImpl(
  db: Db,
  actor: Actor,
  input: { periodId: string; items: PreferenceInput[] }
) {
  const employeeId = requireEmployeeId(actor);
  const period = await loadPeriod(db, actor, input.periodId);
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
  // 公開や営業時間の変更と同時でも、書き込みは現在の店舗ルールで判定する。
  const [current] = await db.$queryRaw<{
    status: string; preferenceHoursMode: string | null; preferenceHoursOpen: string | null; preferenceHoursClose: string | null;
  }[]>`
    SELECT p.status, s."preferenceHoursMode", s."preferenceHoursOpen", s."preferenceHoursClose"
    FROM public.shift_periods p
    JOIN public.stores s ON s.id = p."storeId" AND s."companyId" = p."companyId"
    WHERE p.id = ${period.id} AND p."companyId" = ${actor.companyId}
    FOR SHARE OF p, s
  `;
  if (!current) throw new HttpError(404, "シフト期間が見つかりません");
  if (current.status === "published") throw new HttpError(409, "公開済みのため希望を変更できません。店長へ連絡してください");
  const hours = preferenceHoursFromStore(current);
  for (const it of input.items) {
    if (it.kind !== "work") continue;
    const error = preferenceHoursError(hours, it.startTime!, it.endTime!);
    if (error) throw new HttpError(400, error);
  }

  await atomic(db, async (t) => {
    for (const it of input.items) {
      await t.shiftPreference.upsert({
        where: { periodId_employeeId_date: { periodId: period.id, employeeId, date: it.date } },
        create: {
          companyId: actor.companyId,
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
      });
    }
  });
  await auditLog(db, actor, "shift_preference_submit", "ShiftPeriod", period.id, `count=${input.items.length}`);
  return { saved: input.items.length };
}

/** 本人の所属・応援先の公開シフト。同一法人の勤務だけを照会する。 */
export async function findEmployeePublishedShifts(db: Db, companyId: string, employeeId: string, range: { from: string; to: string }) {
  const storeIds = await employeeStoreIds(db, employeeId, companyId);
  return db.shiftAssignment.findMany({
    where: {
      companyId,
      employeeId,
      storeId: { in: storeIds },
      date: { gte: range.from, lte: range.to },
      period: { status: "published", companyId },
    },
    include: { period: { select: { publishedVersion: true, store: { select: { name: true } } } } },
    orderBy: [{ date: "asc" }, { startAt: "asc" }],
  });
}

async function getMyShiftsImpl(db: Db, actor: Actor, range: { from: string; to: string }) {
  const rows = await findEmployeePublishedShifts(db, actor.companyId, requireEmployeeId(actor), range);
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
async function getStoreBoardImpl(db: Db, actor: Actor, periodId: string) {
  const period = await managerPeriod(db, actor, periodId);
  const members = await db.employeeStore.findMany({
    where: { storeId: period.storeId },
    include: { employee: { select: { id: true, name: true } } },
  });
  const memberIds = members.map((m) => m.employeeId);
  // 1つのトランザクション(=1接続)の中なので、問い合わせは直列に実行する(並列だとpgが非推奨警告を出し、pg 9で失敗する)
  const prefs = await db.shiftPreference.findMany({ where: { periodId, companyId: actor.companyId } });
  const assignments = await db.shiftAssignment.findMany({ where: { periodId, companyId: actor.companyId }, orderBy: [{ date: "asc" }, { startAt: "asc" }] });
  const fixed = await db.fixedShift.findMany({ where: { storeId: period.storeId, companyId: actor.companyId, employeeId: { in: memberIds } } });
  const staffingRows = await tenantDb(db, actor).staffingRequirements.listByStore(period.storeId);
  const slots: StaffingSlot[] = staffingRows.map((r) => ({ weekday: r.weekday, startTime: r.startTime, endTime: r.endTime, headcount: r.headcount }));
  // 前日から続く日またぎの勤務も数えるため、期間の前日から。同じ従業員・同じ日が(別の期間に)重複しても1人と数える
  const nearby = await db.shiftAssignment.findMany({
    where: { storeId: period.storeId, companyId: actor.companyId, date: { gte: addDays(period.startDate, -1), lte: period.endDate } },
    select: { employeeId: true, date: true, startAt: true, endAt: true },
  });
  const staffing = coverageByDay(period, slots, nearby, assignments);
  return {
    period: { id: period.id, storeId: period.storeId, storeName: period.store.name, startDate: period.startDate, endDate: period.endDate, status: period.status, publishedVersion: period.publishedVersion },
    members: members.map((m) => ({ employeeId: m.employeeId, name: m.employee.name, kind: m.kind })),
    preferences: prefs.map((p) => ({ employeeId: p.employeeId, date: p.date, kind: p.kind, startTime: p.startTime, endTime: p.endTime, note: p.note })),
    fixedShifts: fixed.map((f) => ({ employeeId: f.employeeId, weekday: f.weekday, startTime: f.startTime, endTime: f.endTime })),
    assignments: assignments.map((a) => ({ id: a.id, ...snapshotOf(a) })),
    ...staffing,
  };
}

/**
 * 日ごとの必要人数と配置人数の比較。
 * - 曜日・時間帯の設定がある店舗: その日の時間軸で区間ごとに比べる(複数の時間帯・日またぎの勤務の重なりを区間単位で数える)。
 * - 設定が1件も無く、旧・店舗単位の人数(requiredHeadcount)だけがある店舗: 従来どおり日ごとの人数で比べる(移行互換)。
 * - どちらも無い店舗: 必要人数なし(不足は出さない)。
 */
function coverageByDay(
  period: { startDate: string; endDate: string; store: { requiredHeadcount: number } },
  slots: StaffingSlot[],
  nearby: { employeeId: string; date: string; startAt: Date; endAt: Date }[],
  assignments: { date: string }[]
) {
  const dates = eachDate(period.startDate, period.endDate);
  if (slots.length === 0) {
    const legacy = period.store.requiredHeadcount;
    return {
      staffingBasis: legacy > 0 ? ("legacy_store" as const) : ("none" as const),
      days: dates.map((date) => {
        const assigned = assignments.filter((a) => a.date === date).length;
        const required = legacy;
        return { date, weekday: weekdayOf(date), assigned, required, shortage: Math.max(0, required - assigned), gaps: [], segments: [] };
      }),
    };
  }
  const unique = new Map(nearby.map((a) => [`${a.employeeId}|${a.date}`, a]));
  const days = dates.map((date) => {
    const dayStart = parseJst(date, "00:00").getTime();
    const works = [...unique.values()]
      .map((a) => ({ key: a.employeeId, start: Math.round((a.startAt.getTime() - dayStart) / 60000), end: Math.round((a.endAt.getTime() - dayStart) / 60000) }))
      .filter((w) => w.end > 0 && w.start < 24 * 60);
    const c = evaluateDay(date, slots, weekdayOf(date), works);
    return { date, weekday: weekdayOf(date), assigned: c.assigned, required: c.required, shortage: c.shortage, gaps: c.gaps, segments: c.segments };
  });
  return { staffingBasis: "weekday_time" as const, days };
}

function snapshotOf(a: PlannedBreak & { employeeId: string; date: string; startAt: Date; endAt: Date }) {
  return {
    employeeId: a.employeeId, date: a.date, startAt: a.startAt.toISOString(), endAt: a.endAt.toISOString(),
    plannedBreakMinutes: a.plannedBreakMinutes, plannedBreakStartTime: a.plannedBreakStartTime,
  };
}

async function publishSnapshot(db: Db, companyId: string, periodId: string, actorId: string): Promise<number> {
  const rows = await db.shiftAssignment.findMany({ where: { periodId }, orderBy: [{ date: "asc" }, { startAt: "asc" }] });
  const period = await db.shiftPeriod.update({
    where: { id: periodId },
    data: { status: "published", publishedVersion: { increment: 1 } },
  });
  await db.shiftPublication.create({
    data: {
      companyId,
      periodId,
      version: period.publishedVersion,
      snapshotJson: JSON.stringify(rows.map(snapshotOf)),
      publishedById: actorId,
    },
  });
  return period.publishedVersion;
}

/** シフトの追加・変更。公開後の変更は履歴に残し、新しい版として再公開する */
async function saveAssignmentImpl(
  db: Db,
  actor: Actor,
  input: { periodId: string; employeeId: string; date: string; startTime: string; endTime: string; reason?: string } & Partial<PlannedBreak>
) {
  const period = await managerPeriod(db, actor, input.periodId);
  if (!isValidDate(input.date) || input.date < period.startDate || input.date > period.endDate) {
    throw new HttpError(400, "期間外の日付です");
  }
  if (!isValidTime(input.startTime) || !isValidTime(input.endTime)) throw new HttpError(400, "時刻が正しくありません");
  await assertEmployeeInStore(db, actor.companyId, input.employeeId, period.storeId);
  const published = period.status === "published";
  const reason = input.reason?.trim();
  if (published && !reason) throw new HttpError(400, "公開後の変更には理由が必要です");

  const { startAt, endAt } = shiftInstants(input.date, input.startTime, input.endTime);
  return atomic(db, async (t) => {
    const before = await t.shiftAssignment.findUnique({
      where: { periodId_employeeId_date: { periodId: period.id, employeeId: input.employeeId, date: input.date } },
    });
    // 項目を送らない従来のクライアントは既存値を保持する。明示的な null は未設定に戻す。
    const plannedBreakMinutes = input.plannedBreakMinutes === undefined ? before?.plannedBreakMinutes ?? null : input.plannedBreakMinutes;
    const plannedBreakStartTime = plannedBreakMinutes ? (input.plannedBreakStartTime === undefined ? before?.plannedBreakStartTime ?? null : input.plannedBreakStartTime) : null;
    const plan = { plannedBreakMinutes, plannedBreakStartTime };
    if ((input.plannedBreakStartTime && !plannedBreakMinutes) || (plannedBreakMinutes !== null && !plannedWork(startAt, endAt, plan))) {
      throw new HttpError(400, "休憩は勤務の途中に収まる分数と開始時刻を入力してください");
    }
    const saved = await t.shiftAssignment.upsert({
      where: { periodId_employeeId_date: { periodId: period.id, employeeId: input.employeeId, date: input.date } },
      create: { companyId: actor.companyId, periodId: period.id, storeId: period.storeId, employeeId: input.employeeId, date: input.date, startAt, endAt, ...plan },
      update: { startAt, endAt, ...plan },
    });
    let version = period.publishedVersion;
    if (published) version = await publishSnapshot(t, actor.companyId, period.id, actor.userId);
    await t.shiftChangeLog.create({
      data: {
        companyId: actor.companyId,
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
    // 公開後の変更は、対象の従業員へ通知(一意キー = 期間 + 公開版 + 従業員)
    if (published) {
      await notify(db, msg.shiftChanged({ storeName: period.store.name, date: input.date }), `shift_changed:${period.id}:v${version}:${input.employeeId}`, await userIdsOfEmployees(db, actor.companyId, [input.employeeId]));
    }
    return { id: saved.id, version };
  });
}

async function deleteAssignmentImpl(db: Db, actor: Actor, input: { periodId: string; employeeId: string; date: string; reason?: string }) {
  const period = await managerPeriod(db, actor, input.periodId);
  const published = period.status === "published";
  const reason = input.reason?.trim();
  if (published && !reason) throw new HttpError(400, "公開後の変更には理由が必要です");
  return atomic(db, async (t) => {
    const before = await t.shiftAssignment.findUnique({
      where: { periodId_employeeId_date: { periodId: period.id, employeeId: input.employeeId, date: input.date } },
    });
    if (!before) throw new HttpError(404, "シフトが見つかりません");
    await t.shiftAssignment.delete({ where: { id: before.id } });
    let version = period.publishedVersion;
    if (published) version = await publishSnapshot(t, actor.companyId, period.id, actor.userId);
    await t.shiftChangeLog.create({
      data: {
        companyId: actor.companyId,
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
    if (published) {
      await notify(db, msg.shiftChanged({ storeName: period.store.name, date: input.date }), `shift_changed:${period.id}:v${version}:${input.employeeId}`, await userIdsOfEmployees(db, actor.companyId, [input.employeeId]));
    }
    return { version };
  });
}

/** 固定勤務をシフト案に反映(休み希望の日・既にシフトがある日は飛ばす) */
async function applyFixedShiftsImpl(db: Db, actor: Actor, input: { periodId: string }) {
  const period = await managerPeriod(db, actor, input.periodId);
  if (period.status === "published") throw new HttpError(409, "公開済みのため一括反映できません");
  const fixed = await db.fixedShift.findMany({ where: { storeId: period.storeId, companyId: actor.companyId } });
  const prefs = await db.shiftPreference.findMany({ where: { periodId: period.id, companyId: actor.companyId, kind: "off" } });
  const existing = await db.shiftAssignment.findMany({ where: { periodId: period.id, companyId: actor.companyId } });
  const off = new Set(prefs.map((p) => `${p.employeeId}|${p.date}`));
  const have = new Set(existing.map((a) => `${a.employeeId}|${a.date}`));
  let created = 0;
  for (const date of eachDate(period.startDate, period.endDate)) {
    for (const f of fixed.filter((x) => x.weekday === weekdayOf(date))) {
      const key = `${f.employeeId}|${date}`;
      if (off.has(key) || have.has(key)) continue;
      const { startAt, endAt } = shiftInstants(date, f.startTime, f.endTime);
      await db.shiftAssignment.create({
        data: {
          companyId: actor.companyId, periodId: period.id, storeId: period.storeId, employeeId: f.employeeId, date, startAt, endAt,
          plannedBreakMinutes: f.plannedBreakMinutes, plannedBreakStartTime: f.plannedBreakStartTime,
        },
      });
      created++;
    }
  }
  await auditLog(db, actor, "shift_apply_fixed", "ShiftPeriod", period.id, `count=${created}`);
  return { created };
}

async function publishPeriodImpl(db: Db, actor: Actor, input: { periodId: string }) {
  const period = await managerPeriod(db, actor, input.periodId);
  const version = await atomic(db, async (t) => {
    const v = await publishSnapshot(t, actor.companyId, period.id, actor.userId);
    await t.shiftChangeLog.create({
      data: { companyId: actor.companyId, periodId: period.id, actorId: actor.userId, action: "publish", version: v },
    });
    return v;
  });
  await auditLog(db, actor, "shift_publish", "ShiftPeriod", period.id, `version=${version}`);
  // 公開の通知(店舗の所属・応援の従業員へ。一意キー = 期間 + 公開版。同じ版の再通知はしない)
  await notify(
    db,
    msg.shiftPublished({ storeName: period.store.name, startDate: period.startDate, endDate: period.endDate, version }),
    `shift_published:${period.id}:v${version}`,
    await userIdsOfStoreMembers(db, actor.companyId, period.storeId)
  );
  return { version };
}

/** 提出締切の設定・変更・解除(店長・担当店舗)。締切の時刻が変わると、締切前/締切後の通知は新しい時刻で改めて対象になる(一意キーに時刻を含む) */
async function setSubmitDeadlineImpl(db: Db, actor: Actor, input: { periodId: string; submitDeadline: string | null }) {
  const period = await managerPeriod(db, actor, input.periodId);
  const deadline = parseDeadline(input.submitDeadline);
  if (period.status === "published") throw new HttpError(409, "公開済みのシフトの提出締切は変更できません");
  await db.shiftPeriod.update({ where: { id: period.id }, data: { submitDeadline: deadline } });
  await auditLog(db, actor, "shift_deadline_set", "ShiftPeriod", period.id, deadline ? "set" : "cleared");
  return { periodId: period.id, submitDeadline: input.submitDeadline || null };
}

async function listChangeLogsImpl(db: Db, actor: Actor, periodId: string) {
  await managerPeriod(db, actor, periodId);
  const logs = await db.shiftChangeLog.findMany({ where: { periodId }, orderBy: { createdAt: "asc" } });
  const emp = await tenantDb(db, actor).employees.names(logs.map((l) => l.employeeId).filter((x): x is string => !!x));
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

async function listManagerStoresImpl(db: Db, actor: Actor) {
  requireRole(actor, "manager");
  const stores = await tenantDb(db, actor).stores.listByIds(actor.managedStoreIds);
  const periods = await db.shiftPeriod.findMany({
    where: { storeId: { in: stores.map((s) => s.id) } },
    orderBy: { startDate: "desc" },
  });
  const slotCounts = await tenantDb(db, actor).staffingRequirements.countsByStore(stores.map((s) => s.id));
  return stores.map((s) => ({
    id: s.id,
    name: s.name,
    requiredHeadcount: s.requiredHeadcount,
    preferenceHours: preferenceHoursFromStore(s),
    staffingSlotCount: slotCounts.get(s.id) ?? 0,
    periods: periods
      .filter((p) => p.storeId === s.id)
      .map((p) => ({ id: p.id, startDate: p.startDate, endDate: p.endDate, status: p.status, publishedVersion: p.publishedVersion, submitDeadline: p.submitDeadline?.toISOString() ?? null })),
  }));
}

// 公開入口: 呼び出し元の接続(ルート接続でもトランザクションでも)を、Actorの検証済み法人コンテキストで実行する
async function setPreferenceHoursImpl(db: Db, actor: Actor, input: { storeId: string; hours: PreferenceHours | null }) {
  assertStoreManager(actor, input.storeId);
  const { hours } = input;
  if (hours && (!isValidTime(hours.open) || !isValidTime(hours.close) || hours.open === hours.close)) {
    throw new HttpError(400, "開店時刻と閉店時刻は異なる時刻を入力してください");
  }
  const updated = await db.store.updateMany({
    where: { id: input.storeId, companyId: actor.companyId },
    data: { preferenceHoursMode: hours?.mode ?? null, preferenceHoursOpen: hours?.open ?? null, preferenceHoursClose: hours?.close ?? null },
  });
  if (!updated.count) throw new HttpError(403, "この店舗の操作を行う権限がありません");
  await auditLog(db, actor, "store_preference_hours_set", "Store", input.storeId, hours?.mode ?? "cleared");
  return { hours };
}

export const setPreferenceHours = scoped(setPreferenceHoursImpl);
export const createPeriod = scoped(createPeriodImpl);
export const listMyPeriods = scoped(listMyPeriodsImpl);
export const submitPreferences = scoped(submitPreferencesImpl);
export const getMyShifts = scoped(getMyShiftsImpl);
export const getStoreBoard = scoped(getStoreBoardImpl);
export const saveAssignment = scoped(saveAssignmentImpl);
export const deleteAssignment = scoped(deleteAssignmentImpl);
export const applyFixedShifts = scoped(applyFixedShiftsImpl);
export const publishPeriod = scoped(publishPeriodImpl);
export const setSubmitDeadline = scoped(setSubmitDeadlineImpl);
export const listChangeLogs = scoped(listChangeLogsImpl);
export const listManagerStores = scoped(listManagerStoresImpl);
