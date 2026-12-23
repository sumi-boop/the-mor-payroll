import { assertStoreManager, auditLog, HttpError, scoped, type Actor, type Db } from "../authz";
import { plannedWork } from "../shiftWork";
import { readShiftPatterns, type ShiftPattern } from "../shiftPatterns";
import { normalizeSlots, StaffingValidationError, type StaffingSlot } from "../staffing";
import type { PositionRow } from "../shiftPositions";
import { shiftInstants } from "../time";
import { isOnShiftTimeGrid, readShiftTimeStep } from "../shiftTimeStep";

async function savePlanningSettingsImpl(db: Db, actor: Actor, input: {
  storeId: string;
  patterns: ShiftPattern[];
  hourlyRate: number | null;
  dailyBudget: number | null;
  /** 省略(従来のクライアント)なら店舗の設定を変えない */
  shiftTimeStepMinutes?: number;
}) {
  assertStoreManager(actor, input.storeId);
  const store = await db.store.findFirst({ where: { id: input.storeId, companyId: actor.companyId }, select: { shiftPatterns: true, shiftTimeStepMinutes: true } });
  if (!store) throw new HttpError(403, "この店舗の操作を行う権限がありません");
  const step = input.shiftTimeStepMinutes ?? readShiftTimeStep(store.shiftTimeStepMinutes);
  const storedPatterns = new Map(readShiftPatterns(store.shiftPatterns).map((pattern) => [pattern.name, pattern]));
  const names = new Set<string>();
  for (const pattern of input.patterns) {
    if (names.has(pattern.name)) throw new HttpError(400, "同じ名前の勤務パターンがあります");
    names.add(pattern.name);
    // 刻みが設定されているときだけ、新しく入れた時刻を刻みに合わせる。同名の既存パターンのままの値は、刻み外でも保存できる。
    const before = storedPatterns.get(pattern.name);
    const fields = [["開始", pattern.startTime, before?.startTime], ["終了", pattern.endTime, before?.endTime]] as const;
    const offGrid = step === null ? undefined : fields.find(([, time, old]) => time !== null && time !== old && !isOnShiftTimeGrid(time, step));
    if (offGrid) throw new HttpError(400, `${pattern.name}の${offGrid[0]}は${step}分刻みの時刻にしてください`);
    if (pattern.startTime === pattern.endTime) throw new HttpError(400, `${pattern.name}の開始と終了を異なる時刻にしてください`);
    const { startAt, endAt } = shiftInstants("2026-01-01", pattern.startTime, pattern.endTime);
    const hasInvalidBreak = pattern.breakMinutes === null
      ? pattern.breakStartTime !== null
      : !plannedWork(startAt, endAt, { plannedBreakMinutes: pattern.breakMinutes, plannedBreakStartTime: pattern.breakStartTime });
    if (hasInvalidBreak) throw new HttpError(400, `${pattern.name}の休憩を勤務時間内に設定してください`);
  }
  const saved = await db.store.updateMany({
    where: { id: input.storeId, companyId: actor.companyId },
    data: {
      shiftPatterns: input.patterns,
      planningHourlyRate: input.hourlyRate,
      planningDailyBudget: input.dailyBudget,
      ...(input.shiftTimeStepMinutes === undefined ? {} : { shiftTimeStepMinutes: input.shiftTimeStepMinutes }),
    },
  });
  if (!saved.count) throw new HttpError(403, "この店舗の操作を行う権限がありません");
  await auditLog(db, actor, "store_shift_planning_saved", "Store", input.storeId, `patterns=${input.patterns.length}${input.shiftTimeStepMinutes === undefined ? "" : ` step=${input.shiftTimeStepMinutes}`}`);
  return { saved: true };
}

export const savePlanningSettings = scoped(savePlanningSettingsImpl);

async function savePositionStaffingImpl(db: Db, actor: Actor, input: { storeId: string; rows: PositionRow[] }) {
  assertStoreManager(actor, input.storeId);
  const groups = new Map<string, StaffingSlot[]>();
  for (const { name, ...slot } of input.rows) {
    const slots = groups.get(name);
    if (slots) slots.push(slot);
    else groups.set(name, [slot]);
  }
  const staffing = [];
  for (const [name, list] of groups) {
    try {
      staffing.push({ name, slots: normalizeSlots(list) });
    } catch (e) {
      if (e instanceof StaffingValidationError) throw new HttpError(400, `${name}: ${e.message}`);
      throw e;
    }
  }
  const saved = await db.store.updateMany({
    where: { id: input.storeId, companyId: actor.companyId }, data: { positionStaffing: staffing },
  });
  if (!saved.count) throw new HttpError(403, "この店舗の操作を行う権限がありません");
  await auditLog(db, actor, "store_position_staffing_saved", "Store", input.storeId, `positions=${staffing.length}`);
  return { saved: true };
}

export const savePositionStaffing = scoped(savePositionStaffingImpl);
