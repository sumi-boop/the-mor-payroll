/**
 * 従業員向けシフト公開範囲(店舗ごとのポリシー)と、従業員向けチームシフト。
 * - ポリシーの閲覧・変更: 店長=担当店舗だけ、給与担当=自法人の全店舗。従業員は不可。
 *   法人は Actor(ログイン利用者からDBで確定)だけで決め、body / query の companyId は読まない。
 *   別法人・担当外の店舗は、存在有無を悟らせないよう同じ403にする。変更は before/after を監査ログに残す。
 * - チームシフト: 本人がEmployeeStore(所属・応援)で結ばれた店舗の、公開済み(ShiftPeriod.status=published)のシフトだけ。
 *   店舗のポリシーごとに返す情報を最小化する(own_only / counts_only では他人の識別情報・時刻を一切返さない)。
 */
import { type Actor, type Db, HttpError, assertStoreManager, atomic, auditLog, employeeStoreIds, requireEmployeeId, requireRole, scoped } from "../authz";
import { type ShiftVisibility, isShiftVisibility, teamRangeProblem, DEFAULT_SHIFT_VISIBILITY } from "../shiftVisibility";
import { tenantDb } from "../tenant";

const FORBIDDEN = "この店舗の操作を行う権限がありません";

/** 設定できる店舗か確認して店舗を返す(店長=担当店舗、給与担当=自法人の店舗) */
async function settableStore(db: Db, actor: Actor, storeId: string) {
  requireRole(actor, "manager", "payroll");
  if (actor.role === "manager") assertStoreManager(actor, storeId);
  const store = await tenantDb(db, actor).stores.get(storeId);
  if (!store) throw new HttpError(403, FORBIDDEN);
  return store;
}

/** DBに想定外の値があっても、より広く見せない(own_only に倒す) */
const visibilityOf = (v: string): ShiftVisibility => (isShiftVisibility(v) ? v : DEFAULT_SHIFT_VISIBILITY);

/** 設定画面の店舗一覧(店長=担当店舗、給与担当=自法人の全店舗) */
async function listShiftVisibilityImpl(db: Db, actor: Actor) {
  requireRole(actor, "manager", "payroll");
  const repo = tenantDb(db, actor);
  const stores = actor.role === "manager" ? await repo.stores.listByIds(actor.managedStoreIds) : await repo.stores.listAll();
  return stores.map((s) => ({ id: s.id, name: s.name, visibility: visibilityOf(s.employeeShiftVisibility) }));
}

async function setShiftVisibilityImpl(db: Db, actor: Actor, input: { storeId: string; visibility: string }) {
  const store = await settableStore(db, actor, input.storeId);
  if (!isShiftVisibility(input.visibility)) throw new HttpError(400, "公開範囲の値が正しくありません");
  const before = visibilityOf(store.employeeShiftVisibility);
  const after = input.visibility;
  if (before === after) return { id: store.id, name: store.name, visibility: after, changed: false };
  await atomic(db, (t) => t.store.updateMany({ where: { id: store.id, companyId: actor.companyId }, data: { employeeShiftVisibility: after } }));
  await auditLog(db, actor, "store_shift_visibility_change", "Store", store.id, `before=${before};after=${after}`);
  return { id: store.id, name: store.name, visibility: after, changed: true };
}

type MyShift = { id: string; date: string; startAt: string; endAt: string; storeId: string; storeName: string; version: number };
type TeamShift = { date: string; startAt: string; endAt: string; storeId: string; storeName: string; version: number; name: string };

/**
 * 従業員: 月カレンダー用のシフト(公開済みのみ)。
 * - mine: 自分の公開済みシフト(全ポリシーで返す。ただし現在 所属/応援している店舗の分だけ)
 * - counts: counts_only の店舗の「日ごとの出勤人数」(自分を含む。他人の識別情報・時刻は含まない)
 * - team: team_names の店舗の、他の人の公開済みシフト(表示名・時刻・店舗・公開版だけ。従業員ID・連絡先は返さない)
 * own_only の店舗については、他人に関する情報(人数も含む)を一切返さない。
 */
