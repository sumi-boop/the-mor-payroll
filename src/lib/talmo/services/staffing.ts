/**
 * 店舗ごとの曜日・時間帯別の必要人数の設定。
 * - 店長は担当店舗だけ、給与担当は同一法人の全店舗を設定できる。
 * - 法人は Actor(ログイン利用者からDBで確定した本人の法人)だけで決める。body / query の companyId は使わない(読み取りもしない)。
 * - 別法人・担当外の店舗は、存在有無を悟らせないよう同じ403にする。
 */
import { type Actor, type Db, HttpError, atomic, assertStoreManager, auditLog, requireRole, scoped } from "../authz";
import { type StaffingSlot, StaffingValidationError, normalizeSlots } from "../staffing";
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

function toSlots(rows: { weekday: number; startTime: string; endTime: string; headcount: number }[]): StaffingSlot[] {
  return rows.map((r) => ({ weekday: r.weekday, startTime: r.startTime, endTime: r.endTime, headcount: r.headcount }));
}

/** 設定画面の店舗一覧(店長=担当店舗、給与担当=自法人の全店舗) */
async function listStaffingStoresImpl(db: Db, actor: Actor) {
  requireRole(actor, "manager", "payroll");
  const repo = tenantDb(db, actor);
  const stores = actor.role === "manager" ? await repo.stores.listByIds(actor.managedStoreIds) : await repo.stores.listAll();
  const counts = await repo.staffingRequirements.countsByStore(stores.map((s) => s.id));
  return stores.map((s) => ({ id: s.id, name: s.name, slotCount: counts.get(s.id) ?? 0, legacyRequiredHeadcount: s.requiredHeadcount }));
}

async function getStaffingImpl(db: Db, actor: Actor, input: { storeId: string }) {
  const store = await settableStore(db, actor, input.storeId);
  const rows = await tenantDb(db, actor).staffingRequirements.listByStore(store.id);
  return { store: { id: store.id, name: store.name }, legacyRequiredHeadcount: store.requiredHeadcount, slots: toSlots(rows) };
}

/**
 * 店舗の設定を丸ごと置き換える(1店舗ぶんをまとめて検証・保存。途中までの保存は残らない)。
 * 人数0の行は保存しない。形式不正・時間帯の重複は 400(理由つき)。
 */
async function saveStaffingImpl(db: Db, actor: Actor, input: { storeId: string; slots: unknown[] }) {
  const store = await settableStore(db, actor, input.storeId);
  let slots: StaffingSlot[];
  try {
    slots = normalizeSlots(input.slots);
  } catch (e) {
    if (e instanceof StaffingValidationError) throw new HttpError(400, e.message);
    throw e;
  }
  try {
    await atomic(db, async (t) => {
      await t.storeStaffingRequirement.deleteMany({ where: { storeId: store.id, companyId: actor.companyId } });
      for (const s of slots) {
        await t.storeStaffingRequirement.create({ data: { companyId: actor.companyId, storeId: store.id, ...s } });
      }
      // 曜日・時間帯の設定を保存したら、旧・店舗単位の人数は使わない(0件で保存した場合も「必要人数なし」を意味する)
      await t.store.updateMany({ where: { id: store.id, companyId: actor.companyId }, data: { requiredHeadcount: 0 } });
    });
  } catch (e) {
    // 同時に別の保存が走り、DBの重複禁止(トリガー)に当たった場合
    if (e instanceof Error && /overlapping staffing requirement/.test(e.message)) {
      throw new HttpError(409, "他の操作と時間帯が重なったため保存できませんでした。画面を読み込み直してやり直してください");
    }
    throw e;
  }
  await auditLog(db, actor, "staffing_save", "Store", store.id, `count=${slots.length}`);
  return { saved: slots.length, slots };
}

export const listStaffingStores = scoped(listStaffingStoresImpl);
export const getStaffing = scoped(getStaffingImpl);
export const saveStaffing = scoped(saveStaffingImpl);
