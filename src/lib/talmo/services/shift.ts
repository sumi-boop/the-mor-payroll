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
  serializeOn,
} from "../authz";
import {
  addDays,
  daysBetween,
  eachDate,
  formatJstLocal,
  isValidDate,
  isValidTime,
  parseJst,
  shiftInstants,
  weekdayOf,
} from "../time";
import { type StaffingSlot, evaluateDay } from "../staffing";
import { type PlannedBreak, plannedBreakInterval, plannedWork } from "../shiftWork";
import { tenantDb } from "../tenant";
import { readPositionStaffing } from "../shiftPositions";
import { readShiftPatterns } from "../shiftPatterns";
import { type DesignatedDays, loadDesignatedDays } from "./legalHoliday";
import { effectiveShiftTimeStep, isOnShiftTimeGrid, offGridShiftBoundary, readShiftTimeStep } from "../shiftTimeStep";
import { createHash } from "node:crypto";
import { orderByStaffIds } from "../staffOrder";
import { lockShiftPeriod, lockShiftPreferenceRules } from "../shiftDb";
import {
  MAX_PREFERENCE_BATCH, MAX_PREFERENCE_READ_DAYS, bucketRange, isShiftDate, monthEnd, monthStart, pickPeriod, periodsContaining,
} from "../shiftBuckets";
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
async function managerPeriod(db: Db, actor: Actor, periodId: string, write = false) {
  const period = await tenantDb(db, actor).shiftPeriods.get(periodId);
  if (!period || actor.role !== "manager" || !actor.managedStoreIds.includes(period.storeId)) {
    throw new HttpError(403, "この店舗の操作を行う権限がありません");
  }
  if (!write) return period;
  const current = await lockShiftPeriod(db, actor.companyId, period.id);
  if (!current) throw new HttpError(403, "この店舗の操作を行う権限がありません");
  return { ...period, ...current };
}

/** 日付から期間を引くための指定。periodId があれば従来どおりその期間、なければ「店舗+日付」で決める */
export type PeriodTarget = { periodId?: string; storeId?: string; date?: string };

type PeriodRow = { id: string; storeId: string; startDate: string; endDate: string; status: string; publishedVersion: number; shiftTimeStepMinutes?: number | null };
const PERIOD_SELECT = { id: true, storeId: true, startDate: true, endDate: true, status: true, publishedVersion: true } as const;

/** 店舗ごとの期間の新規作成を直列化する鍵(自動の月区切りの作成と、従来の期間作成の両方が使う) */
const periodCreateKey = (companyId: string, storeId: string) => `shift-period-create:${companyId}:${storeId}`;

/** 日付を含む暦月に重なる、店舗の期間(新しい期間を作る範囲の計算と、日付から期間を引くのに使う) */
function periodsAroundMonth(db: Db, companyId: string, storeId: string, date: string): Promise<PeriodRow[]> {
  return db.shiftPeriod.findMany({
    where: { companyId, storeId, startDate: { lte: monthEnd(date) }, endDate: { gte: monthStart(date) } },
    select: PERIOD_SELECT, orderBy: [{ startDate: "asc" }, { id: "asc" }],
  });
}

/**
 * 店舗の日付ごとに、使う期間を決める。含む期間があればそれ(重なる旧データは、その人の希望が既にある期間 → 開始日が新しい期間の順)。
 * create=false なら、無い日は null のまま(読み取りでは行を作らない)。
 * create=true なら、無い日だけ、店舗の鍵のもとで暦月を既存の期間と重ならない範囲に切り詰めて作る
 * (鍵を取ってから読み直すので、同時に同じ月へ書き込む別の処理が作った期間を再利用する)。呼び出し側のトランザクション内で使うこと。
 */
async function resolveDatePeriods(
  db: Db, actor: Actor, storeId: string, dates: string[], opts: { create: boolean; employeeId?: string },
): Promise<Map<string, PeriodRow | null>> {
  const months = [...new Set(dates.map((d) => d.slice(0, 7)))].sort();
  const byMonth = new Map<string, PeriodRow[]>();
  const load = async () => {
    for (const m of months) byMonth.set(m, await periodsAroundMonth(db, actor.companyId, storeId, `${m}-01`));
  };
  await load();
  const lacking = () => dates.filter((d) => periodsContaining(byMonth.get(d.slice(0, 7)) ?? [], d).length === 0);
  if (opts.create && lacking().length > 0) {
    await serializeOn(db, periodCreateKey(actor.companyId, storeId));
    await load();
    for (const date of [...new Set(lacking())].sort()) {
      const list = byMonth.get(date.slice(0, 7)) ?? [];
      if (periodsContaining(list, date).length) continue; // 同じ範囲で先に作った日
      const range = bucketRange(date, list);
      const created = await db.shiftPeriod.create({ data: { companyId: actor.companyId, storeId, ...range }, select: PERIOD_SELECT });
      await auditLog(db, actor, "shift_period_auto", "ShiftPeriod", created.id, `${range.startDate}..${range.endDate}`);
      // 作った期間は、隣の月の計算にも使う(月をまたぐ旧データがある場合)
      for (const m of months) if (created.startDate.slice(0, 7) <= m && m <= created.endDate.slice(0, 7)) byMonth.get(m)?.push(created);
    }
  }
  // 旧データで期間が重なる日: その人の希望が既にある期間を優先する(同じ日の希望が2つに分かれないように)
  const prefer = new Map<string, Set<string>>();
  const overlapped = dates.filter((d) => periodsContaining(byMonth.get(d.slice(0, 7)) ?? [], d).length > 1);
  if (opts.employeeId && overlapped.length) {
    const ids = [...new Set(overlapped.flatMap((d) => periodsContaining(byMonth.get(d.slice(0, 7)) ?? [], d).map((p) => p.id)))];
    const rows = await db.shiftPreference.findMany({
      where: { companyId: actor.companyId, employeeId: opts.employeeId, periodId: { in: ids }, date: { in: overlapped } },
      select: { periodId: true, date: true },
    });
    for (const r of rows) {
      const set = prefer.get(r.date) ?? new Set<string>();
      set.add(r.periodId);
      prefer.set(r.date, set);
    }
  }
  return new Map(dates.map((d) => [d, pickPeriod(byMonth.get(d.slice(0, 7)) ?? [], d, prefer.get(d)) ?? null]));
}