async function getTeamShiftsImpl(db: Db, actor: Actor, input: { from: string; to: string; storeId?: string }) {
  const employeeId = requireEmployeeId(actor);
  const problem = teamRangeProblem(input.from, input.to);
  if (problem) throw new HttpError(400, problem);

  const memberIds = await employeeStoreIds(db, employeeId, actor.companyId);
  if (input.storeId !== undefined && input.storeId !== "" && !memberIds.includes(input.storeId)) {
    throw new HttpError(403, "この店舗のシフトを表示する権限がありません");
  }
  const scopeIds = input.storeId ? [input.storeId] : memberIds;
  const stores = (await tenantDb(db, actor).stores.listByIds(scopeIds)).map((s) => ({ id: s.id, name: s.name, visibility: visibilityOf(s.employeeShiftVisibility) }));
  const visibilityByStore = new Map(stores.map((s) => [s.id, s.visibility]));
  const nameByStore = new Map(stores.map((s) => [s.id, s.name]));

  // 公開済みの期間の中の未公開の下書き(isDraft)は、従業員にも人数にも出さない
  const published = { period: { status: "published", companyId: actor.companyId }, isDraft: false } as const;
  const range = { gte: input.from, lte: input.to };

  // 自分の公開済みシフト。現在の所属/応援(scopeIds)の店舗だけ。所属解除した旧店舗の分は、絞り込みの有無によらず返さない
  const mineRows = scopeIds.length === 0 ? [] : await db.shiftAssignment.findMany({
    where: { companyId: actor.companyId, employeeId, storeId: { in: scopeIds }, date: range, ...published },
    include: { period: { select: { publishedVersion: true } }, store: { select: { name: true } } },
    orderBy: [{ date: "asc" }, { startAt: "asc" }],
  });
  const mine: MyShift[] = mineRows.map((r) => ({
    id: r.id,
    date: r.date,
    startAt: r.startAt.toISOString(),
    endAt: r.endAt.toISOString(),
    storeId: r.storeId,
    storeName: r.store.name,
    version: r.period.publishedVersion,
  }));

  const countStores = stores.filter((s) => s.visibility === "counts_only").map((s) => s.id);
  const teamStores = stores.filter((s) => s.visibility === "team_names").map((s) => s.id);

  // counts_only: 店舗・日ごとの人数(同じ従業員の重複は1人)。氏名・時刻・従業員IDは取り出さない
  const counts: { storeId: string; date: string; count: number }[] = [];
  if (countStores.length > 0) {
    const rows = await db.shiftAssignment.findMany({
      where: { companyId: actor.companyId, storeId: { in: countStores }, date: range, employee: { status: "active" }, ...published },
      select: { storeId: true, date: true, employeeId: true },
    });
    const sets = new Map<string, Set<string>>();
    for (const r of rows) {
      const key = `${r.storeId}|${r.date}`;
      (sets.get(key) ?? sets.set(key, new Set()).get(key)!).add(r.employeeId);
    }
    for (const [key, set] of sets) {
      const [storeId, date] = key.split("|");
      counts.push({ storeId, date, count: set.size });
    }
    counts.sort((a, b) => a.date.localeCompare(b.date) || a.storeId.localeCompare(b.storeId));
  }

  // team_names: 他の人の公開済みシフト(自分の分は mine で返すので除く)
  const team: TeamShift[] = [];
  if (teamStores.length > 0) {
    const rows = await db.shiftAssignment.findMany({
      where: { companyId: actor.companyId, storeId: { in: teamStores }, date: range, employeeId: { not: employeeId }, employee: { status: "active" }, ...published },
      select: {
        date: true,
        startAt: true,
        endAt: true,
        storeId: true,
        period: { select: { publishedVersion: true } },
        employee: { select: { name: true } },
      },
      orderBy: [{ date: "asc" }, { startAt: "asc" }],
    });
    for (const r of rows) {
      if (visibilityByStore.get(r.storeId) !== "team_names") continue;
      team.push({
        date: r.date,
        startAt: r.startAt.toISOString(),
        endAt: r.endAt.toISOString(),
        storeId: r.storeId,
        storeName: nameByStore.get(r.storeId) ?? "",
        version: r.period.publishedVersion,
        name: r.employee.name,
      });
    }
  }

  return { from: input.from, to: input.to, stores, mine, counts, team };
}

/**
 * 店長: 担当店舗の公開済みシフトの履歴(1回の取得は teamRangeProblem の日数まで。過去の日付の下限はない)。
 * 閲覧専用。従業員用の getTeamShifts とは別の経路で、公開範囲のポリシーには従わず「担当店舗・自法人の公開済みの勤務」だけを返す。
 * 退職・所属解除した従業員の勤務も、記録が残っていれば返す。下書きの期間は含めない。
 */
async function getManagerPublishedShiftsImpl(db: Db, actor: Actor, input: { storeId: string; from: string; to: string }) {
  requireRole(actor, "manager");
  assertStoreManager(actor, input.storeId);
  const problem = teamRangeProblem(input.from, input.to);
  if (problem) throw new HttpError(400, problem);
  const store = await tenantDb(db, actor).stores.get(input.storeId);
  if (!store) throw new HttpError(403, FORBIDDEN);
  const rows = await db.shiftAssignment.findMany({
    where: {
      companyId: actor.companyId, storeId: input.storeId, date: { gte: input.from, lte: input.to },
      period: { status: "published", companyId: actor.companyId }, isDraft: false,
    },
    select: { employeeId: true, date: true, startAt: true, endAt: true, employee: { select: { name: true } } },
    orderBy: [{ date: "asc" }, { startAt: "asc" }, { id: "asc" }],
  });
  return {
    from: input.from, to: input.to, storeId: store.id, storeName: store.name,
    shifts: rows.map((r) => ({ employeeId: r.employeeId, name: r.employee.name, date: r.date, startAt: r.startAt.toISOString(), endAt: r.endAt.toISOString() })),
  };
}

export const getManagerPublishedShifts = scoped(getManagerPublishedShiftsImpl);
export const listShiftVisibility = scoped(listShiftVisibilityImpl);
export const setShiftVisibility = scoped(setShiftVisibilityImpl);
export const getTeamShifts = scoped(getTeamShiftsImpl);
