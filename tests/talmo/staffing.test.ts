/**
 * 曜日・時間帯別の必要人数。サービス・API・DB(RLS・複合外部キー・重複禁止トリガー)を、アプリ通常ロール(talmo_app)の実DBで確認する。
 * 法人A: 本店(店長 mgr1)・駅前店(店長 mgr2)・給与担当 payA / 法人B: A店(店長 mgrB)・給与担当 payB。
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { db, freshWorld, type World, admin, disconnectAll } from "./fixture";
import { rawClient } from "../testDb";
import { HttpError } from "@/lib/talmo/authz";
import { dispatch } from "@/lib/talmo/api";
import * as shift from "@/lib/talmo/services/shift";
import * as staffing from "@/lib/talmo/services/staffing";
import { parseJst } from "@/lib/talmo/time";

let w: World;
beforeEach(async () => {
  w = await freshWorld();
});
afterAll(async () => {
  await disconnectAll();
});

const MON = 1;
const slot = (weekday: number, startTime: string, endTime: string, headcount: number) => ({ weekday, startTime, endTime, headcount });
const status = async (p: Promise<unknown>) => {
  const err = await p.then(
    () => null,
    (e) => e
  );
  expect(err, "拒否されるはず").toBeInstanceOf(HttpError);
  return err as HttpError;
};
const rowsOf = (storeId: string) => admin.storeStaffingRequirement.findMany({ where: { storeId }, orderBy: [{ weekday: "asc" }, { startTime: "asc" }] });

describe("設定できる範囲(店長=担当店舗だけ / 給与担当=同一法人の全店舗)", () => {
  it("店長は担当店舗を保存・取得できる。0人の行は保存されず、並びは曜日→開始時刻", async () => {
    const r = await staffing.saveStaffing(db, w.mgr1, {
      storeId: w.d.store1.id,
      slots: [slot(2, "09:00", "12:00", 0), slot(MON, "17:00", "22:00", 3), slot(MON, "09:00", "12:00", 1)],
    });
    expect(r.saved).toBe(2);
    const got = await staffing.getStaffing(db, w.mgr1, { storeId: w.d.store1.id });
    expect(got.slots).toEqual([slot(MON, "09:00", "12:00", 1), slot(MON, "17:00", "22:00", 3)]);
    expect(await rowsOf(w.d.store1.id)).toHaveLength(2);
    expect((await admin.storeStaffingRequirement.findFirstOrThrow({ where: { storeId: w.d.store1.id } })).companyId).toBe(w.d.companyA.id);
  });

  it("店長は担当外の店舗(同一法人の他店・他法人の店)を読めず、設定できない(403)。存在有無も悟らせない", async () => {
    await staffing.saveStaffing(db, w.payA, { storeId: w.d.store2.id, slots: [slot(MON, "09:00", "18:00", 1)] });
    expect((await status(staffing.getStaffing(db, w.mgr1, { storeId: w.d.store2.id }))).status).toBe(403);
    expect((await status(staffing.saveStaffing(db, w.mgr1, { storeId: w.d.store2.id, slots: [slot(MON, "09:00", "18:00", 5)] }))).status).toBe(403);
    expect((await status(staffing.getStaffing(db, w.mgr1, { storeId: w.d.storeB.id }))).status).toBe(403);
    expect((await status(staffing.saveStaffing(db, w.mgr1, { storeId: w.d.storeB.id, slots: [] }))).status).toBe(403);
    expect((await status(staffing.getStaffing(db, w.mgr1, { storeId: "no-such-store" }))).status).toBe(403);
    expect(await rowsOf(w.d.store2.id)).toHaveLength(1); // 変更されていない
    expect((await rowsOf(w.d.store2.id))[0].headcount).toBe(1);
  });

  it("給与担当は同一法人の全店舗を設定できるが、別法人の店舗は読めず更新できない", async () => {
    await staffing.saveStaffing(db, w.payA, { storeId: w.d.store1.id, slots: [slot(MON, "09:00", "18:00", 2)] });
    await staffing.saveStaffing(db, w.payA, { storeId: w.d.store2.id, slots: [slot(MON, "10:00", "19:00", 1)] });
    expect(await rowsOf(w.d.store1.id)).toHaveLength(1);
    expect(await rowsOf(w.d.store2.id)).toHaveLength(1);
    expect((await status(staffing.getStaffing(db, w.payA, { storeId: w.d.storeB.id }))).status).toBe(403);
    expect((await status(staffing.saveStaffing(db, w.payA, { storeId: w.d.storeB.id, slots: [slot(MON, "09:00", "18:00", 9)] }))).status).toBe(403);
    expect(await rowsOf(w.d.storeB.id)).toHaveLength(0);
    // 法人Bの給与担当は法人Bの店舗だけ。法人Aの店舗には届かない
    await staffing.saveStaffing(db, w.payB, { storeId: w.d.storeB.id, slots: [slot(MON, "09:00", "18:00", 1)] });
    expect((await status(staffing.saveStaffing(db, w.payB, { storeId: w.d.store1.id, slots: [] }))).status).toBe(403);
    expect((await rowsOf(w.d.store1.id))[0].headcount).toBe(2);
  });

  it("従業員は設定画面のAPIを使えない(403)", async () => {
    await status(dispatch(db, w.emp1, "GET", "staffing/stores", new URLSearchParams(), null));
    await status(dispatch(db, w.emp1, "POST", "staffing/requirements", new URLSearchParams(), { storeId: w.d.store1.id, slots: [] }));
    await status(dispatch(db, w.emp1, "GET", "staffing/requirements", new URLSearchParams({ storeId: w.d.store1.id }), null));
  });

  it("店舗一覧は、店長=担当店舗だけ / 給与担当=自法人の全店舗(他法人は出ない)", async () => {
    const m = await staffing.listStaffingStores(db, w.mgr1);
    expect(m.map((s) => s.id)).toEqual([w.d.store1.id]);
    const p = await staffing.listStaffingStores(db, w.payA);
    expect(p.map((s) => s.id).sort()).toEqual([w.d.store1.id, w.d.store2.id].sort());
    expect((await staffing.listStaffingStores(db, w.payB)).map((s) => s.id)).toEqual([w.d.storeB.id]);
  });
});

describe("companyIdを信用しない", () => {
  it("body・queryの companyId を付けても無視され、ログイン利用者の法人で保存・取得される(別法人の店舗には届かない)", async () => {
    const q = new URLSearchParams({ storeId: w.d.store1.id, companyId: w.d.companyB.id });
    const saved = await dispatch(db, w.mgr1, "POST", "staffing/requirements", q, { storeId: w.d.store1.id, companyId: w.d.companyB.id, slots: [slot(MON, "09:00", "18:00", 2)] });
    expect(saved.kind).toBe("json");
    const row = await admin.storeStaffingRequirement.findFirstOrThrow({ where: { storeId: w.d.store1.id } });
    expect(row.companyId).toBe(w.d.companyA.id);
    // 他法人の店舗IDを狙う(companyIdを自法人/他法人どちらに偽装しても)
    await status(dispatch(db, w.mgr1, "POST", "staffing/requirements", q, { storeId: w.d.storeB.id, companyId: w.d.companyB.id, slots: [slot(MON, "09:00", "18:00", 9)] }));
    await status(dispatch(db, w.payA, "POST", "staffing/requirements", new URLSearchParams({ companyId: w.d.companyB.id }), { storeId: w.d.storeB.id, companyId: w.d.companyB.id, slots: [slot(MON, "09:00", "18:00", 9)] }));
    expect(await rowsOf(w.d.storeB.id)).toHaveLength(0);
    // 読み取りも、queryの companyId で他法人の設定を見られない
    await staffing.saveStaffing(db, w.payB, { storeId: w.d.storeB.id, slots: [slot(MON, "09:00", "18:00", 4)] });
    await status(dispatch(db, w.payA, "GET", "staffing/requirements", new URLSearchParams({ storeId: w.d.storeB.id, companyId: w.d.companyB.id }), null));
  });
});

describe("重複・日またぎ・0人・曜日境界の保存", () => {
  it("同一店舗・同一曜日の時間帯の重複は 400 で拒否され、理由が文面に出る。既存の設定は変わらない(途中までの保存も残らない)", async () => {
    await staffing.saveStaffing(db, w.mgr1, { storeId: w.d.store1.id, slots: [slot(MON, "09:00", "18:00", 2)] });
    const err = await status(
      staffing.saveStaffing(db, w.mgr1, { storeId: w.d.store1.id, slots: [slot(3, "09:00", "12:00", 1), slot(MON, "09:00", "13:00", 2), slot(MON, "12:00", "18:00", 3)] })
    );
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/時間帯が重なっています.*月曜 09:00〜13:00.*月曜 12:00〜18:00/);
    const rows = await rowsOf(w.d.store1.id);
    expect(rows.map((r) => [r.weekday, r.startTime, r.endTime, r.headcount])).toEqual([[MON, "09:00", "18:00", 2]]);
  });

  it("日またぎの設定を保存でき(終了<=開始)、翌日に食い込む時間帯と重なる設定は拒否される。曜日境界(土→日)も同じ", async () => {
    await staffing.saveStaffing(db, w.mgr1, { storeId: w.d.store1.id, slots: [slot(MON, "22:00", "02:00", 2), slot(6, "23:00", "03:00", 1)] });
    expect((await rowsOf(w.d.store1.id)).map((r) => `${r.weekday} ${r.startTime}-${r.endTime}`)).toEqual(["1 22:00-02:00", "6 23:00-03:00"]);
    expect((await status(staffing.saveStaffing(db, w.mgr1, { storeId: w.d.store1.id, slots: [slot(MON, "22:00", "02:00", 2), slot(2, "01:00", "05:00", 1)] }))).message).toMatch(/重なっています/);
    expect((await status(staffing.saveStaffing(db, w.mgr1, { storeId: w.d.store1.id, slots: [slot(6, "23:00", "03:00", 1), slot(0, "02:00", "06:00", 1)] }))).message).toMatch(/重なっています/);
    // 翌日の食い込みの後なら保存できる
    await staffing.saveStaffing(db, w.mgr1, { storeId: w.d.store1.id, slots: [slot(6, "23:00", "03:00", 1), slot(0, "03:00", "06:00", 1)] });
    expect(await rowsOf(w.d.store1.id)).toHaveLength(2);
  });

  it("人数0は保存されない(既存の設定を0人にして保存すると削除される)。全部0なら必要人数なし", async () => {
    await staffing.saveStaffing(db, w.mgr1, { storeId: w.d.store1.id, slots: [slot(MON, "09:00", "18:00", 2), slot(2, "09:00", "18:00", 2)] });
    await staffing.saveStaffing(db, w.mgr1, { storeId: w.d.store1.id, slots: [slot(MON, "09:00", "18:00", 0), slot(2, "09:00", "18:00", 2)] });
    expect((await rowsOf(w.d.store1.id)).map((r) => r.weekday)).toEqual([2]);
    await staffing.saveStaffing(db, w.mgr1, { storeId: w.d.store1.id, slots: [slot(2, "09:00", "18:00", 0)] });
    expect(await rowsOf(w.d.store1.id)).toHaveLength(0);
  });

  it("形式の不正(曜日・時刻・人数・件数)は400。APIでも理由つき", async () => {
    for (const bad of [slot(7, "09:00", "18:00", 1), slot(MON, "9:00", "18:00", 1), slot(MON, "09:00", "18:00", -1), slot(MON, "09:00", "18:00", 100), slot(MON, "09:00", "18:00", 1.5)]) {
      const e = await status(dispatch(db, w.mgr1, "POST", "staffing/requirements", new URLSearchParams(), { storeId: w.d.store1.id, slots: [bad] }));
      expect(e.status).toBe(400);
      expect(e.message).toMatch(/1行目/);
    }
    expect((await status(dispatch(db, w.mgr1, "POST", "staffing/requirements", new URLSearchParams(), { storeId: w.d.store1.id, slots: Array(101).fill(slot(MON, "09:00", "10:00", 1)) }))).status).toBe(400);
    expect(await rowsOf(w.d.store1.id)).toHaveLength(0);
  });

  it("保存すると店舗単位の旧人数は使われなくなる(0)。旧人数の列は残る", async () => {
    expect((await admin.store.findUniqueOrThrow({ where: { id: w.d.store1.id } })).requiredHeadcount).toBe(2);
    await staffing.saveStaffing(db, w.mgr1, { storeId: w.d.store1.id, slots: [slot(MON, "09:00", "18:00", 2)] });
    expect((await admin.store.findUniqueOrThrow({ where: { id: w.d.store1.id } })).requiredHeadcount).toBe(0);
    expect((await admin.store.findUniqueOrThrow({ where: { id: w.d.store2.id } })).requiredHeadcount).toBe(1); // 他店は変わらない
  });
});

describe("DB自身の強制(アプリを経由しない書込でも守られる)", () => {
  const A = () => w.d.companyA.id;
  const B = () => w.d.companyB.id;

  it("重複する時間帯は、管理ロールの直接INSERTでもDBが拒否する(日またぎの翌日分・週の折り返しを含む)", async () => {
    const base = { companyId: A(), storeId: w.d.store1.id };
    await admin.storeStaffingRequirement.create({ data: { ...base, weekday: MON, startTime: "22:00", endTime: "02:00", headcount: 2 } });
    await admin.storeStaffingRequirement.create({ data: { ...base, weekday: 6, startTime: "23:00", endTime: "03:00", headcount: 1 } });
    const overlapping = [
      { weekday: MON, startTime: "10:00", endTime: "23:00" },
      { weekday: 2, startTime: "01:00", endTime: "05:00" },
      { weekday: 0, startTime: "02:00", endTime: "06:00" },
    ];
    for (const o of overlapping) {
      await expect(admin.storeStaffingRequirement.create({ data: { ...base, ...o, headcount: 1 } }), JSON.stringify(o)).rejects.toThrow(/overlapping staffing requirement/);
    }
    await admin.storeStaffingRequirement.create({ data: { ...base, weekday: 2, startTime: "02:00", endTime: "05:00", headcount: 1 } });
    // 別の店舗・別法人の店舗の同じ時間帯は重複ではない
    await admin.storeStaffingRequirement.create({ data: { companyId: A(), storeId: w.d.store2.id, weekday: MON, startTime: "22:00", endTime: "02:00", headcount: 1 } });
    await admin.storeStaffingRequirement.create({ data: { companyId: B(), storeId: w.d.storeB.id, weekday: MON, startTime: "22:00", endTime: "02:00", headcount: 1 } });
  });

  it("人数0・範囲外の曜日/時刻は、DBのCHECK制約が拒否する", async () => {
    const base = { companyId: A(), storeId: w.d.store1.id, weekday: MON, startTime: "09:00", endTime: "18:00" };
    await expect(admin.storeStaffingRequirement.create({ data: { ...base, headcount: 0 } })).rejects.toThrow(/headcount_check/);
    await expect(admin.storeStaffingRequirement.create({ data: { ...base, headcount: 100 } })).rejects.toThrow(/headcount_check/);
    await expect(admin.storeStaffingRequirement.create({ data: { ...base, weekday: 7, headcount: 1 } })).rejects.toThrow(/weekday_check/);
    await expect(admin.storeStaffingRequirement.create({ data: { ...base, startTime: "24:00", headcount: 1 } })).rejects.toThrow(/time_check/);
    await expect(admin.storeStaffingRequirement.create({ data: { ...base, endTime: "9:5", headcount: 1 } })).rejects.toThrow(/time_check/);
  });

  it("複合外部キー: 別法人の店舗に設定は作れない。companyId は作成後に変えられない・空にできない", async () => {
    await expect(admin.storeStaffingRequirement.create({ data: { companyId: B(), storeId: w.d.store1.id, weekday: MON, startTime: "09:00", endTime: "18:00", headcount: 1 } })).rejects.toMatchObject({ code: "P2003" });
    const row = await admin.storeStaffingRequirement.create({ data: { companyId: A(), storeId: w.d.store1.id, weekday: MON, startTime: "09:00", endTime: "18:00", headcount: 1 } });
    await expect(admin.storeStaffingRequirement.update({ where: { id: row.id }, data: { companyId: B() } })).rejects.toThrow();
    await expect(admin.storeStaffingRequirement.create({ data: { companyId: "", storeId: w.d.store1.id, weekday: 2, startTime: "09:00", endTime: "18:00", headcount: 1 } })).rejects.toThrow();
    // 店舗を持つ設定がある間は、店舗(親)を消せない
    await expect(admin.store.delete({ where: { id: w.d.store1.id } })).rejects.toThrow();
  });

  it("RLS: 別法人のコンテキストでは設定が見えず、更新・削除・作成もできない。コンテキストなしは0行", async () => {
    await staffing.saveStaffing(db, w.payA, { storeId: w.d.store1.id, slots: [slot(MON, "09:00", "18:00", 2)] });
    const app = await rawClient("app");
    try {
      expect((await app.query(`SELECT count(*)::int AS n FROM store_staffing_requirements`)).rows[0].n).toBe(0);
      await app.query("BEGIN");
      await app.query("SELECT app_auth.enter_tenant($1, $2)", [B(), w.d.users.payB.id]);
      expect((await app.query(`SELECT count(*)::int AS n FROM store_staffing_requirements`)).rows[0].n).toBe(0);
      expect((await app.query(`UPDATE store_staffing_requirements SET headcount = 9`)).rowCount).toBe(0);
      expect((await app.query(`DELETE FROM store_staffing_requirements`)).rowCount).toBe(0);
      await app.query("SAVEPOINT s1");
      await expect(
        app.query(`INSERT INTO store_staffing_requirements (id, "companyId", "storeId", weekday, "startTime", "endTime", headcount, "updatedAt") VALUES ('x1', $1, $2, 1, '09:00', '10:00', 1, now())`, [A(), w.d.store1.id])
      ).rejects.toThrow(/row-level security/);
      await app.query("ROLLBACK TO SAVEPOINT s1");
      await app.query("ROLLBACK");
      // 正しい法人のコンテキストでは見える
      await app.query("BEGIN");
      await app.query("SELECT app_auth.enter_tenant($1, $2)", [A(), w.d.users.payA.id]);
      expect((await app.query(`SELECT count(*)::int AS n FROM store_staffing_requirements`)).rows[0].n).toBe(1);
      await app.query("ROLLBACK");
    } finally {
      await app.end();
    }
    expect((await rowsOf(w.d.store1.id))[0].headcount).toBe(2);
  });

  it("アプリ通常ロールはこの表のDDL・TRUNCATEができない。重複禁止の関数も直接実行できない", async () => {
    const app = await rawClient("app");
    try {
      await expect(app.query(`TRUNCATE store_staffing_requirements`)).rejects.toThrow(/permission denied/);
      await expect(app.query(`ALTER TABLE store_staffing_requirements DISABLE ROW LEVEL SECURITY`)).rejects.toThrow(/must be owner/);
      await expect(app.query(`SELECT app_guard.forbid_overlapping_staffing()`)).rejects.toThrow(/permission denied|schema app_guard/);
    } finally {
      await app.end();
    }
  });
});

describe("同時保存", () => {
  it("同じ店舗への同時保存は直列化され、どちらが勝っても重複した設定は残らない", async () => {
    const a = [slot(MON, "09:00", "18:00", 2)];
    const b = [slot(MON, "12:00", "20:00", 3)];
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => staffing.saveStaffing(db, i % 2 ? w.mgr1 : w.payA, { storeId: w.d.store1.id, slots: i % 2 ? a : b })));
    expect(results.some((r) => r.status === "fulfilled")).toBe(true);
    const rows = await rowsOf(w.d.store1.id);
    expect(rows).toHaveLength(1);
  });
});

describe("シフト画面の不足判定(月間・週間・日別の元になる board)", () => {
  async function period() {
    return shift.createPeriod(db, w.mgr1, { storeId: w.d.store1.id, startDate: "2026-12-07", endDate: "2026-12-13" }); // 月〜日
  }
  const assign = (periodId: string, employeeId: string, date: string, startTime: string, endTime: string) => shift.saveAssignment(db, w.mgr1, { periodId, employeeId, date, startTime, endTime });
  const day = (b: Awaited<ReturnType<typeof shift.getStoreBoard>>, date: string) => b.days.find((d) => d.date === date)!;

  it("複数の時間帯を区間ごとに判定し、配置シフトの重なりで不足の時間帯・人数を出す", async () => {
    await staffing.saveStaffing(db, w.mgr1, { storeId: w.d.store1.id, slots: [slot(MON, "09:00", "13:00", 2), slot(MON, "17:00", "22:00", 3)] });
    const p = await period();
    await assign(p.id, w.d.emp1.id, "2026-12-07", "09:00", "18:00");
    await assign(p.id, w.d.emp2.id, "2026-12-07", "09:00", "13:00");
    await assign(p.id, w.d.emp4.id, "2026-12-07", "17:00", "22:00");
    const b = await shift.getStoreBoard(db, w.mgr1, p.id);
    expect(b.staffingBasis).toBe("weekday_time");
    expect(day(b, "2026-12-07")).toMatchObject({ required: 3, shortage: 2 });
    expect(day(b, "2026-12-07").gaps).toEqual([
      { start: 17 * 60, end: 18 * 60, required: 3, assigned: 2, shortage: 1 },
      { start: 18 * 60, end: 22 * 60, required: 3, assigned: 1, shortage: 2 },
    ]);
    expect(day(b, "2026-12-07").segments.find((s) => s.start === 9 * 60)).toMatchObject({ required: 2, assigned: 2, shortage: 0 });
    // 設定が無い曜日(火〜日)は必要人数0で不足なし
    for (const d of ["2026-12-08", "2026-12-09", "2026-12-13"]) expect(day(b, d)).toMatchObject({ required: 0, shortage: 0, gaps: [] });
  });

  it("曜日ごとに別の設定が当たる(同じ週の月曜と土曜で必要人数が違う)", async () => {
    await staffing.saveStaffing(db, w.mgr1, { storeId: w.d.store1.id, slots: [slot(MON, "09:00", "18:00", 1), slot(6, "10:00", "20:00", 3)] });
    const p = await period();
    const b = await shift.getStoreBoard(db, w.mgr1, p.id);
    expect(day(b, "2026-12-07")).toMatchObject({ weekday: 1, required: 1, shortage: 1 });
    expect(day(b, "2026-12-12")).toMatchObject({ weekday: 6, required: 3, shortage: 3 });
  });

  it("日またぎ: 前日22時からの勤務が翌日の早朝の必要人数を満たし、期間の初日の前日からの勤務も数える", async () => {
    await staffing.saveStaffing(db, w.mgr1, { storeId: w.d.store1.id, slots: [slot(MON, "22:00", "02:00", 2)] });
    const p = await period();
    await assign(p.id, w.d.emp1.id, "2026-12-07", "22:00", "02:00");
    await assign(p.id, w.d.emp4.id, "2026-12-07", "22:00", "00:00");
    const b = await shift.getStoreBoard(db, w.mgr1, p.id);
    // 月曜の22:00〜24:00は2人。火曜0:00〜2:00は emp1 の1人だけ(火曜側の判定は月曜の設定の翌日分)
    expect(day(b, "2026-12-07")).toMatchObject({ required: 2, shortage: 0 });
    expect(day(b, "2026-12-08").gaps).toEqual([{ start: 0, end: 2 * 60, required: 2, assigned: 1, shortage: 1 }]);
    // 期間の初日(月曜 12/7)の早朝に、前の期間の日曜(12/6)22:00からの勤務が続いている場合は、その勤務も数える
    await staffing.saveStaffing(db, w.mgr1, { storeId: w.d.store1.id, slots: [slot(0, "22:00", "03:00", 1)] }); // 日曜 22:00〜翌3:00
    const prev = await shift.createPeriod(db, w.mgr1, { storeId: w.d.store1.id, startDate: "2026-11-30", endDate: "2026-12-06" });
    await assign(prev.id, w.d.emp1.id, "2026-12-06", "22:00", "03:00");
    const bPrev = await shift.getStoreBoard(db, w.mgr1, prev.id);
    expect(day(bPrev, "2026-12-06")).toMatchObject({ required: 1, shortage: 0 });
    const b2 = await shift.getStoreBoard(db, w.mgr1, p.id);
    expect(day(b2, "2026-12-07").segments).toEqual([{ start: 0, end: 3 * 60, required: 1, assigned: 1, shortage: 0 }]);
    // その勤務が無ければ、月曜早朝は不足になる
    await shift.deleteAssignment(db, w.mgr1, { periodId: prev.id, employeeId: w.d.emp1.id, date: "2026-12-06" });
    const b3 = await shift.getStoreBoard(db, w.mgr1, p.id);
    expect(day(b3, "2026-12-07").gaps).toEqual([{ start: 0, end: 3 * 60, required: 1, assigned: 0, shortage: 1 }]);
  });

  it("設定が1件も無い店舗は、従来の店舗単位の人数(旧)で日ごとに判定する。旧人数も0なら必要人数なし", async () => {
    const p = await period();
    await assign(p.id, w.d.emp1.id, "2026-12-07", "09:00", "18:00");
    const legacy = await shift.getStoreBoard(db, w.mgr1, p.id);
    expect(legacy.staffingBasis).toBe("legacy_store");
    expect(day(legacy, "2026-12-07")).toMatchObject({ assigned: 1, required: 2, shortage: 1, gaps: [] });
    await staffing.saveStaffing(db, w.mgr1, { storeId: w.d.store1.id, slots: [] });
    const none = await shift.getStoreBoard(db, w.mgr1, p.id);
    expect(none.staffingBasis).toBe("none");
    expect(day(none, "2026-12-07")).toMatchObject({ required: 0, shortage: 0 });
  });

  it("別の店舗・別の法人の設定や勤務は、この店舗の判定に影響しない", async () => {
    await staffing.saveStaffing(db, w.payA, { storeId: w.d.store2.id, slots: [slot(MON, "09:00", "18:00", 9)] });
    await staffing.saveStaffing(db, w.payB, { storeId: w.d.storeB.id, slots: [slot(MON, "09:00", "18:00", 9)] });
    await staffing.saveStaffing(db, w.mgr1, { storeId: w.d.store1.id, slots: [slot(MON, "09:00", "18:00", 1)] });
    const p = await period();
    await assign(p.id, w.d.emp1.id, "2026-12-07", "09:00", "18:00");
    const b = await shift.getStoreBoard(db, w.mgr1, p.id);
    expect(day(b, "2026-12-07")).toMatchObject({ required: 1, shortage: 0 });
  });

  it("店長の店舗一覧に、設定件数が出る", async () => {
    await staffing.saveStaffing(db, w.mgr1, { storeId: w.d.store1.id, slots: [slot(MON, "09:00", "18:00", 1), slot(2, "09:00", "18:00", 1)] });
    const stores = await shift.listManagerStores(db, w.mgr1);
    expect(stores[0]).toMatchObject({ id: w.d.store1.id, staffingSlotCount: 2 });
  });
});

// 日付の組み立てに使う関数が JST の日またぎで期待どおりか(board の分計算の前提)
describe("JSTの時刻から日内の分への変換", () => {
  it("日またぎの勤務は終了が1440を超える", () => {
    const start = parseJst("2026-12-07", "22:00").getTime();
    const end = parseJst("2026-12-08", "02:00").getTime();
    const dayStart = parseJst("2026-12-07", "00:00").getTime();
    expect([(start - dayStart) / 60000, (end - dayStart) / 60000]).toEqual([1320, 1560]);
  });
});

describe("店舗ごとの勤務希望時間", () => {
  it("本店の固定時刻と駅前店の営業時間内選択を独立して適用する", async () => {
    const fixed = { mode: "fixed", open: "08:00", close: "22:00" } as const;
    const within = { mode: "within", open: "10:00", close: "23:00" } as const;
    await shift.setPreferenceHours(db, w.mgr1, { storeId: w.d.store1.id, hours: fixed });
    await shift.setPreferenceHours(db, w.mgr2, { storeId: w.d.store2.id, hours: within });
    expect((await status(shift.setPreferenceHours(db, w.mgr1, { storeId: w.d.store2.id, hours: fixed }))).status).toBe(403);
    const date = "2026-12-21";
    const first = await shift.createPeriod(db, w.mgr1, { storeId: w.d.store1.id, startDate: date, endDate: date });
    const second = await shift.createPeriod(db, w.mgr2, { storeId: w.d.store2.id, startDate: date, endDate: date });
    const request = (periodId: string, startTime: string, endTime: string) => ({ periodId, items: [{ date, kind: "work", startTime, endTime }] });
    expect((await shift.listMyPeriods(db, w.emp1)).find((p) => p.id === first.id)?.preferenceHours).toEqual(fixed);
    expect((await shift.listMyPeriods(db, w.emp3)).find((p) => p.id === second.id)?.preferenceHours).toEqual(within);
    expect((await status(shift.submitPreferences(db, w.emp1, request(first.id, "10:00", "22:00")))).status).toBe(400);
    expect((await status(shift.submitPreferences(db, w.emp3, request(second.id, "08:00", "22:00")))).status).toBe(400);
    expect((await shift.submitPreferences(db, w.emp1, request(first.id, "08:00", "22:00"))).saved).toBe(1);
    expect((await shift.submitPreferences(db, w.emp3, request(second.id, "11:00", "20:00"))).saved).toBe(1);
  });
});
