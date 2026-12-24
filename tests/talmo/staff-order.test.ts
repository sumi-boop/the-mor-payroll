/**
 * シフト表のスタッフの表示順。店舗ごとの保存・権限・構成の変化・古い版を実DBで確認する。
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { db, freshWorld, type World, admin, disconnectAll } from "./fixture";
import { HttpError, type Actor } from "@/lib/talmo/authz";
import { dispatch } from "@/lib/talmo/api";
import * as shift from "@/lib/talmo/services/shift";

let w: World;
beforeEach(async () => {
  w = await freshWorld();
});
afterAll(async () => {
  await disconnectAll();
});

const rejects = async (p: Promise<unknown>, status: number) => {
  const err = await p.then(() => null, (e) => e);
  expect(err, "拒否されるはず").toBeInstanceOf(HttpError);
  expect((err as HttpError).status).toBe(status);
};
const board = (actor: Actor, storeId: string, date = "2026-12-07") => shift.getStoreBoardForDate(db, actor, { storeId, date });
const idsOf = async (actor: Actor, storeId: string, date?: string) => (await board(actor, storeId, date)).members.map((m) => m.employeeId);
const save = (actor: Actor, storeId: string, employeeIds: string[], version: number) =>
  dispatch(db, actor, "POST", "manager/staff-order", new URLSearchParams(), { storeId, employeeIds, version });
const audits = () => admin.auditLog.count({ where: { action: "store_staff_order_saved" } });
const addMember = async (storeId: string) => {
  const current = await admin.employeeStore.findMany({ where: { storeId } });
  const other = await admin.employee.findFirstOrThrow({ where: { companyId: w.mgr1.companyId, id: { notIn: current.map((m) => m.employeeId) } } });
  await admin.employeeStore.create({ data: { companyId: w.mgr1.companyId, storeId, employeeId: other.id, kind: "support" } });
  return other.id;
};

describe("スタッフの表示順", () => {
  it("未設定は所属の登録順。保存した順は、月・期間の作成後も同じで、他の店舗には影響しない", async () => {
    const store = w.d.store1.id;
    const links = await admin.employeeStore.findMany({ where: { storeId: store }, orderBy: { id: "asc" } });
    const initial = await idsOf(w.mgr1, store);
    expect(initial).toEqual(links.map((l) => l.employeeId));
    expect(initial.length).toBeGreaterThan(1);
    const other = await idsOf(w.mgr2, w.d.store2.id);

    const next = [...initial].reverse();
    await save(w.mgr1, store, next, 0);
    expect(await idsOf(w.mgr1, store)).toEqual(next);
    expect(await idsOf(w.mgr1, store, "2027-03-15")).toEqual(next);
    const period = await shift.createPeriod(db, w.mgr1, { storeId: store, startDate: "2026-12-01", endDate: "2026-12-31" });
    expect((await shift.getStoreBoard(db, w.mgr1, period.id)).members.map((m) => m.employeeId)).toEqual(next);
    expect((await board(w.mgr1, store)).staffOrderVersion).toBe(1);
    expect(await idsOf(w.mgr2, w.d.store2.id)).toEqual(other);
    expect((await board(w.mgr2, w.d.store2.id)).staffOrderVersion).toBe(0);
    expect(await audits()).toBe(1);

    await save(w.mgr1, store, next, 1); // 変更なし
    expect((await board(w.mgr1, store)).staffOrderVersion).toBe(1);
    expect(await audits()).toBe(1);
  });

  it("追加されたスタッフは末尾、外れたスタッフは読み飛ばす。古い構成での保存は409", async () => {
    const store = w.d.store1.id;
    const next = [...(await idsOf(w.mgr1, store))].reverse();
    await save(w.mgr1, store, next, 0);
    const added = await addMember(store);
    expect(await idsOf(w.mgr1, store)).toEqual([...next, added]);
    await rejects(save(w.mgr1, store, next, 1), 409);
    await admin.employeeStore.deleteMany({ where: { storeId: store, employeeId: next[0] } });
    expect(await idsOf(w.mgr1, store)).toEqual([...next.slice(1), added]);
    await rejects(save(w.mgr1, store, [...next, added], 1), 409);
  });

  it("古い版・重複・欠け・外部のIDは保存しない", async () => {
    const store = w.d.store1.id;
    const initial = await idsOf(w.mgr1, store);
    const next = [...initial].reverse();
    await save(w.mgr1, store, next, 0);
    await rejects(save(w.mgr1, store, initial, 0), 409);
    await rejects(save(w.mgr1, store, [initial[0], ...initial], 1), 400);
    await rejects(save(w.mgr1, store, initial.slice(1), 1), 409);
    await rejects(save(w.mgr1, store, [...initial.slice(1), "unknown"], 1), 409);
    expect(await idsOf(w.mgr1, store)).toEqual(next);
    expect(await audits()).toBe(1);
  });

  it("同じ版への同時保存は1件だけ成功し、もう一方は409。保存されるのは成功した順番", async () => {
    const store = w.d.store1.id;
    while ((await idsOf(w.mgr1, store)).length < 3) await addMember(store);
    const [a, b, c, ...rest] = await idsOf(w.mgr1, store);
    const orders = [[c, b, a, ...rest], [b, c, a, ...rest]];

    const results = await Promise.allSettled(orders.map((ids) => save(w.mgr1, store, ids, 0)));

    const winners = results.flatMap((r, i) => (r.status === "fulfilled" ? [i] : []));
    expect(winners).toHaveLength(1);
    const loser = results[1 - winners[0]] as PromiseRejectedResult;
    expect(loser.reason).toBeInstanceOf(HttpError);
    expect((loser.reason as HttpError).status).toBe(409);
    expect(await idsOf(w.mgr1, store)).toEqual(orders[winners[0]]);
    expect((await board(w.mgr1, store)).staffOrderVersion).toBe(1);
    expect(await audits()).toBe(1);
  });

  it("担当外の店舗・他法人の店長・従業員・給与担当は保存できない", async () => {
    const store = w.d.store1.id;
    const ids = await idsOf(w.mgr1, store);
    for (const actor of [w.mgr2, w.mgrB, w.emp1, w.payA]) await rejects(save(actor, store, ids, 0), 403);
    expect((await admin.store.findUniqueOrThrow({ where: { id: store } })).staffOrderVersion).toBe(0);
  });
});