/** 店長: 期間の指定(periodId または 店舗+日付)から、担当店舗の期間を引く。write なら行ロックつき。create なら日付に期間が無いとき作る */
async function targetPeriod(db: Db, actor: Actor, target: PeriodTarget, write: boolean, create = true) {
  if (target.periodId) return managerPeriod(db, actor, target.periodId, write);
  if (!target.storeId || !target.date || !isShiftDate(target.date)) throw new HttpError(400, "店舗と日付を指定してください");
  assertStoreManager(actor, target.storeId);
  const found = (await resolveDatePeriods(db, actor, target.storeId, [target.date], { create: write && create })).get(target.date);
  if (!found) throw new HttpError(404, "シフトが見つかりません");
  return managerPeriod(db, actor, found.id, write);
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
  // 日付から自動で作る期間と同じ鍵で直列化する(同時に同じ開始日の期間を作ろうとしても、片方が先に作った期間を返す)
  await serializeOn(db, periodCreateKey(actor.companyId, input.storeId));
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
    include: { store: { select: { name: true, preferenceHoursMode: true, preferenceHoursOpen: true, preferenceHoursClose: true, shiftPatterns: true } } },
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
    patterns: readShiftPatterns(p.store.shiftPatterns),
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

type DraftPreference = { employeeId: string; date: string; kind: string; startTime: string | null; endTime: string | null; draftSuppressed: boolean };

/**
 * 勤務希望を下書きへ自動反映する。公開済みの期間では、反映先は未公開の下書き(isDraft)だけで、
 * 公開中の勤務(自動反映で作られたものを含む)は変更・削除・再公開・通知をしない。
 */
async function syncPreferenceDraft(
  db: Db, actor: Actor, period: { id: string; storeId: string; publishedVersion: number; status?: string; shiftTimeStepMinutes?: number | null }, preference: DraftPreference,
  designated: DesignatedDays | null = null,
) {
  if (preference.draftSuppressed) return false;
  const published = period.status === "published";
  const { employeeId, date, startTime, endTime } = preference;
  const key = { periodId: period.id, employeeId, date, slot: 1 };
  const where = { periodId_employeeId_date_slot: key };
  const previous = await db.shiftAssignment.findUnique({ where });
  if (previous && (!previous.fromPreference || (published && !previous.isDraft))) return false;
  // 旧データで期間が重なる日: 同じ人・同じ日の勤務が別の期間に既にあるなら、2つ目の自動下書きは作らない
  if (!previous && await db.shiftAssignment.findFirst({
    where: { companyId: actor.companyId, storeId: period.storeId, employeeId, date, periodId: { not: period.id } }, select: { id: true },
  })) return false;
  // 公開後は、店舗の刻みに合わない希望を非公開の自動下書きにしない(希望は提出内容に残る)。公開前の反映は従来どおり
  const step = published ? readShiftTimeStep(period.shiftTimeStepMinutes) : null;
  const onGrid = step === null || (!!startTime && !!endTime && isOnShiftTimeGrid(startTime, step) && isOnShiftTimeGrid(endTime, step));
  const interval = preference.kind === "work" && startTime && endTime && onGrid ? shiftInstants(date, startTime, endTime) : null;
  // 店長が指定した法定休日にかかる勤務希望は、希望として残すだけで下書きには入れない
  if (interval && designated?.hits(employeeId, interval.startAt, interval.endAt)) return false;
  if (interval && previous
    && previous.startAt.getTime() === interval.startAt.getTime()
    && previous.endAt.getTime() === interval.endAt.getTime()) return false;
  if (!interval && !previous) return false;
  // 公開中の期間: その日に公開済みの勤務(どの枠でも)があるなら、希望は表示だけにして、下書きは作らない(店長が判断する)
  if (published && !previous && await db.shiftAssignment.findFirst({
    where: { periodId: period.id, employeeId, date, isDraft: false }, select: { id: true },
  })) return false;
  if (interval && await db.shiftAssignment.findFirst({
    where: { companyId: actor.companyId, storeId: period.storeId, employeeId,
      startAt: { lt: interval.endAt }, endAt: { gt: interval.startAt }, ...(previous ? { id: { not: previous.id } } : {}) },
    select: { id: true },
  })) return false;

  const current = interval
    ? await db.shiftAssignment.upsert({
        where,
        create: { ...key, ...interval, companyId: actor.companyId, storeId: period.storeId, fromPreference: true, isDraft: published },
        update: interval,
      })
    : await db.shiftAssignment.delete({ where }).then(() => null);

  await db.shiftChangeLog.create({
    data: {
      companyId: actor.companyId, periodId: period.id, actorId: actor.userId, employeeId, date,
      action: current ? (previous ? "update" : "create") : "delete",
      beforeJson: previous ? JSON.stringify(snapshotOf(previous)) : null,
      afterJson: current ? JSON.stringify(snapshotOf(current)) : null,
      version: period.publishedVersion, reason: published ? "勤務希望の自動反映(未公開の下書き)" : "勤務希望の自動反映",
    },
  });
  return !!current;
}

/** 希望の入力検査(日付・種類・時刻)。範囲は呼び出し側が決める */
function validatePreferenceItems(items: PreferenceInput[], bounds: { start: string; end: string } | null) {
  const seen = new Set<string>();
  for (const it of items) {
    if (!isShiftDate(it.date)) throw new HttpError(400, "日付が正しくありません");
    if (bounds && (it.date < bounds.start || it.date > bounds.end)) throw new HttpError(400, "期間外の日付があります");
    if (seen.has(it.date)) throw new HttpError(400, "同じ日付が重複しています");
    seen.add(it.date);
    if (it.kind === "work" || it.kind === "standby") {
      if (!it.startTime || !it.endTime || !isValidTime(it.startTime) || !isValidTime(it.endTime) || it.startTime === it.endTime) {
        throw new HttpError(400, "勤務希望には開始・終了時刻が必要です");
      }
    } else if (it.kind !== "off") {
      throw new HttpError(400, "希望の種類が正しくありません");
    }
  }
}

/**
 * 希望勤務・休み希望の提出(同じ日の再提出は上書き。1日1件)。
 * 日付ベース(storeId): 店舗と日付だけで提出できる。日付を含む期間が無ければ、その場で暦月の期間を内部に作る(公開・通知はしない)。
 *   複数の月にまたがる提出も、1回の提出としてすべて保存されるか、すべて保存されないかのどちらか。
 * 従来(periodId): その期間の範囲内の日付だけ。
 */
async function submitPreferencesImpl(
  db: Db,
  actor: Actor,
  input: { periodId?: string; storeId?: string; items: PreferenceInput[] }
) {
  const employeeId = requireEmployeeId(actor);
  // 自分が所属・応援する店舗だけ(他店舗は存在も伏せて404)
  const storeIds = await employeeStoreIds(db, employeeId, actor.companyId);
  let legacy: Awaited<ReturnType<typeof loadPeriod>> | null = null;
  let storeId: string;
  if (input.periodId) {
    legacy = await loadPeriod(db, actor, input.periodId);
    if (!storeIds.includes(legacy.storeId)) throw new HttpError(404, "シフト期間が見つかりません");
    storeId = legacy.storeId;
  } else {
    if (!input.storeId || !storeIds.includes(input.storeId)) throw new HttpError(404, "店舗が見つかりません");
    storeId = input.storeId;
  }
  if (input.items.length === 0 || input.items.length > (legacy ? MAX_PERIOD_DAYS : MAX_PREFERENCE_BATCH)) {
    throw new HttpError(400, "提出内容が正しくありません");
  }
  validatePreferenceItems(input.items, legacy ? { start: legacy.startDate, end: legacy.endDate } : null);

  const saved = await atomic(db, async (t) => {
    // 日付ごとの期間(無ければここで作る。この処理が失敗すれば、作った期間も取り消される)
    const periodOf = legacy
      ? new Map(input.items.map((it) => [it.date, legacy as PeriodRow]))
      : await resolveDatePeriods(t, actor, storeId, input.items.map((it) => it.date), { create: true, employeeId });
    const groups = new Map<string, { period: PeriodRow; items: PreferenceInput[] }>();
    for (const it of input.items) {
      const period = periodOf.get(it.date);
      if (!period) throw new HttpError(404, "シフト期間が見つかりません");
      const group = groups.get(period.id) ?? { period, items: [] };
      group.items.push(it);
      groups.set(period.id, group);
    }
    const result: { periodId: string; count: number }[] = [];
    // 期間のロックは先にすべて ID 順に取る(複数の提出が同じ期間の組を逆順に待ち合わない)。
    // 給与入力のロック(法定休日の読み取り)は、すべての期間ロックの後に1回だけ取る。公開や営業時間の変更と同時でも、現在の店舗ルールで判定する
    const periodIds = [...groups.keys()].sort();
    const locked = new Map<string, NonNullable<Awaited<ReturnType<typeof lockShiftPreferenceRules>>>>();
    for (const periodId of periodIds) {
      const current = await lockShiftPreferenceRules(t, actor.companyId, periodId);
      if (!current) throw new HttpError(404, "シフト期間が見つかりません");
      locked.set(periodId, current);
      const hours = preferenceHoursFromStore(current);
      for (const it of groups.get(periodId)!.items) {
        if (it.kind === "off") continue;
        const error = preferenceHoursError(hours, it.startTime!, it.endTime!);
        if (error) throw new HttpError(400, error);
      }
    }
    // 下書きへ自動反映する勤務希望があるときだけ、法定休日の指定と同時にならないよう確認する(期間のロックの後・1回だけ)
    const workDates = input.items.filter((it) => it.kind === "work").map((it) => it.date).sort();
    const designated = workDates.length ? await loadDesignatedDays(t, actor.companyId, { from: workDates[0], to: workDates[workDates.length - 1] }, [employeeId]) : null;
    for (const periodId of periodIds) {
      const { period, items } = groups.get(periodId)!;
      const current = locked.get(periodId)!;
      for (const it of items) {
        const previous = it.kind === "standby" ? await t.shiftPreference.findUnique({
          where: { periodId_employeeId_date: { periodId, employeeId, date: it.date } },
          select: { kind: true, startTime: true, endTime: true },
        }) : null;
        const preference = await t.shiftPreference.upsert({
          where: { periodId_employeeId_date: { periodId, employeeId, date: it.date } },
          create: {
            companyId: actor.companyId,
            periodId,
            employeeId,
            date: it.date,
            kind: it.kind,
            startTime: it.kind !== "off" ? it.startTime : null,
            endTime: it.kind !== "off" ? it.endTime : null,
            note: it.note?.slice(0, 100) ?? null,
          },
          update: {
            kind: it.kind,
            startTime: it.kind !== "off" ? it.startTime : null,
            endTime: it.kind !== "off" ? it.endTime : null,
            note: it.note?.slice(0, 100) ?? null,
          },
        });
        if (previous?.kind === "standby" && previous.startTime === it.startTime && previous.endTime === it.endTime) continue;
        await syncPreferenceDraft(t, actor, { ...period, status: current.status, publishedVersion: current.publishedVersion, shiftTimeStepMinutes: current.shiftTimeStepMinutes }, preference, designated);
      }
      result.push({ periodId, count: items.length });
    }
    return result;
  });
  for (const { periodId, count } of saved) await auditLog(db, actor, "shift_preference_submit", "ShiftPeriod", periodId, `count=${count}`);
  return { saved: input.items.length };
}

/**
 * 従業員: 日付範囲の希望と、勤務先の設定(提出画面用)。期間の作成・選択は不要で、読み取りでは何も作らない。
 * periods は範囲にかかる既存の期間(公開済みかどうかの案内用)。希望が複数の期間に重複する旧データは、開始日が新しい期間を採用する。
 */
async function getMyPreferenceCalendarImpl(db: Db, actor: Actor, input: { from: string; to: string }) {
  const employeeId = requireEmployeeId(actor);
  if (!isShiftDate(input.from) || !isShiftDate(input.to) || input.from > input.to) throw new HttpError(400, "対象期間が正しくありません");
  if (daysBetween(input.from, input.to) + 1 > MAX_PREFERENCE_READ_DAYS) throw new HttpError(400, `対象期間は${MAX_PREFERENCE_READ_DAYS}日以内にしてください`);
  const storeIds = await employeeStoreIds(db, employeeId, actor.companyId);
  const stores = await db.store.findMany({
    where: { companyId: actor.companyId, id: { in: storeIds } }, orderBy: [{ name: "asc" }, { id: "asc" }], take: 50,
    select: { id: true, name: true, preferenceHoursMode: true, preferenceHoursOpen: true, preferenceHoursClose: true, shiftPatterns: true },
  });
  const periods = await db.shiftPeriod.findMany({
    where: { companyId: actor.companyId, storeId: { in: stores.map((s) => s.id) }, startDate: { lte: input.to }, endDate: { gte: input.from } },
    select: PERIOD_SELECT, orderBy: [{ startDate: "asc" }, { id: "asc" }],
  });
  const prefs = periods.length === 0 ? [] : await db.shiftPreference.findMany({
    where: { companyId: actor.companyId, employeeId, periodId: { in: periods.map((p) => p.id) }, date: { gte: input.from, lte: input.to } },
    orderBy: [{ date: "asc" }, { id: "asc" }],
  });
  const periodById = new Map(periods.map((p) => [p.id, p]));
  const chosen = new Map<string, (typeof prefs)[number]>();
  for (const pref of prefs) {
    const key = `${periodById.get(pref.periodId)!.storeId}|${pref.date}`;
    const held = chosen.get(key);
    if (!held || periodById.get(held.periodId)!.startDate < periodById.get(pref.periodId)!.startDate) chosen.set(key, pref);
  }
  return {
    stores: stores.map((s) => ({ id: s.id, name: s.name, preferenceHours: preferenceHoursFromStore(s), patterns: readShiftPatterns(s.shiftPatterns) })),
    periods: periods.map((p) => ({ storeId: p.storeId, startDate: p.startDate, endDate: p.endDate, status: p.status })),
    preferences: [...chosen.values()].map((x) => ({ storeId: periodById.get(x.periodId)!.storeId, date: x.date, kind: x.kind, startTime: x.startTime, endTime: x.endTime, note: x.note })),
  };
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
      isDraft: false,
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

type AssignmentSpan = { id: string; employeeId: string; startAt: Date; endAt: Date };

async function overlappingOtherStoreShifts(
  db: Db, actor: Actor, storeId: string, assignments: AssignmentSpan[], publishedOnly = false,
) {
  if (assignments.length === 0) return [];
  const first = new Date(Math.min(...assignments.map((a) => a.startAt.getTime())));
  const last = new Date(Math.max(...assignments.map((a) => a.endAt.getTime())));
  const nearby = await db.shiftAssignment.findMany({
    where: {
      companyId: actor.companyId, storeId: { not: storeId },
      employeeId: { in: [...new Set(assignments.map((a) => a.employeeId))] },
      startAt: { lt: last }, endAt: { gt: first },
      ...(publishedOnly ? { period: { status: "published" }, isDraft: false } : {}),
    },
    select: { employeeId: true, startAt: true, endAt: true },
  });
  const byEmployee = new Map<string, typeof nearby>();
  for (const shift of nearby) {
    const matches = byEmployee.get(shift.employeeId);
    if (matches) matches.push(shift);
    else byEmployee.set(shift.employeeId, [shift]);
  }

  const conflicts = [];
  for (const shift of assignments) {
    for (const other of byEmployee.get(shift.employeeId) ?? []) {
      if (other.startAt >= shift.endAt || shift.startAt >= other.endAt) continue;
      conflicts.push({
        shiftId: shift.id,
        startAt: new Date(Math.max(shift.startAt.getTime(), other.startAt.getTime())),
        endAt: new Date(Math.min(shift.endAt.getTime(), other.endAt.getTime())),
      });
    }
  }
  return conflicts;
}

async function assertNoPublishedStoreConflict(db: Db, actor: Actor, storeId: string, assignments: AssignmentSpan[]) {
  // 店舗が異なっても同時公開できるため、法人内の公開変更を直列化してから確認する。
  await serializeOn(db, `shift-publish:${actor.companyId}`);
  if ((await overlappingOtherStoreShifts(db, actor, storeId, assignments, true)).length) {
    throw new HttpError(409, "他店舗の公開済みシフトと勤務時間が重なっています。重複を解消してから公開してください");
  }
  if (assignments.length === 0) return;
  const ordered = [...assignments].sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
  const lastByEmployee = new Map<string, Date>();
  for (const row of ordered) {
    const lastEnd = lastByEmployee.get(row.employeeId);
    if (lastEnd && lastEnd > row.startAt) throw new HttpError(409, "同じスタッフの勤務枠が重なっています");
    lastByEmployee.set(row.employeeId, row.endAt);
  }
  const outside = await db.shiftAssignment.findMany({
    where: {
      companyId: actor.companyId, storeId, period: { status: "published" }, isDraft: false,
      id: { notIn: ordered.map((a) => a.id) }, employeeId: { in: [...lastByEmployee.keys()] },
      startAt: { lt: new Date(Math.max(...Array.from(lastByEmployee.values(), (end) => end.getTime()))) },
      endAt: { gt: ordered[0].startAt },
    },
    select: { employeeId: true, startAt: true, endAt: true },
  });
  if (outside.some((row) => ordered.some((shift) => row.employeeId === shift.employeeId && row.startAt < shift.endAt && shift.startAt < row.endAt))) {
    throw new HttpError(409, "同じ店舗の公開済みシフトと勤務時間が重なっています");
  }
}

/** 店長: 希望・割当・固定勤務・必要人数を1画面分まとめて返す(従来: 期間ID指定) */
async function getStoreBoardImpl(db: Db, actor: Actor, periodId: string) {
  return buildBoard(db, actor, await managerPeriod(db, actor, periodId));
}

/**
 * 店長: 店舗と日付からシフト表を開く。その日を含む期間があればその期間、無ければ「作成される範囲」の空のシフト表を返す
 * (読み取りでは期間を作らない。period.id が空なら未作成。最初の保存・公開で作られる)。
 */
async function getStoreBoardForDateImpl(db: Db, actor: Actor, input: { storeId: string; date: string; periodId?: string }) {
  assertStoreManager(actor, input.storeId);
  if (!isShiftDate(input.date)) throw new HttpError(400, "日付が正しくありません");
  const found = (await resolveDatePeriods(db, actor, input.storeId, [input.date], { create: false })).get(input.date);
  if (found) {
    // 旧データで期間が重なる日: 既定は開始日が新しい期間。periodId を指定すると、その日を含む別の期間(元の期間)を開ける
    const around = await periodsAroundMonth(db, actor.companyId, input.storeId, input.date);
    const overlapping = periodsContaining(around, input.date);
    const chosen = input.periodId ? overlapping.find((p) => p.id === input.periodId) : undefined;
    if (input.periodId && !chosen) throw new HttpError(404, "シフトが見つかりません");
    const board = await buildBoard(db, actor, await managerPeriod(db, actor, (chosen ?? found).id));
    return { ...board, overlapping: overlapping.length > 1 ? overlapping.map((p) => ({ id: p.id, startDate: p.startDate, endDate: p.endDate })) : [] };
  }
  const store = await tenantDb(db, actor).stores.get(input.storeId);
  if (!store) throw new HttpError(403, "この店舗の操作を行う権限がありません");
  const range = bucketRange(input.date, await periodsAroundMonth(db, actor.companyId, input.storeId, input.date));
  return buildBoard(db, actor, { id: "", storeId: input.storeId, ...range, status: "draft", publishedVersion: 0, store });
}

async function buildBoard(
  db: Db, actor: Actor,
  period: { id: string; storeId: string; startDate: string; endDate: string; status: string; publishedVersion: number; store: NonNullable<Awaited<ReturnType<ReturnType<typeof tenantDb>["stores"]["get"]>>> },
) {
  const periodId = period.id;
  const members = orderByStaffIds(await db.employeeStore.findMany({
    where: { storeId: period.storeId },
    include: { employee: { select: { id: true, name: true } } },
    orderBy: { id: "asc" },
  }), period.store.staffOrder, (m) => m.employeeId);
  const memberIds = members.map((m) => m.employeeId);
  // 1つのトランザクション(=1接続)の中なので、問い合わせは直列に実行する(並列だとpgが非推奨警告を出し、pg 9で失敗する)
  // 未作成の期間(periodId が空)には、希望も勤務もまだ無い
  const prefs = periodId ? await db.shiftPreference.findMany({ where: { periodId, companyId: actor.companyId } }) : [];
  const assignments = periodId ? await db.shiftAssignment.findMany({ where: { periodId, companyId: actor.companyId }, orderBy: [{ date: "asc" }, { startAt: "asc" }] }) : [];
  const fixed = await db.fixedShift.findMany({ where: { storeId: period.storeId, companyId: actor.companyId, employeeId: { in: memberIds } } });
  const staffingRows = await tenantDb(db, actor).staffingRequirements.listByStore(period.storeId);
  const slots: StaffingSlot[] = staffingRows.map((r) => ({ weekday: r.weekday, startTime: r.startTime, endTime: r.endTime, headcount: r.headcount }));
  // 前日から続く日またぎの勤務も数えるため、期間の前日から。同じ従業員・同じ日が(別の期間に)重複しても1人と数える
  const nearby = await db.shiftAssignment.findMany({
    where: { storeId: period.storeId, companyId: actor.companyId, date: { gte: addDays(period.startDate, -1), lte: period.endDate } },
    select: { employeeId: true, date: true, slot: true, startAt: true, endAt: true, plannedBreakMinutes: true, plannedBreakStartTime: true, position: true },
    orderBy: [{ period: { startDate: "asc" } }, { id: "asc" }],
  });
  const staffing = coverageByDay(period, slots, nearby, assignments);
  const positions = readPositionStaffing(period.store.positionStaffing);
  const positionsByDay = positions.filter((p) => p.slots.length > 0).map(({ name, slots: positionSlots }) => ({
    name,
    days: coverageByDay(period, positionSlots, nearby.filter((row) => row.position === name),
      assignments.filter((row) => row.position === name)).days.filter((day) => day.required > 0),
  }));
  const conflicts = await overlappingOtherStoreShifts(db, actor, period.storeId, assignments);
  return {
    period: { id: period.id, storeId: period.storeId, storeName: period.store.name, startDate: period.startDate, endDate: period.endDate, status: period.status, publishedVersion: period.publishedVersion },
    created: !!period.id,
    patterns: readShiftPatterns(period.store.shiftPatterns),
    shiftTimeStepMinutes: effectiveShiftTimeStep(period.store.shiftTimeStepMinutes),
    positions: positions.map((p) => p.name),
    positionsByDay,
    planningCost: buildPlanningCost(period.store, assignments),
    conflicts,
    members: members.map((m) => ({ employeeId: m.employeeId, name: m.employee.name, kind: m.kind })),
    staffOrderVersion: period.store.staffOrderVersion,
    preferences: prefs.map((p) => ({ employeeId: p.employeeId, date: p.date, kind: p.kind, startTime: p.startTime, endTime: p.endTime, note: p.note })),
    fixedShifts: fixed.map((f) => ({ employeeId: f.employeeId, weekday: f.weekday, startTime: f.startTime, endTime: f.endTime })),
    draftRevision: period.status === "published" ? draftRevisionOf(assignments.filter((a) => a.isDraft)) : null,
    assignments: assignments.map((a) => ({ id: a.id, fromPreference: a.fromPreference, isDraft: a.isDraft, ...snapshotOf(a) })),
    ...staffing,
  };
}

/** 未公開の下書き一式の版(ID・更新時刻・内容から決まる識別子)。件数が同じでも差し替え・編集で変わる。勤務の内容そのものは返さない */
export function draftRevisionOf(drafts: { id: string; updatedAt: Date; employeeId: string; date: string; slot: number; startAt: Date; endAt: Date; position: string | null; plannedBreakMinutes: number | null; plannedBreakStartTime: string | null }[]) {
  const lines = drafts.map((d) => [d.id, d.updatedAt.getTime(), d.employeeId, d.date, d.slot, d.startAt.getTime(), d.endAt.getTime(), d.position ?? "", d.plannedBreakMinutes ?? "", d.plannedBreakStartTime ?? ""].join("|")).sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 32);
}

function buildPlanningCost(
  store: { planningHourlyRate: number | null; planningDailyBudget: number | null },
  shifts: CoverageAssignment[],
) {
  if (store.planningHourlyRate == null) return null;
  const totals = new Map<string, { minutes: number; unknownBreaks: number }>();
  for (const shift of shifts) {
    const current = totals.get(shift.date) ?? { minutes: 0, unknownBreaks: 0 };
    const duration = Math.round((shift.endAt.getTime() - shift.startAt.getTime()) / 60_000);
    current.minutes += Math.max(0, duration - (shift.plannedBreakMinutes ?? 0));
    if (shift.plannedBreakMinutes === null) current.unknownBreaks++;
    totals.set(shift.date, current);
  }
  const rate = store.planningHourlyRate;
  const days = Array.from(totals, ([date, total]) => ({
    date, minutes: total.minutes, amount: Math.round(total.minutes * rate / 60), unknownBreaks: total.unknownBreaks,
  }));
  return { hourlyRate: rate, dailyBudget: store.planningDailyBudget, days };
}

type CoverageAssignment = PlannedBreak & { employeeId: string; date: string; slot: number; startAt: Date; endAt: Date };

/**
 * 日ごとの必要人数と配置人数の比較。
 * - 曜日・時間帯の設定がある店舗: その日の時間軸で区間ごとに比べる(複数の時間帯・日またぎの勤務の重なりを区間単位で数える)。
 * - 設定が1件も無く、旧・店舗単位の人数(requiredHeadcount)だけがある店舗: 従来どおり日ごとの人数で比べる(移行互換)。
 * - どちらも無い店舗: 必要人数なし(不足は出さない)。
 */
function coverageByDay(
  period: { startDate: string; endDate: string; store: { requiredHeadcount: number } },
  slots: StaffingSlot[],
  nearby: CoverageAssignment[],
  assignments: CoverageAssignment[]
) {
  const dates = eachDate(period.startDate, period.endDate);
  if (slots.length === 0) {
    const legacy = period.store.requiredHeadcount;
    return {
      staffingBasis: legacy > 0 ? ("legacy_store" as const) : ("none" as const),
      days: dates.map((date) => {
        const assigned = new Set(assignments.filter((a) => a.date === date).map((a) => a.employeeId)).size;
        const required = legacy;
        return { date, weekday: weekdayOf(date), assigned, required, shortage: Math.max(0, required - assigned), gaps: [], segments: [] };
      }),
    };
  }
  const unique = new Map([...nearby, ...assignments].map((a) => [`${a.employeeId}|${a.date}|${a.slot}`, a]));
  const shifts = [...unique.values()].map((a) => ({ ...a, pause: plannedBreakInterval(a.startAt, a.endAt, a) }));
  const days = dates.map((date) => {
    const dayStart = parseJst(date, "00:00").getTime();
    const minute = (instant: Date) => Math.round((instant.getTime() - dayStart) / 60000);
    let unplacedBreaks = 0;
    const works = shifts.flatMap((a) => {
      const start = minute(a.startAt);
      const end = minute(a.endAt);
      if (end <= 0 || start >= 24 * 60) return [];
      if (!a.pause) {
        if ((a.plannedBreakMinutes ?? 0) > 0) unplacedBreaks++;
        return [{ key: a.employeeId, start, end }];
      }
      return [{ key: a.employeeId, start, end: minute(a.pause.start) }, { key: a.employeeId, start: minute(a.pause.end), end }];
    });
    const c = evaluateDay(date, slots, weekdayOf(date), works);
    return { date, weekday: weekdayOf(date), assigned: c.assigned, required: c.required, shortage: c.shortage, gaps: c.gaps, segments: c.segments, unplacedBreaks };
  });
  return { staffingBasis: "weekday_time" as const, days };
}

function snapshotOf(a: PlannedBreak & { employeeId: string; date: string; startAt: Date; endAt: Date; position: string | null; slot: number }) {
  return {
    employeeId: a.employeeId, date: a.date, slot: a.slot, startAt: a.startAt.toISOString(), endAt: a.endAt.toISOString(),
    plannedBreakMinutes: a.plannedBreakMinutes, plannedBreakStartTime: a.plannedBreakStartTime, position: a.position,
  };
}

async function publishSnapshot(db: Db, companyId: string, periodId: string, actorId: string): Promise<number> {
  // 公開版に入れるのは確定した勤務だけ。未公開の下書き(isDraft)は版にも含めない
  const rows = await db.shiftAssignment.findMany({ where: { periodId, isDraft: false }, orderBy: [{ date: "asc" }, { startAt: "asc" }] });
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

const MAX_REASON_LENGTH = 200;

/** 変更理由は任意。前後の空白を除き、空なら null(履歴・通知・版の記録は理由の有無によらず行う) */
function normalizeReason(raw: string | undefined): string | null {
  const reason = raw?.trim() || null;
  if (reason && reason.length > MAX_REASON_LENGTH) throw new HttpError(400, `変更理由は${MAX_REASON_LENGTH}文字以内にしてください`);
  return reason;
}

/**
 * シフトの追加・変更。公開後の変更は履歴に残し、新しい版として再公開する。
 * 公開済みの期間で draft=true を送ると、新しい枠を「未公開の下書き」として保存する(公開・通知・版の更新をしない)。
 * 既に未公開の下書きの枠は、draft=false を明示したときだけ確定して公開する。省略すると下書きのまま更新する。
 * 公開中の勤務を下書きへ戻すことはできない(draft=true は409)。
 */
async function saveAssignmentImpl(
  db: Db,
  actor: Actor,
  input: { periodId?: string; storeId?: string; employeeId: string; date: string; startTime: string; endTime: string; reason?: string; position?: string | null; slot?: number; addSlot?: boolean; draft?: boolean; expectedDraft?: boolean } & Partial<PlannedBreak>
) {
  if (!isValidDate(input.date)) throw new HttpError(400, "期間外の日付です");
  if (!isValidTime(input.startTime) || !isValidTime(input.endTime)) throw new HttpError(400, "時刻が正しくありません");
  // periodId を送る従来の呼び出しはその期間の範囲内だけ。店舗+日付なら、その日を含む期間(無ければ作る)に保存する
  const period = await targetPeriod(db, actor, { periodId: input.periodId, storeId: input.storeId, date: input.date }, true);
  if (input.date < period.startDate || input.date > period.endDate) {
    throw new HttpError(400, "期間外の日付です");
  }
  await assertEmployeeInStore(db, actor.companyId, input.employeeId, period.storeId);
  const published = period.status === "published";
  const reason = normalizeReason(input.reason);

  const { startAt, endAt } = shiftInstants(input.date, input.startTime, input.endTime);
  return atomic(db, async (t) => {
    const current = await t.shiftAssignment.findMany({
      where: { periodId: period.id, employeeId: input.employeeId, date: input.date },
      orderBy: { slot: "asc" },
    });
    const slot = input.addSlot
      ? Array.from({ length: 24 }, (_, i) => i + 1).find((index) => !current.some((row) => row.slot === index))
      : input.slot ?? 1;
    if (!slot) throw new HttpError(409, "その日の勤務枠が上限に達しています");
    const before = current.find((row) => row.slot === slot);
    if (input.slot !== undefined && !before && !input.addSlot) throw new HttpError(409, "勤務が変更されました。シフト表を読み直してください");
    // 店舗が刻みを設定しているときだけ、新しく選んだ開始・終了を刻みに合わせる。変更していない既存の端は、刻み外でもそのまま保存できる。
    const offGrid = offGridShiftBoundary(period.store.shiftTimeStepMinutes, input, before && {
      startTime: formatJstLocal(before.startAt).slice(11), endTime: formatJstLocal(before.endAt).slice(11),
    });
    if (offGrid) throw new HttpError(400, `${offGrid === "start" ? "開始" : "終了"}は${period.store.shiftTimeStepMinutes}分刻みの時刻にしてください`);
    // 公開済みの期間: 下書きのまま保存するか(asDraft)、公開する(確定する)か。公開済みの勤務は下書きへ戻せない
    if (published && before && !before.isDraft && input.draft === true) throw new HttpError(409, "公開中の勤務は下書きに戻せません");
    // 画面が見ていた状態(下書きか公開中か)と違えば、公開中の勤務を下書き用の操作で書き換えないよう失敗させる
    if (published && input.expectedDraft !== undefined && (!before || before.isDraft !== input.expectedDraft)) {
      throw new HttpError(409, "勤務が変更されました。シフト表を読み直してください");
    }
    // 公開済みの期間の新しい枠・下書きの枠は、draft=false を明示したときだけ公開する(省略は非公開の下書き)
    const asDraft = published && !(before && !before.isDraft) && input.draft !== false;
    const publicNow = published && !asDraft;
    const overlap = await t.shiftAssignment.findFirst({
      where: {
        companyId: actor.companyId, storeId: period.storeId, employeeId: input.employeeId,
        startAt: { lt: endAt }, endAt: { gt: startAt }, ...(before ? { id: { not: before.id } } : {}),
        // 公開する保存は、無関係な未公開の下書きに妨げられない(確定時に公開中の勤務どうしだけで確認する)
        ...(publicNow ? { isDraft: false, period: { status: "published" } } : {}),
      },
      select: { id: true },
    });
    if (overlap) throw new HttpError(409, "同じスタッフの勤務時間が重なっています");
    // 項目を送らない従来のクライアントは既存値を保持する。明示的な null は未設定に戻す。
    const plannedBreakMinutes = input.plannedBreakMinutes === undefined ? before?.plannedBreakMinutes ?? null : input.plannedBreakMinutes;
    const plannedBreakStartTime = plannedBreakMinutes ? (input.plannedBreakStartTime === undefined ? before?.plannedBreakStartTime ?? null : input.plannedBreakStartTime) : null;
    const plan = { plannedBreakMinutes, plannedBreakStartTime };
    if ((input.plannedBreakStartTime && !plannedBreakMinutes) || (plannedBreakMinutes !== null && !plannedWork(startAt, endAt, plan))) {
      throw new HttpError(400, "休憩は勤務の途中に収まる分数と開始時刻を入力してください");
    }
    const position = input.position === undefined ? before?.position ?? null : input.position;
    if (position && position !== before?.position && !readPositionStaffing(period.store.positionStaffing).some((p) => p.name === position)) {
      throw new HttpError(400, "店舗に設定されている持ち場を選んでください");
    }
    if (publicNow) {
      await assertNoPublishedStoreConflict(t, actor, period.storeId, [{
        id: before?.id ?? "", employeeId: input.employeeId, startAt, endAt,
      }]);
    }
    const saved = await t.shiftAssignment.upsert({
      where: { periodId_employeeId_date_slot: { periodId: period.id, employeeId: input.employeeId, date: input.date, slot } },
      create: { companyId: actor.companyId, periodId: period.id, storeId: period.storeId, employeeId: input.employeeId, date: input.date, slot, startAt, endAt, position, isDraft: asDraft, ...plan },
      update: { startAt, endAt, position, isDraft: asDraft, ...plan, fromPreference: false },
    });
    let version = period.publishedVersion;
    if (publicNow) version = await publishSnapshot(t, actor.companyId, period.id, actor.userId);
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
        reason: asDraft ? `未公開の下書き${reason ? `: ${reason}` : ""}` : reason,
      },
    });
    // 公開後の変更は、対象の従業員へ通知(一意キー = 期間 + 公開版 + 従業員)。未公開の下書きは通知しない
    if (publicNow) {
      await notify(db, msg.shiftChanged({ storeName: period.store.name, date: input.date }), `shift_changed:${period.id}:v${version}:${input.employeeId}`, await userIdsOfEmployees(db, actor.companyId, [input.employeeId]));
    }
    return { id: saved.id, version, draft: asDraft };
  });
}

