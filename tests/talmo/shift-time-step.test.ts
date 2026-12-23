/**
 * 勤務時間の刻み(stores.shiftTimeStepMinutes)。店舗ごとの保存・従来クライアントの互換・DBのCHECK・勤務保存の検証を実DBで確認する。
 * 既存の勤務や希望は一括変換しない。刻みが未設定の店舗は従来どおり、どの時刻も受け付ける。
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { db, freshWorld, type World, admin, disconnectAll } from "./fixture";
import { HttpError } from "@/lib/talmo/authz";
import { dispatch } from "@/lib/talmo/api";
import * as shift from "@/lib/talmo/services/shift";
import { formatJstLocal } from "@/lib/talmo/time";
import { readShiftPatterns } from "@/lib/talmo/shiftPatterns";

let w: World;
beforeEach(async () => {
  w = await freshWorld();
});
afterAll(async () => {
  await disconnectAll();
});

const rejects = async (p: Promise<unknown>, status: number) => {
  const err = await p.then(
    () => null,
    (e) => e
  );
  expect(err, "拒否されるはず").toBeInstanceOf(HttpError);
  expect((err as HttpError).status).toBe(status);
};
const plan = (body: object) => dispatch(db, w.mgr1, "POST", "manager/shift-planning", new URLSearchParams(), { storeId: w.d.store1.id, patterns: [], hourlyRate: null, dailyBudget: null, ...body });
const stepOf = async () => (await admin.store.findUniqueOrThrow({ where: { id: w.d.store1.id } })).shiftTimeStepMinutes;
const period = () => shift.createPeriod(db, w.mgr1, { storeId: w.d.store1.id, startDate: "2026-12-01", endDate: "2026-12-31" });
const save = (periodId: string, body: { startTime: string; endTime: string } & object) =>
  shift.saveAssignment(db, w.mgr1, { periodId, employeeId: w.d.emp1.id, date: "2026-12-07", ...body });

describe("勤務時間の刻みの保存", () => {
  it("未設定(null)から始まり、4つの値だけ保存できる。項目を送らない従来のクライアントは設定を変えない", async () => {
    expect(await stepOf()).toBeNull();
    const list = await shift.listManagerStores(db, w.mgr1);
    expect(list.find((s) => s.id === w.d.store1.id)?.shiftTimeStepMinutes).toBeNull();

    await plan({ shiftTimeStepMinutes: 10 });
    expect(await stepOf()).toBe(10);
    await plan({}); // 従来のクライアント
    expect(await stepOf()).toBe(10);
    for (const bad of [1, 7, 20, 45, 0, "15"]) await rejects(plan({ shiftTimeStepMinutes: bad }), 400);
    expect(await stepOf()).toBe(10);
    for (const ok of [5, 15, 30]) { await plan({ shiftTimeStepMinutes: ok }); expect(await stepOf()).toBe(ok); }
  });

  it("担当外の店舗の刻みは変えられない。DBのCHECK制約は4値以外を拒否する", async () => {
    await rejects(dispatch(db, w.mgr1, "POST", "manager/shift-planning", new URLSearchParams(), { storeId: w.d.store2.id, patterns: [], hourlyRate: null, dailyBudget: null, shiftTimeStepMinutes: 5 }), 403);
    expect((await admin.store.findUniqueOrThrow({ where: { id: w.d.store2.id } })).shiftTimeStepMinutes).toBeNull();
    for (const bad of [0, 1, 20, 60]) {
      await expect(admin.$executeRawUnsafe(`UPDATE stores SET "shiftTimeStepMinutes" = ${bad} WHERE id = '${w.d.store1.id}'`)).rejects.toThrow(/stores_shift_time_step_check/);
    }
    await admin.$executeRawUnsafe(`UPDATE stores SET "shiftTimeStepMinutes" = NULL WHERE id = '${w.d.store1.id}'`);
  });
});

describe("勤務の保存で検証する時刻", () => {
  it("刻みが未設定の店舗は従来どおり、1分単位の時刻も保存できる", async () => {
    const p = await period();
    await save(p.id, { startTime: "09:07", endTime: "17:43" });
    expect(await admin.shiftAssignment.count({ where: { periodId: p.id } })).toBe(1);
  });

  it("刻みを設定した店舗では、新しい開始・終了が刻みに合わなければ400。5・10・15・30分と23:55・日またぎは受け付ける", async () => {
    const p = await period();
    await plan({ shiftTimeStepMinutes: 15 });
    await rejects(save(p.id, { startTime: "09:10", endTime: "17:00" }), 400);
    await rejects(save(p.id, { startTime: "09:00", endTime: "17:20" }), 400);
    await rejects(save(p.id, { startTime: "23:55", endTime: "00:15" }), 400); // 23:55 は15分刻み外
    await save(p.id, { startTime: "09:15", endTime: "17:45" });
    await plan({ shiftTimeStepMinutes: 30 });
    await rejects(save(p.id, { startTime: "09:20", endTime: "17:30", slot: 1 }), 400);
    await save(p.id, { startTime: "09:15", endTime: "17:30", slot: 1 }); // 変更しない既存の開始 09:15 は30分刻み外でも保てる
    const kept = await admin.shiftAssignment.findFirstOrThrow({ where: { periodId: p.id } });
    expect(formatJstLocal(kept.startAt).slice(11)).toBe("09:15");
    expect(formatJstLocal(kept.endAt).slice(11)).toBe("17:30");
    await save(p.id, { startTime: "09:30", endTime: "17:30", slot: 1 }); // すべて30分刻みの編集
    await plan({ shiftTimeStepMinutes: 10 });
    await save(p.id, { startTime: "09:10", endTime: "17:30", slot: 1 });
    await plan({ shiftTimeStepMinutes: 5 });
    await save(p.id, { startTime: "23:55", endTime: "08:05", slot: 1 }); // 日またぎ
    const row = await admin.shiftAssignment.findFirstOrThrow({ where: { periodId: p.id } });
    expect(row.endAt.getTime() - row.startAt.getTime()).toBe(8 * 3600_000 + 10 * 60_000);
  });

  it("変更しない既存の端は、刻み外でもそのまま保存できる(開始と終了は別々に判定)。休憩だけの変更も通る", async () => {
    const p = await period();
    await save(p.id, { startTime: "09:07", endTime: "17:43" }); // 刻み未設定の間に保存された値
    await plan({ shiftTimeStepMinutes: 15 });
    const before = await admin.shiftAssignment.findFirstOrThrow({ where: { periodId: p.id } });

    await save(p.id, { startTime: "09:07", endTime: "17:43", slot: 1, plannedBreakMinutes: 60, plannedBreakStartTime: "12:00" });
    const edited = await admin.shiftAssignment.findFirstOrThrow({ where: { periodId: p.id } });
    expect(edited.startAt).toEqual(before.startAt);
    expect(edited.endAt).toEqual(before.endAt);
    expect(edited.plannedBreakMinutes).toBe(60);

    await rejects(save(p.id, { startTime: "09:07", endTime: "17:40", slot: 1 }), 400); // 終了を新しく選ぶなら刻みに合わせる
    await save(p.id, { startTime: "09:07", endTime: "17:45", slot: 1 }); // 開始は既存のまま
    await rejects(save(p.id, { startTime: "09:10", endTime: "17:45", slot: 1 }), 400);
    const after = await admin.shiftAssignment.findFirstOrThrow({ where: { periodId: p.id } });
    expect(after.startAt).toEqual(before.startAt);
  });
});

describe("勤務パターンの時刻", () => {
  const pattern = (name: string, startTime: string, endTime: string, breakStartTime: string | null = null) =>
    ({ name, startTime, endTime, breakMinutes: breakStartTime ? 45 : null, breakStartTime });

  it("刻みを設定すると新しい開始・終了は刻みに合わせる(休憩開始は対象外)。保存済みの同名パターンのままの値は刻み外でも残せる", async () => {
    await plan({ patterns: [pattern("早番", "08:50", "16:00")] }); // 刻み未設定
    await plan({ shiftTimeStepMinutes: 15, patterns: [pattern("早番", "08:50", "16:00")] }); // 変更なし
    await rejects(plan({ patterns: [pattern("早番", "08:50", "16:10")] }), 400);
    await rejects(plan({ patterns: [pattern("遅番", "08:50", "16:00")] }), 400); // 名前が違えば別のパターン
    await plan({ patterns: [pattern("早番", "08:50", "16:15"), pattern("昼番", "10:00", "16:00", "12:10")] }); // 休憩開始は刻みの対象外
    const stored = readShiftPatterns((await admin.store.findUniqueOrThrow({ where: { id: w.d.store1.id } })).shiftPatterns);
    expect(stored.find((p) => p.name === "昼番")?.breakStartTime).toBe("12:10");
    expect((await admin.store.findUniqueOrThrow({ where: { id: w.d.store1.id } })).shiftPatterns).toHaveLength(2);
  });
});