async function deleteAssignmentImpl(db: Db, actor: Actor, input: { periodId?: string; storeId?: string; employeeId: string; date: string; reason?: string; slot?: number; expectedDraft?: boolean }) {
  const period = await targetPeriod(db, actor, { periodId: input.periodId, storeId: input.storeId, date: input.date }, true, false);
  const published = period.status === "published";
  const reason = normalizeReason(input.reason);
  return atomic(db, async (t) => {
    const before = await t.shiftAssignment.findUnique({
      where: { periodId_employeeId_date_slot: { periodId: period.id, employeeId: input.employeeId, date: input.date, slot: input.slot ?? 1 } },
    });
    if (!before) throw new HttpError(404, "シフトが見つかりません");
    if (published && input.expectedDraft !== undefined && before.isDraft !== input.expectedDraft) {
      throw new HttpError(409, "勤務が変更されました。シフト表を読み直してください");
    }
    await t.shiftAssignment.delete({ where: { id: before.id } });
    // 未公開の下書きの削除は、公開済みの勤務には影響しない(再公開・通知・版の更新をしない)
    const publicNow = published && !before.isDraft;
    if ((!published || before.isDraft) && before.slot === 1) {
      await t.shiftPreference.updateMany({
        where: { companyId: actor.companyId, periodId: period.id, employeeId: input.employeeId, date: input.date },
        data: { draftSuppressed: true },
      });
    }
    let version = period.publishedVersion;
    if (publicNow) version = await publishSnapshot(t, actor.companyId, period.id, actor.userId);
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
        reason: published && before.isDraft ? `未公開の下書き${reason ? `: ${reason}` : ""}` : reason,
      },
    });
    if (publicNow) {
      await notify(db, msg.shiftChanged({ storeName: period.store.name, date: input.date }), `shift_changed:${period.id}:v${version}:${input.employeeId}`, await userIdsOfEmployees(db, actor.companyId, [input.employeeId]));
    }
    return { version };
  });
}

/** 固定勤務をシフト案に反映(休み希望の日・既にシフトがある日は飛ばす) */
async function applyFixedShiftsImpl(db: Db, actor: Actor, input: PeriodTarget) {
  const period = await targetPeriod(db, actor, input, true);
  if (period.status === "published") throw new HttpError(409, "公開済みのため一括反映できません");
  const fixed = await db.fixedShift.findMany({ where: { storeId: period.storeId, companyId: actor.companyId } });
  const prefs = await db.shiftPreference.findMany({ where: { periodId: period.id, companyId: actor.companyId, OR: [{ kind: { in: ["off", "standby"] } }, { draftSuppressed: true }] } });
  const existing = await db.shiftAssignment.findMany({ where: { periodId: period.id, companyId: actor.companyId } });
  const off = new Set(prefs.map((p) => `${p.employeeId}|${p.date}`));
  const have = new Set(existing.map((a) => `${a.employeeId}|${a.date}`));
  const designated = await loadDesignatedDays(db, actor.companyId, { from: period.startDate, to: period.endDate }, [...new Set(fixed.map((f) => f.employeeId))]);
  let created = 0;
  for (const date of eachDate(period.startDate, period.endDate)) {
    for (const f of fixed.filter((x) => x.weekday === weekdayOf(date))) {
      const key = `${f.employeeId}|${date}`;
      if (off.has(key) || have.has(key)) continue;
      const { startAt, endAt } = shiftInstants(date, f.startTime, f.endTime);
      if (designated.hits(f.employeeId, startAt, endAt)) continue;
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

async function reflectExistingPreferencesImpl(db: Db, actor: Actor, input: PeriodTarget) {
  // 期間がまだ無い日には、反映する希望も無い(作らずに0件で返す)
  if (!input.periodId && input.storeId && input.date && isShiftDate(input.date)) {
    assertStoreManager(actor, input.storeId);
    if (!(await resolveDatePeriods(db, actor, input.storeId, [input.date], { create: false })).get(input.date)) return { saved: 0 };
  }
  const period = await targetPeriod(db, actor, input, true, false);
  if (period.status === "published") throw new HttpError(409, "公開済みのため希望を一括反映できません");
  const prefs = await db.shiftPreference.findMany({
    where: { periodId: period.id, companyId: actor.companyId, kind: "work", draftSuppressed: false },
  });
  const allowed = new Set((await db.employeeStore.findMany({
    where: { storeId: period.storeId, companyId: actor.companyId }, select: { employeeId: true },
  })).map((m) => m.employeeId));
  const designated = await loadDesignatedDays(db, actor.companyId, { from: period.startDate, to: period.endDate }, [...allowed]);
  let saved = 0;
  for (const pref of prefs) {
    if (allowed.has(pref.employeeId) && await syncPreferenceDraft(db, actor, period, pref, designated)) saved++;
  }
  await auditLog(db, actor, "shift_preferences_reflected", "ShiftPeriod", period.id, `count=${saved}`);
  return { saved };
}

async function fillStaffingGapsImpl(db: Db, actor: Actor, input: PeriodTarget & { date: string }) {
  const { date } = input;
  const period = await targetPeriod(db, actor, input, true);
  if (period.status === "published") throw new HttpError(409, "公開済みのため不足枠を割り当てられません");
  if (!isValidDate(date) || date < period.startDate || date > period.endDate) throw new HttpError(400, "期間外の日付です");
  const midnight = parseJst(date, "00:00").getTime();
  const minute = (at: Date) => (at.getTime() - midnight) / 60_000;
  const instant = (value: number) => new Date(midnight + value * 60_000);
  const slots = await tenantDb(db, actor).staffingRequirements.listByStore(period.storeId);
  if (!slots.length) throw new HttpError(400, "店舗の曜日・時間帯別の必要人数を設定してください");
  await serializeOn(db, `shift-publish:${actor.companyId}`);
  const members = await db.employeeStore.findMany({
    where: { companyId: actor.companyId, storeId: period.storeId, employee: { status: "active" } }, select: { employeeId: true },
  });
  const preferences = await db.shiftPreference.findMany({
    where: {
      companyId: actor.companyId, periodId: period.id, date, kind: "standby", draftSuppressed: false,
      employeeId: { in: members.map((m) => m.employeeId) },
    },
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
  });
  const sameDay = { startAt: { lt: instant(1440) }, endAt: { gt: instant(0) } };
  const nearby = await db.shiftAssignment.findMany({ where: { companyId: actor.companyId, storeId: period.storeId, ...sameDay } });
  const busy = await db.shiftAssignment.findMany({
    where: { companyId: actor.companyId, employeeId: { in: preferences.map((p) => p.employeeId) }, ...sameDay },
    select: { employeeId: true, startAt: true, endAt: true },
  });
  // 指定された法定休日の暦日(日またぎの翌日も)は、その人の勤務できない時間として扱う
  const designated = await loadDesignatedDays(db, actor.companyId, { from: date, to: date }, preferences.map((p) => p.employeeId));
  for (const { employeeId } of preferences) {
    for (const d of [date, addDays(date, 1)]) {
      if (designated.has(employeeId, d)) busy.push({ employeeId, startAt: parseJst(d, "00:00"), endAt: parseJst(addDays(d, 1), "00:00") });
    }
  }
  const hours = preferenceHoursFromStore(period.store);
  let available = preferences.flatMap(({ employeeId, startTime, endTime }) => {
    if (!startTime || !endTime || preferenceHoursError(hours, startTime, endTime)) return [];
    if (nearby.some((a) => a.employeeId === employeeId && a.date === date)) return [];
    const times = shiftInstants(date, startTime, endTime);
    let windows = [{ start: minute(times.startAt), end: minute(times.endAt) }];
    for (const shift of busy.filter((a) => a.employeeId === employeeId)) {
      const start = minute(shift.startAt);
      const end = minute(shift.endAt);
      windows = windows.flatMap((w) => end <= w.start || start >= w.end ? [w] : [
        { start: w.start, end: Math.min(w.end, start) }, { start: Math.max(w.start, end), end: w.end },
      ].filter((piece) => piece.end > piece.start));
    }
    if (hours?.mode === "fixed") windows = windows.filter((w) => w.start === minute(times.startAt) && w.end === minute(times.endAt));
    return [{ employeeId, windows }];
  });

  const added: CoverageAssignment[] = [];
  const day = () => coverageByDay({ ...period, startDate: date, endDate: date }, slots, nearby, added).days[0];
  while (available.length) {
    const blocks: { start: number; end: number }[] = [];
    for (const gap of day().gaps) {
      const last = blocks.at(-1);
      if (last?.end === gap.start) last.end = gap.end;
      else blocks.push({ start: gap.start, end: gap.end });
    }
    const options = available.flatMap(({ employeeId, windows }) => windows.flatMap((window) => blocks.map((gap) => {
      const start = Math.max(gap.start, window.start);
      const end = Math.min(gap.end, window.end, start + 360);
      return { employeeId, start, end, unchanged: start === window.start && end === window.end };
    }))).filter((choice) => choice.end - choice.start >= 30 && (hours?.mode !== "fixed" || choice.unchanged));
    options.sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start);
    const choice = options[0];
    if (!choice) break;
    const shift = await db.shiftAssignment.create({ data: {
      companyId: actor.companyId, periodId: period.id, storeId: period.storeId, employeeId: choice.employeeId,
      date, startAt: instant(choice.start), endAt: instant(choice.end), plannedBreakMinutes: 0, fromPreference: true,
    } });
    added.push(shift);
    await db.shiftChangeLog.create({ data: {
      companyId: actor.companyId, periodId: period.id, actorId: actor.userId, employeeId: shift.employeeId, date,
      action: "create", afterJson: JSON.stringify(snapshotOf(shift)), version: period.publishedVersion, reason: "不足枠への自動割当",
    } });
    available = available.filter((p) => p.employeeId !== shift.employeeId);
  }
  await auditLog(db, actor, "shift_staffing_filled", "ShiftPeriod", period.id, `date=${date},count=${added.length}`);
  return { created: added.length, remaining: day().gaps };
}

async function copyPreviousWeekImpl(db: Db, actor: Actor, input: PeriodTarget & { date: string }) {
  const period = await targetPeriod(db, actor, input, true);
  if (period.status === "published") throw new HttpError(409, "公開済みのため前週のシフトをコピーできません");
  if (!isValidDate(input.date) || input.date < period.startDate || input.date > period.endDate) {
    throw new HttpError(400, "期間外の日付です");
  }
  const weekStart = addDays(input.date, -weekdayOf(input.date));
  const start = weekStart > period.startDate ? weekStart : period.startDate;
  const weekEnd = addDays(weekStart, 6);
  const end = weekEnd < period.endDate ? weekEnd : period.endDate;
  const identity = (employeeId: string, date: string) => JSON.stringify([employeeId, date]);

  const existing = await db.shiftAssignment.findMany({
    where: { periodId: period.id, date: { gte: start, lte: end } }, select: { employeeId: true, date: true },
  });
  const blocked = await db.shiftPreference.findMany({
    where: { periodId: period.id, date: { gte: start, lte: end }, OR: [{ kind: { in: ["off", "standby"] } }, { draftSuppressed: true }] },
    select: { employeeId: true, date: true },
  });
  const unavailable = new Set([...existing, ...blocked].map((entry) => identity(entry.employeeId, entry.date)));
  const members = new Set((await db.employeeStore.findMany({
    where: { storeId: period.storeId, companyId: actor.companyId }, select: { employeeId: true },
  })).map((m) => m.employeeId));
  const source = await db.shiftAssignment.findMany({
    where: { storeId: period.storeId, companyId: actor.companyId, date: { gte: addDays(start, -7), lte: addDays(end, -7) } },
    orderBy: [{ period: { startDate: "desc" } }, { id: "asc" }],
  });
  const weekMillis = 7 * 24 * 60 * 60 * 1000;
  const designated = await loadDesignatedDays(db, actor.companyId, { from: start, to: addDays(end, 1) }, [...new Set(source.map((s) => s.employeeId))]);
  const rows = [];
  const copied = new Set<string>();
  for (const shift of source) {
    const date = addDays(shift.date, 7);
    const key = identity(shift.employeeId, date);
    if (!members.has(shift.employeeId) || unavailable.has(key)) continue;
    if (designated.hits(shift.employeeId, new Date(shift.startAt.getTime() + 7 * 86_400_000), new Date(shift.endAt.getTime() + 7 * 86_400_000))) continue;
    const slotKey = JSON.stringify([key, shift.slot]);
    if (copied.has(slotKey)) continue;
    copied.add(slotKey);
    rows.push({
      companyId: actor.companyId, storeId: period.storeId, periodId: period.id,
      employeeId: shift.employeeId, date, slot: shift.slot,
      startAt: new Date(shift.startAt.getTime() + weekMillis), endAt: new Date(shift.endAt.getTime() + weekMillis),
      plannedBreakMinutes: shift.plannedBreakMinutes, plannedBreakStartTime: shift.plannedBreakStartTime, position: shift.position,
    });
  }
  if (rows.length) await db.shiftAssignment.createMany({ data: rows });
  await auditLog(db, actor, "shift_week_copied", "ShiftPeriod", period.id, `count=${rows.length}`);
  return { created: rows.length };
}

/**
 * 期間の公開・再公開。公開するのは確定した勤務だけで、未公開の下書き(isDraft)は含めない
 * (下書きを公開するのは confirmDrafts の明示的な確定だけ)。最初の公開では、期間の状態が公開前なので全勤務が対象。
 */
async function publishPeriodImpl(db: Db, actor: Actor, input: PeriodTarget) {
  // まだ作られていない空のシフト表(日付だけの指定で期間が無い)は公開しない。公開のために期間を作ることもしない
  if (!input.periodId && !(await targetPeriod(db, actor, input, false, false).then(() => true, (e) => (e instanceof HttpError && e.status === 404 ? false : Promise.reject(e))))) {
    throw new HttpError(400, "公開するシフトがありません。先にシフトを入力してください");
  }
  const period = await targetPeriod(db, actor, input, true);
  let pendingDrafts = 0;
  const version = await atomic(db, async (t) => {
    const assignments = await t.shiftAssignment.findMany({
      where: { companyId: actor.companyId, periodId: period.id, isDraft: false }, select: { id: true, employeeId: true, startAt: true, endAt: true },
    });
    pendingDrafts = await t.shiftAssignment.count({ where: { companyId: actor.companyId, periodId: period.id, isDraft: true } });
    await assertNoPublishedStoreConflict(t, actor, period.storeId, assignments);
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
  return { version, pendingDrafts };
}

/**
 * 公開済みの期間の未公開の下書きを、まとめて確定して公開する(明示的な操作)。
 * expectedCount を送ると、画面で確認した件数と今の件数が違うときは409(確認後に下書きが増減した場合に、見ていないものを公開しない)。
 * 確定は公開中の勤務との重複を確認し、新しい公開版・履歴・対象の従業員への通知を残す。
 */
async function confirmDraftsImpl(db: Db, actor: Actor, input: PeriodTarget & { expectedCount?: number; expectedRevision?: string }) {
  const period = await targetPeriod(db, actor, input, true, false).catch((e) => {
    if (e instanceof HttpError && e.status === 404) throw new HttpError(409, "確定する下書きがありません。画面を読み直してください");
    throw e;
  });
  if (period.status !== "published") throw new HttpError(409, "公開前の期間は「公開」で全体を公開してください");
  const result = await atomic(db, async (t) => {
    const drafts = await t.shiftAssignment.findMany({
      where: { companyId: actor.companyId, periodId: period.id, isDraft: true }, orderBy: [{ date: "asc" }, { startAt: "asc" }],
    });
    if (drafts.length === 0) throw new HttpError(409, "確定する下書きがありません。画面を読み直してください");
    if (input.expectedCount !== undefined && input.expectedCount !== drafts.length) {
      throw new HttpError(409, "下書きが変更されました。画面を読み直して件数を確認してください");
    }
    if (input.expectedRevision !== undefined && input.expectedRevision !== draftRevisionOf(drafts)) {
      throw new HttpError(409, "下書きが変更されました。画面を読み直して内容を確認してください");
    }
    const confirmed = await t.shiftAssignment.findMany({
      where: { companyId: actor.companyId, periodId: period.id, isDraft: false }, select: { id: true, employeeId: true, startAt: true, endAt: true },
    });
    await assertNoPublishedStoreConflict(t, actor, period.storeId, [...confirmed, ...drafts]);
    await t.shiftAssignment.updateMany({ where: { id: { in: drafts.map((d) => d.id) }, companyId: actor.companyId, isDraft: true }, data: { isDraft: false, fromPreference: false } });
    const v = await publishSnapshot(t, actor.companyId, period.id, actor.userId);
    for (const d of drafts) {
      await t.shiftChangeLog.create({
        data: {
          companyId: actor.companyId, periodId: period.id, actorId: actor.userId, action: "create", employeeId: d.employeeId, date: d.date,
          afterJson: JSON.stringify(snapshotOf(d)), version: v, reason: "下書きを確定して公開",
        },
      });
    }
    return { version: v, drafts };
  });
  await auditLog(db, actor, "shift_drafts_confirm", "ShiftPeriod", period.id, `version=${result.version};count=${result.drafts.length}`);
  const firstDate = new Map<string, string>();
  for (const d of result.drafts) if (!firstDate.has(d.employeeId)) firstDate.set(d.employeeId, d.date);
  for (const [employeeId, date] of firstDate) {
    await notify(db, msg.shiftChanged({ storeName: period.store.name, date }), `shift_changed:${period.id}:v${result.version}:${employeeId}`, await userIdsOfEmployees(db, actor.companyId, [employeeId]));
  }
  return { version: result.version, confirmed: result.drafts.length };
}

async function assertCoverMember(db: Db, actor: Actor, storeId: string, employeeId: string) {
  const member = await db.employeeStore.findFirst({
    where: { companyId: actor.companyId, storeId, employeeId, employee: { status: "active" } }, select: { id: true },
  });
  if (!member) throw new HttpError(403, "この店舗の代打を操作する権限がありません");
}

async function listMyCoverImpl(db: Db, actor: Actor, now = new Date()) {
  const employeeId = requireEmployeeId(actor);
  const storeIds = await employeeStoreIds(db, employeeId, actor.companyId);
  const shifts = await db.shiftAssignment.findMany({
    where: { companyId: actor.companyId, employeeId, storeId: { in: storeIds }, startAt: { gt: now }, period: { status: "published" }, isDraft: false },
    orderBy: { startAt: "asc" }, take: 60,
    select: { id: true, date: true, startAt: true, endAt: true, store: { select: { name: true } } },
  });
  const requests = await db.shiftCoverRequest.findMany({
    where: {
      companyId: actor.companyId,
      OR: [{ requesterId: employeeId }, { volunteerId: employeeId }, { storeId: { in: storeIds }, status: "open", startAt: { gt: now } }],
    },
    orderBy: [{ startAt: "desc" }, { createdAt: "desc" }], take: 100,
    select: { id: true, assignmentId: true, requesterId: true, volunteerId: true, status: true, date: true,
      startAt: true, endAt: true, store: { select: { name: true } } },
  });
  const active = new Set(requests.filter((r) => r.status === "open" || r.status === "pending").map((r) => r.assignmentId));
  return {
    shifts: shifts.filter((s) => !active.has(s.id)).map(({ store, ...shift }) => ({ ...shift, storeName: store.name })),
    requests: requests.map(({ requesterId, volunteerId, store, ...request }) => ({
      ...request, own: requesterId === employeeId, volunteered: volunteerId === employeeId,
      actionable: request.startAt > now, storeName: store.name,
    })),
  };
}

async function createCoverImpl(db: Db, actor: Actor, input: { assignmentId: string }, now = new Date()) {
  const employeeId = requireEmployeeId(actor);
  const where = { id: input.assignmentId, companyId: actor.companyId, employeeId, period: { status: "published" }, isDraft: false };
  const found = await db.shiftAssignment.findFirst({ where });
  if (!found) throw new HttpError(404, "自分の公開済み勤務を選んでください");
  await assertCoverMember(db, actor, found.storeId, employeeId);
  await lockShiftPeriod(db, actor.companyId, found.periodId);
  const shift = await db.shiftAssignment.findFirst({ where });
  if (!shift || shift.startAt <= now) throw new HttpError(409, "勤務開始前のシフトを選んでください");
  const existing = await db.shiftCoverRequest.findFirst({
    where: { companyId: actor.companyId, assignmentId: shift.id, status: { in: ["open", "pending"] } }, select: { id: true },
  });
  if (existing) return existing;
  const request = await db.shiftCoverRequest.create({ data: {
    companyId: actor.companyId, periodId: shift.periodId, storeId: shift.storeId,
    assignmentId: shift.id, requesterId: employeeId, date: shift.date, startAt: shift.startAt,
    endAt: shift.endAt, assignmentUpdatedAt: shift.updatedAt,
  }, select: { id: true } });
  await auditLog(db, actor, "shift_cover_requested", "ShiftCoverRequest", request.id);
  return request;
}

async function loadCoverAssignment(db: Db, actor: Actor, request: {
  assignmentId: string; periodId: string; requesterId: string; assignmentUpdatedAt: Date; startAt: Date;
}, now: Date) {
  const shift = await db.shiftAssignment.findFirst({ where: {
    id: request.assignmentId, companyId: actor.companyId, periodId: request.periodId, employeeId: request.requesterId,
    updatedAt: request.assignmentUpdatedAt, period: { status: "published" }, isDraft: false,
  } });
  if (!shift || shift.startAt <= now) throw new HttpError(409, "元の勤務が変更されたか、勤務時刻を過ぎています");
  return shift;
}

async function assertCoverAvailable(db: Db, actor: Actor, employeeId: string, shift: { startAt: Date; endAt: Date }) {
  const overlap = await db.shiftAssignment.findFirst({ where: {
    companyId: actor.companyId, employeeId, period: { status: "published" }, isDraft: false,
    startAt: { lt: shift.endAt }, endAt: { gt: shift.startAt },
  }, select: { id: true } });
  if (overlap) throw new HttpError(409, "引き受けるスタッフの確定シフトと時間が重なっています");
}

async function actOnCoverImpl(db: Db, actor: Actor, input: { id: string; action: "volunteer" | "cancel" | "withdraw" }, now = new Date()) {
  const employeeId = requireEmployeeId(actor);
  const request = await db.shiftCoverRequest.findFirst({ where: { id: input.id, companyId: actor.companyId } });
  if (!request) throw new HttpError(404, "代打申請が見つかりません");
  if (input.action === "volunteer") {
    await assertCoverMember(db, actor, request.storeId, employeeId);
    if (request.requesterId === employeeId) throw new HttpError(400, "自分の代打募集は引き受けられません");
    await loadCoverAssignment(db, actor, request, now);
    await assertCoverAvailable(db, actor, employeeId, request);
  } else if (input.action === "cancel" ? request.requesterId !== employeeId : request.volunteerId !== employeeId) {
    throw new HttpError(404, "代打申請が見つかりません");
  }
  const changes = input.action === "volunteer" ? { status: "pending", volunteerId: employeeId }
    : input.action === "withdraw" ? { status: "open", volunteerId: null } : { status: "canceled" };
  const expected = input.action === "volunteer" ? ["open"] : input.action === "withdraw" ? ["pending"] : ["open", "pending"];
  const result = await db.shiftCoverRequest.updateMany({
    where: { id: request.id, companyId: actor.companyId, status: { in: expected }, volunteerId: request.volunteerId }, data: changes,
  });
  if (!result.count) throw new HttpError(409, "代打申請の状態が変わりました。画面を読み直してください");
  await auditLog(db, actor, `shift_cover_${input.action}`, "ShiftCoverRequest", request.id);
  return { status: changes.status };
}

async function listManagerCoverImpl(db: Db, actor: Actor, storeId: string) {
  assertStoreManager(actor, storeId);
  const requests = await db.shiftCoverRequest.findMany({
    where: { companyId: actor.companyId, storeId }, orderBy: [{ createdAt: "desc" }], take: 60,
    include: { requester: { select: { name: true } }, volunteer: { select: { name: true } } },
  });
  return requests.map((r) => ({
    id: r.id, date: r.date, startAt: r.startAt, endAt: r.endAt, status: r.status,
    requester: r.requester.name, volunteer: r.volunteer?.name ?? null,
  }));
}

async function decideCoverImpl(db: Db, actor: Actor, input: { id: string; approved: boolean }, now = new Date()) {
  const request = await db.shiftCoverRequest.findFirst({ where: { id: input.id, companyId: actor.companyId } });
  if (!request) throw new HttpError(404, "代打申請が見つかりません");
  const period = await managerPeriod(db, actor, request.periodId, true);
  if (period.storeId !== request.storeId || !request.volunteerId) throw new HttpError(409, "引き受けたスタッフがいません");
  const volunteerId = request.volunteerId;
  const status = input.approved ? "approved" : "rejected";
  const won = await db.shiftCoverRequest.updateMany({
    where: { id: request.id, companyId: actor.companyId, status: "pending", volunteerId }, data: { status },
  });
  if (!won.count) throw new HttpError(409, "代打申請の状態が変わりました。画面を読み直してください");
  if (input.approved) {
    const shift = await loadCoverAssignment(db, actor, request, now);
    await assertCoverMember(db, actor, shift.storeId, volunteerId);
    await serializeOn(db, `shift-publish:${actor.companyId}`);
    await assertCoverAvailable(db, actor, volunteerId, shift);
    const rows = await db.shiftAssignment.findMany({
      where: { periodId: shift.periodId, employeeId: volunteerId, date: shift.date }, select: { slot: true },
    });
    const slot = Array.from({ length: 24 }, (_, i) => i + 1).find((index) => !rows.some((row) => row.slot === index));
    if (!slot) throw new HttpError(409, "引き受けるスタッフの勤務枠が上限に達しています");
    const saved = await db.shiftAssignment.update({ where: { id: shift.id }, data: { employeeId: volunteerId, slot, fromPreference: false } });
    const version = await publishSnapshot(db, actor.companyId, period.id, actor.userId);
    await db.shiftChangeLog.create({ data: {
      companyId: actor.companyId, periodId: period.id, actorId: actor.userId, employeeId: volunteerId, date: shift.date,
      action: "update", beforeJson: JSON.stringify(snapshotOf(shift)), afterJson: JSON.stringify(snapshotOf(saved)),
      version, reason: "代打を承認",
    } });
    await notify(db, msg.shiftChanged({ storeName: period.store.name, date: shift.date }),
      `shift_cover:${request.id}:approved`, await userIdsOfEmployees(db, actor.companyId, [shift.employeeId, volunteerId]));
  }
  await auditLog(db, actor, `shift_cover_${status}`, "ShiftCoverRequest", request.id);
  return { status };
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

async function listChangeLogsImpl(db: Db, actor: Actor, target: string | { storeId: string; date: string }) {
  let periodId: string;
  if (typeof target === "string") {
    periodId = (await managerPeriod(db, actor, target)).id;
  } else {
    assertStoreManager(actor, target.storeId);
    if (!isShiftDate(target.date)) throw new HttpError(400, "日付が正しくありません");
    const found = (await resolveDatePeriods(db, actor, target.storeId, [target.date], { create: false })).get(target.date);
    if (!found) return [];
    periodId = (await managerPeriod(db, actor, found.id)).id;
  }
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
    patterns: readShiftPatterns(s.shiftPatterns),
    positionStaffing: readPositionStaffing(s.positionStaffing),
    planningHourlyRate: s.planningHourlyRate,
    planningDailyBudget: s.planningDailyBudget,
    shiftTimeStepMinutes: s.shiftTimeStepMinutes,
    staffingSlotCount: slotCounts.get(s.id) ?? 0,
    periods: periods
      .filter((p) => p.storeId === s.id)
      .map((p) => ({ id: p.id, startDate: p.startDate, endDate: p.endDate, status: p.status, publishedVersion: p.publishedVersion, submitDeadline: p.submitDeadline?.toISOString() ?? null })),
  }));
}

/** 店舗のシフト表のスタッフ表示順を保存する。勤務・期間・給与には触れない */
async function saveStaffOrderImpl(db: Db, actor: Actor, input: { storeId: string; employeeIds: string[]; version: number }) {
  assertStoreManager(actor, input.storeId);
  const { employeeIds } = input;
  if (new Set(employeeIds).size !== employeeIds.length) throw new HttpError(400, "同じスタッフが重複しています");
  const store = await tenantDb(db, actor).stores.get(input.storeId);
  if (!store) throw new HttpError(403, "この店舗の操作を行う権限がありません");
  const links = await db.employeeStore.findMany({ where: { storeId: input.storeId, companyId: actor.companyId }, select: { employeeId: true }, orderBy: { id: "asc" } });
  const current = orderByStaffIds(links.map((m) => m.employeeId), store.staffOrder, (id) => id);
  const members = new Set(current);
  if (employeeIds.length !== members.size || !employeeIds.every((id) => members.has(id))) {
    throw new HttpError(409, "担当スタッフが変わりました。最新の順番を読み直してください");
  }
  const stale = "ほかの画面で順番が変更されました。最新の順番を読み直してください";
  if (store.staffOrderVersion !== input.version) throw new HttpError(409, stale);
  if (current.every((id, i) => id === employeeIds[i])) return { version: input.version };
  // 版を条件にした1文の更新(同時に保存されたら0件になる)
  const saved = await db.store.updateMany({
    where: { id: input.storeId, companyId: actor.companyId, staffOrderVersion: input.version },
    data: { staffOrder: employeeIds, staffOrderVersion: { increment: 1 } },
  });
  if (!saved.count) throw new HttpError(409, stale);
  await auditLog(db, actor, "store_staff_order_saved", "Store", input.storeId, `staff=${employeeIds.length}`);
  return { version: input.version + 1 };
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

export const reflectExistingPreferences = scoped(reflectExistingPreferencesImpl);
export const fillStaffingGaps = scoped(fillStaffingGapsImpl);
export const listMyCover = scoped(listMyCoverImpl);
export const createCover = scoped(createCoverImpl);
export const actOnCover = scoped(actOnCoverImpl);
export const listManagerCover = scoped(listManagerCoverImpl);
export const decideCover = scoped(decideCoverImpl);
export const copyPreviousWeek = scoped(copyPreviousWeekImpl);
export const setPreferenceHours = scoped(setPreferenceHoursImpl);
export const saveStaffOrder = scoped(saveStaffOrderImpl);
export const createPeriod = scoped(createPeriodImpl);
export const listMyPeriods = scoped(listMyPeriodsImpl);
export const submitPreferences = scoped(submitPreferencesImpl);
export const getMyShifts = scoped(getMyShiftsImpl);
export const getStoreBoard = scoped(getStoreBoardImpl);
export const getStoreBoardForDate = scoped(getStoreBoardForDateImpl);
export const getMyPreferenceCalendar = scoped(getMyPreferenceCalendarImpl);
export const saveAssignment = scoped(saveAssignmentImpl);
export const deleteAssignment = scoped(deleteAssignmentImpl);
export const applyFixedShifts = scoped(applyFixedShiftsImpl);
export const publishPeriod = scoped(publishPeriodImpl);
export const confirmDrafts = scoped(confirmDraftsImpl);
export const setSubmitDeadline = scoped(setSubmitDeadlineImpl);
export const listChangeLogs = scoped(listChangeLogsImpl);
export const listManagerStores = scoped(listManagerStoresImpl);
