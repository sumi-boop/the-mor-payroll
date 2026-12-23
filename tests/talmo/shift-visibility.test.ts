/**
 * 従業員向けシフト公開範囲(店舗ごとのポリシー)と、チームシフトAPI。アプリ通常ロール(talmo_app)の実DBで確認する。
 * 法人A: 本店(store1: emp1/emp2/emp4 + 店長mgr1)・駅前店(store2: emp3 + emp1は応援 + 店長mgr2)・給与担当payA / 法人B: storeB(empB, mgrB, payB)。
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import type { Client } from "pg";
import { db, freshWorld, type World, admin, disconnectAll } from "./fixture";
import { rawClient } from "../testDb";
import { HttpError } from "@/lib/talmo/authz";
import { dispatch } from "@/lib/talmo/api";
import * as vis from "@/lib/talmo/services/shiftVisibility";
import * as shift from "@/lib/talmo/services/shift";
import { shiftInstants } from "@/lib/talmo/time";

let w: World;
beforeEach(async () => {
  w = await freshWorld();
});
afterAll(async () => {
  await disconnectAll();
});

const status = async (p: Promise<unknown>) => {
  const err = await p.then(
    () => null,
    (e) => e
  );
  expect(err, "拒否されるはず").toBeInstanceOf(HttpError);
  return (err as HttpError).status;
};

async function period(storeId: string, companyId: string, startDate: string, endDate: string, state: "published" | "draft") {
  return admin.shiftPeriod.create({ data: { companyId, storeId, startDate, endDate, status: state, publishedVersion: state === "published" ? 2 : 0 } });
}
async function assign(p: { id: string; storeId: string; companyId: string }, employeeId: string, date: string, start: string, end: string) {
  const { startAt, endAt } = shiftInstants(date, start, end);
  return admin.shiftAssignment.create({ data: { companyId: p.companyId, periodId: p.id, storeId: p.storeId, employeeId, date, startAt, endAt } });
}

/** 公開済み: 本店 12/20 に emp1(09-13)・emp2(10-15)・emp4(17-22)、12/21 に emp2 / 駅前店 12/20 に emp3、12/22 に emp1(応援) / 別法人 12/20 に empB。
 *  作成中(draft)の期間: 本店・駅前店の 1月(emp2・emp3・emp1)。 */
async function seed() {
  const { companyA, companyB, store1, store2, storeB } = w.d;
  const p1 = await period(store1.id, companyA.id, "2026-12-01", "2026-12-31", "published");
  const p2 = await period(store2.id, companyA.id, "2026-12-01", "2026-12-31", "published");
  const pB = await period(storeB.id, companyB.id, "2026-12-01", "2026-12-31", "published");
  const d1 = await period(store1.id, companyA.id, "2027-01-01", "2027-01-31", "draft");
  const d2 = await period(store2.id, companyA.id, "2027-01-01", "2027-01-31", "draft");
  await assign(p1, w.d.emp1.id, "2026-12-20", "09:00", "13:00");
  await assign(p1, w.d.emp2.id, "2026-12-20", "10:00", "15:00");
  await assign(p1, w.d.emp4.id, "2026-12-20", "17:00", "22:00");
  await assign(p1, w.d.emp2.id, "2026-12-21", "10:00", "15:00");
  await assign(p2, w.d.emp3.id, "2026-12-20", "11:00", "16:00");
  await assign(p2, w.d.emp1.id, "2026-12-22", "12:00", "18:00");
  await assign(pB, w.d.empB.id, "2026-12-20", "08:00", "12:00");
  await assign(d1, w.d.emp2.id, "2027-01-05", "10:00", "15:00");
  await assign(d1, w.d.emp1.id, "2027-01-06", "10:00", "15:00");
  await assign(d2, w.d.emp3.id, "2027-01-05", "10:00", "15:00");
}
const setPolicy = (store: string, v: "own_only" | "counts_only" | "team_names") => admin.store.update({ where: { id: store }, data: { employeeShiftVisibility: v } });
const team = (actor: World["emp1"], from = "2026-12-01", to = "2027-01-31", storeId?: string) => vis.getTeamShifts(db, actor, { from, to, storeId });
/** 他人に関する情報(氏名・従業員ID・時刻の文字列)が1つも含まれないこと */
const leaks = (body: unknown, needles: string[]) => {
  const text = JSON.stringify(body);
  for (const n of needles) expect(text, `漏えい: ${n}`).not.toContain(n);
};

describe("DB: 既定値・制約・変更権限", () => {
  it("既存・新規の店舗の既定値は own_only。許容値以外はDBのCHECK制約が拒否する(管理ロールでも)", async () => {
    expect((await admin.store.findUniqueOrThrow({ where: { id: w.d.store1.id } })).employeeShiftVisibility).toBe("own_only");
    expect((await admin.store.findUniqueOrThrow({ where: { id: w.d.storeB.id } })).employeeShiftVisibility).toBe("own_only");
    for (const bad of ["everyone", "OWN_ONLY", "", "team"]) {
      await expect(admin.$executeRawUnsafe(`UPDATE stores SET "employeeShiftVisibility" = '${bad}' WHERE id = '${w.d.store1.id}'`)).rejects.toThrow(/stores_employee_shift_visibility_check/);
    }
    await expect(admin.$executeRawUnsafe(`UPDATE stores SET "employeeShiftVisibility" = NULL WHERE id = '${w.d.store1.id}'`)).rejects.toThrow();
  });

  it("アプリ通常ロールでも、従業員・担当外の店長・別法人の給与担当は直接SQLで変更できない(トリガー)。給与担当・担当店長は変更できる", async () => {
    const tryUpdate = async (c: Client, user: string, company: string, store: string) => {
      await c.query("BEGIN");
      try {
        await c.query("SELECT app_auth.enter_tenant($1, $2)", [company, user]);
        await c.query("SAVEPOINT s");
        try {
          const r = await c.query(`UPDATE stores SET "employeeShiftVisibility" = 'team_names' WHERE id = $1`, [store]);
          return r.rowCount;
        } catch (e) {
          return (e as { code?: string }).code ?? "error";
        }
      } finally {
        await c.query("ROLLBACK");
      }
    };
    const c = await rawClient("app");
    try {
      const A = w.d.companyA.id;
      expect(await tryUpdate(c, w.d.users.uEmp1.id, A, w.d.store1.id)).toBe("42501"); // 従業員
      expect(await tryUpdate(c, w.d.users.mgr2.id, A, w.d.store1.id)).toBe("42501"); // 担当外の店長
      expect(await tryUpdate(c, w.d.users.mgrB.id, w.d.companyB.id, w.d.store1.id)).toBe(0); // 別法人: RLSで行が見えない
      expect(await tryUpdate(c, w.d.users.payB.id, w.d.companyB.id, w.d.store1.id)).toBe(0);
      expect(await tryUpdate(c, w.d.users.mgr1.id, A, w.d.store1.id)).toBe(1); // 担当店長
      expect(await tryUpdate(c, w.d.users.payA.id, A, w.d.store2.id)).toBe(1); // 給与担当
    } finally {
      await c.end();
    }
    expect((await admin.store.findUniqueOrThrow({ where: { id: w.d.store1.id } })).employeeShiftVisibility).toBe("own_only"); // すべて巻き戻し済み
  });

  it("RLS: 別法人の利用者は、他法人の店舗の設定を読めない", async () => {
    await setPolicy(w.d.store1.id, "team_names");
    const c = await rawClient("app");
    try {
      await c.query("BEGIN");
      await c.query("SELECT app_auth.enter_tenant($1, $2)", [w.d.companyB.id, w.d.users.payB.id]);
      const r = await c.query(`SELECT id, "employeeShiftVisibility" FROM stores`);
      expect(r.rows.map((x) => x.id)).toEqual([w.d.storeB.id]);
      await c.query("ROLLBACK");
    } finally {
      await c.end();
    }
  });
});

describe("ポリシーの閲覧・変更の権限(店長=担当店舗 / 給与担当=自法人)", () => {
  it("店長は担当店舗だけ閲覧・変更できる。担当外(同一法人の他店・他法人)は403で、値は変わらない", async () => {
    expect((await vis.listShiftVisibility(db, w.mgr1)).map((s) => s.id)).toEqual([w.d.store1.id]);
    const r = await vis.setShiftVisibility(db, w.mgr1, { storeId: w.d.store1.id, visibility: "counts_only" });
    expect(r).toMatchObject({ visibility: "counts_only", changed: true });
    expect(await status(vis.setShiftVisibility(db, w.mgr1, { storeId: w.d.store2.id, visibility: "team_names" }))).toBe(403);
    expect(await status(vis.setShiftVisibility(db, w.mgr1, { storeId: w.d.storeB.id, visibility: "team_names" }))).toBe(403);
    expect(await status(vis.setShiftVisibility(db, w.mgr1, { storeId: "no-such-store", visibility: "team_names" }))).toBe(403);
    expect((await admin.store.findUniqueOrThrow({ where: { id: w.d.store2.id } })).employeeShiftVisibility).toBe("own_only");
    expect((await admin.store.findUniqueOrThrow({ where: { id: w.d.storeB.id } })).employeeShiftVisibility).toBe("own_only");
  });

  it("給与担当は自法人の全店舗を変更できるが、別法人の店舗は読めず変更できない", async () => {
    expect((await vis.listShiftVisibility(db, w.payA)).map((s) => s.id).sort()).toEqual([w.d.store1.id, w.d.store2.id].sort());
    await vis.setShiftVisibility(db, w.payA, { storeId: w.d.store1.id, visibility: "team_names" });
    await vis.setShiftVisibility(db, w.payA, { storeId: w.d.store2.id, visibility: "counts_only" });
    expect(await status(vis.setShiftVisibility(db, w.payA, { storeId: w.d.storeB.id, visibility: "team_names" }))).toBe(403);
    expect(await status(vis.setShiftVisibility(db, w.payB, { storeId: w.d.store1.id, visibility: "team_names" }))).toBe(403);
    expect((await admin.store.findUniqueOrThrow({ where: { id: w.d.storeB.id } })).employeeShiftVisibility).toBe("own_only");
    expect((await vis.listShiftVisibility(db, w.payB)).map((s) => s.id)).toEqual([w.d.storeB.id]);
  });

  it("従業員は閲覧も変更もできない(サービス・API とも403)。不正な値は400", async () => {
    expect(await status(vis.listShiftVisibility(db, w.emp1))).toBe(403);
    expect(await status(vis.setShiftVisibility(db, w.emp1, { storeId: w.d.store1.id, visibility: "team_names" }))).toBe(403);
    expect(await status(dispatch(db, w.emp1, "GET", "shift-visibility/stores", new URLSearchParams(), null))).toBe(403);
    expect(await status(dispatch(db, w.emp1, "POST", "shift-visibility/stores", new URLSearchParams(), { storeId: w.d.store1.id, visibility: "team_names" }))).toBe(403);
    expect(await status(dispatch(db, w.payA, "POST", "shift-visibility/stores", new URLSearchParams(), { storeId: w.d.store1.id, visibility: "everyone" }))).toBe(400);
    expect(await status(vis.setShiftVisibility(db, w.payA, { storeId: w.d.store1.id, visibility: "everyone" }))).toBe(400);
    expect((await admin.store.findUniqueOrThrow({ where: { id: w.d.store1.id } })).employeeShiftVisibility).toBe("own_only");
  });

  it("API入力の companyId は使われない(Actorの法人で決まる)", async () => {
    const q = new URLSearchParams();
    // 法人Aの給与担当が companyId=B を付けても、法人Bの店舗は変更できず、法人Aの店舗は法人Aとして変更される
    expect(await status(dispatch(db, w.payA, "POST", "shift-visibility/stores", q, { storeId: w.d.storeB.id, visibility: "team_names", companyId: w.d.companyB.id }))).toBe(403);
    await dispatch(db, w.payA, "POST", "shift-visibility/stores", q, { storeId: w.d.store1.id, visibility: "team_names", companyId: w.d.companyB.id });
    expect((await admin.store.findUniqueOrThrow({ where: { id: w.d.store1.id } })).employeeShiftVisibility).toBe("team_names");
    expect((await admin.store.findUniqueOrThrow({ where: { id: w.d.storeB.id } })).employeeShiftVisibility).toBe("own_only");
    // query の companyId も読まれない
    const list = await dispatch(db, w.payA, "GET", "shift-visibility/stores", new URLSearchParams({ companyId: w.d.companyB.id }), null);
    expect((list.kind === "json" ? (list.data as { id: string }[]) : []).map((s) => s.id)).not.toContain(w.d.storeB.id);
  });

  it("変更は監査ログ(自法人)に before/after つきで残る。変更なしの保存は記録しない", async () => {
    await vis.setShiftVisibility(db, w.mgr1, { storeId: w.d.store1.id, visibility: "counts_only" });
    await vis.setShiftVisibility(db, w.payA, { storeId: w.d.store1.id, visibility: "team_names" });
    const same = await vis.setShiftVisibility(db, w.payA, { storeId: w.d.store1.id, visibility: "team_names" });
    expect(same.changed).toBe(false);
    await vis.setShiftVisibility(db, w.payB, { storeId: w.d.storeB.id, visibility: "counts_only" });
    const logs = await admin.auditLog.findMany({ where: { action: "store_shift_visibility_change" }, orderBy: { createdAt: "asc" } });
    expect(logs.map((l) => [l.companyId, l.userId, l.targetType, l.targetId, l.detail])).toEqual([
      [w.d.companyA.id, w.mgr1.userId, "Store", w.d.store1.id, "before=own_only;after=counts_only"],
      [w.d.companyA.id, w.payA.userId, "Store", w.d.store1.id, "before=counts_only;after=team_names"],
      [w.d.companyB.id, w.payB.userId, "Store", w.d.storeB.id, "before=own_only;after=counts_only"],
    ]);
    // 拒否された変更は記録も変更もない
    await status(vis.setShiftVisibility(db, w.mgr1, { storeId: w.d.store2.id, visibility: "team_names" }));
    expect(await admin.auditLog.count({ where: { action: "store_shift_visibility_change" } })).toBe(3);
  });
});

describe("チームシフトAPI: ポリシー別の最小化と負の保証", () => {
  it("own_only(既定): 自分の公開済みシフトだけ。他人の氏名・ID・時刻・人数・counts/team は一切含まれない", async () => {
    await seed();
    const r = await team(w.emp1);
    expect(r.mine.map((m) => [m.date, m.storeId])).toEqual([["2026-12-20", w.d.store1.id], ["2026-12-22", w.d.store2.id]]);
    expect(r.counts).toEqual([]);
    expect(r.team).toEqual([]);
    expect(r.stores.map((s) => s.visibility)).toEqual(["own_only", "own_only"]);
    leaks(r, [w.d.emp2.id, w.d.emp3.id, w.d.emp4.id, w.d.empB.id, "試験 二郎", "試験 三郎", "試験 四郎", "別法人", w.d.users.uEmp2.id]);
    leaks(r, [shiftInstants("2026-12-20", "10:00", "15:00").startAt.toISOString(), shiftInstants("2026-12-20", "17:00", "22:00").startAt.toISOString(), shiftInstants("2026-12-20", "11:00", "16:00").startAt.toISOString()]);
    expect(Object.keys(r).sort()).toEqual(["counts", "from", "mine", "stores", "team", "to"]);
  });

  it("counts_only: 日ごとの人数(自分を含む)だけ。他人の employeeId・氏名・開始/終了時刻は一切返さない。自分の勤務は返す", async () => {
    await seed();
    await setPolicy(w.d.store1.id, "counts_only");
    const r = await team(w.emp1, "2026-12-01", "2026-12-31", w.d.store1.id);
    expect(r.counts).toEqual([{ storeId: w.d.store1.id, date: "2026-12-20", count: 3 }, { storeId: w.d.store1.id, date: "2026-12-21", count: 1 }]);
    expect(r.team).toEqual([]);
    expect(r.mine).toHaveLength(1);
    expect(r.mine[0]).toMatchObject({ date: "2026-12-20", startAt: shiftInstants("2026-12-20", "09:00", "13:00").startAt.toISOString() });
    leaks(r, [w.d.emp2.id, w.d.emp4.id, w.d.emp3.id, "試験 二郎", "試験 四郎", "試験 三郎"]);
    for (const t of [shiftInstants("2026-12-20", "10:00", "15:00"), shiftInstants("2026-12-20", "17:00", "22:00"), shiftInstants("2026-12-21", "10:00", "15:00")]) {
      leaks(r, [t.startAt.toISOString(), t.endAt.toISOString()]);
    }
    for (const c of r.counts) expect(Object.keys(c).sort()).toEqual(["count", "date", "storeId"]);
    // 他の従業員(emp2)から見ても同じ人数。emp2 の勤務は emp2 自身のものだけが mine に出る
    const r2 = await team(w.emp2, "2026-12-01", "2026-12-31");
    expect(r2.counts).toEqual(r.counts);
    expect(r2.mine.map((m) => m.date)).toEqual(["2026-12-20", "2026-12-21"]);
    leaks(r2, [w.d.emp1.id, w.d.emp4.id, "試験 一郎", "試験 四郎"]);
  });

  it("team_names: 表示名・勤務時刻・店舗・公開版だけ。従業員ID・連絡先・給与等の項目は返さない。自分の勤務は mine で返す", async () => {
    await seed();
    await setPolicy(w.d.store1.id, "team_names");
    const r = await team(w.emp1, "2026-12-20", "2026-12-20");
    expect(r.mine).toHaveLength(1);
    expect(r.team.map((t) => t.name)).toEqual(["試験 二郎", "試験 四郎"]);
    expect(r.team[0]).toEqual({ date: "2026-12-20", name: "試験 二郎", storeId: w.d.store1.id, storeName: "架空・本店", version: 2, startAt: shiftInstants("2026-12-20", "10:00", "15:00").startAt.toISOString(), endAt: shiftInstants("2026-12-20", "10:00", "15:00").endAt.toISOString() });
    for (const t of r.team) expect(Object.keys(t).sort()).toEqual(["date", "endAt", "name", "startAt", "storeId", "storeName", "version"]);
    expect(r.counts).toEqual([]);
    leaks(r, [w.d.emp2.id, w.d.emp4.id, w.d.users.uEmp2.id, "T-A002", "bankInfo", "ダミー銀行", "passwordHash", "loginId", "emp-a2"]);
    // 同じ日の駅前店(own_only)の emp3 は、本店で team_names でも出ない(店舗ごとの設定)
    expect(JSON.stringify(r)).not.toContain("試験 三郎");
  });

  it("店舗ごとに設定が異なる(応援勤務の従業員): 本店=team_names / 駅前店=counts_only をそれぞれ守る", async () => {
    await seed();
    await setPolicy(w.d.store1.id, "team_names");
    await setPolicy(w.d.store2.id, "counts_only");
    const r = await team(w.emp1, "2026-12-01", "2026-12-31");
    expect(r.team.every((t) => t.storeId === w.d.store1.id)).toBe(true);
    expect(r.counts.every((c) => c.storeId === w.d.store2.id)).toBe(true);
    expect(r.counts).toEqual([{ storeId: w.d.store2.id, date: "2026-12-20", count: 1 }, { storeId: w.d.store2.id, date: "2026-12-22", count: 1 }]);
    expect(r.mine.map((m) => m.storeId)).toEqual([w.d.store1.id, w.d.store2.id]);
    leaks(r, ["試験 三郎", w.d.emp3.id]);
  });

  it("作成中(draft)の期間は、自分のものも他人のものも、どのポリシーでも出ない", async () => {
    await seed();
    for (const v of ["own_only", "counts_only", "team_names"] as const) {
      await setPolicy(w.d.store1.id, v);
      await setPolicy(w.d.store2.id, v);
      const r = await team(w.emp1, "2027-01-01", "2027-01-31");
      expect(r, v).toMatchObject({ mine: [], counts: [], team: [] });
    }
    // 公開後に draft へ戻った期間(版は残る)も出ない
    await admin.shiftPeriod.updateMany({ where: { storeId: w.d.store1.id, status: "published" }, data: { status: "draft" } });
    const r = await team(w.emp1, "2026-12-01", "2026-12-31");
    expect(r.mine.map((m) => m.storeId)).toEqual([w.d.store2.id]);
    expect(r.team.filter((t) => t.storeId === w.d.store1.id)).toEqual([]); // 本店は draft に戻ったので他人も出ない
    expect(r.team.map((t) => t.name)).toEqual(["試験 三郎"]); // 公開中の駅前店(team_names)だけ
  });

  it("別法人・未所属店舗は出ない。未所属店舗の指定は403。他法人の店舗IDを指定しても存在を悟らせない", async () => {
    await seed();
    for (const s of [w.d.store1, w.d.store2, w.d.storeB]) await setPolicy(s.id, "team_names");
    const r3 = await team(w.emp3); // emp3 は駅前店だけ
    expect(r3.stores.map((s) => s.id)).toEqual([w.d.store2.id]);
    expect(r3.team.map((t) => [t.name, t.date, t.storeId])).toEqual([["試験 一郎", "2026-12-22", w.d.store2.id]]); // 駅前店の応援(emp1)は同じ店舗の所属として見える
    leaks(r3, ["試験 二郎", "試験 四郎", "別法人", w.d.emp2.id, w.d.empB.id]); // 本店・他法人は出ない
    expect(r3.mine.map((m) => m.storeId)).toEqual([w.d.store2.id]);
    expect(await status(team(w.emp3, "2026-12-01", "2026-12-31", w.d.store1.id))).toBe(403); // 同一法人の未所属店舗
    expect(await status(team(w.emp3, "2026-12-01", "2026-12-31", w.d.storeB.id))).toBe(403); // 他法人の店舗
    expect(await status(team(w.empB, "2026-12-01", "2026-12-31", w.d.store1.id))).toBe(403);
    const rB = await team(w.empB);
    expect(rB.stores.map((s) => s.id)).toEqual([w.d.storeB.id]);
    leaks(rB, ["試験", "架空"]);
    // 所属の外れた店舗(応援の解除)は出なくなる
    await admin.employeeStore.deleteMany({ where: { employeeId: w.d.emp1.id, storeId: w.d.store2.id } });
    const r1 = await team(w.emp1);
    expect(r1.stores.map((s) => s.id)).toEqual([w.d.store1.id]);
    expect(JSON.stringify(r1.team)).not.toContain("試験 三郎");
    // mine / counts も旧店舗(駅前店)を一切含まない(storeId指定の有無によらず)
    expect(r1.mine.map((m) => m.storeId)).not.toContain(w.d.store2.id);
    expect(r1.mine.every((m) => m.storeId === w.d.store1.id)).toBe(true);
    expect(r1.counts.every((c) => c.storeId === w.d.store1.id)).toBe(true);
    await setPolicy(w.d.store2.id, "counts_only");
    const r1b = await team(w.emp1);
    expect(r1b.counts.map((c) => c.storeId)).not.toContain(w.d.store2.id);
    expect(JSON.stringify(r1b)).not.toContain(w.d.store2.id);
    expect(await status(team(w.emp1, "2026-12-01", "2026-12-31", w.d.store2.id))).toBe(403);
  });

  it("所属店舗が1つもない従業員は、空のレスポンス(mine/counts/team/stores すべて空)", async () => {
    await seed();
    await admin.employeeStore.deleteMany({ where: { employeeId: w.d.emp1.id } });
    const r = await team(w.emp1);
    expect(r.stores).toEqual([]);
    expect(r.mine).toEqual([]);
    expect(r.counts).toEqual([]);
    expect(r.team).toEqual([]);
  });

  it("退職した従業員の勤務は、他人向け(人数・氏名)に出ない", async () => {
    await seed();
    await setPolicy(w.d.store1.id, "team_names");
    await admin.employee.update({ where: { id: w.d.emp4.id }, data: { status: "resigned" } });
    const r = await team(w.emp1, "2026-12-20", "2026-12-20");
    expect(r.team.map((t) => t.name)).toEqual(["試験 二郎"]);
  });

  it("日付の範囲: 62日(両端を含む)まで。63日・逆順・不正な日付・形式違い・欠落は400", async () => {
    await seed();
    const ok = await team(w.emp1, "2026-12-01", "2027-01-31"); // 62日
    expect(ok.from).toBe("2026-12-01");
    for (const [from, to] of [["2026-12-01", "2027-02-01"], ["2026-12-31", "2026-12-01"], ["2026-02-30", "2026-03-01"], ["2026-12-01", "2026-13-01"], ["2026/12/01", "2026-12-02"], ["", ""], ["2026-12-01", ""], ["26-12-01", "26-12-31"]]) {
      expect(await status(team(w.emp1, from, to)), `${from}..${to}`).toBe(400);
    }
    // API(HTTPの入口と同じ dispatch)でも同じ
    expect(await status(dispatch(db, w.emp1, "GET", "employee/team-shifts", new URLSearchParams({ from: "2026-12-01", to: "2027-02-01" }), null))).toBe(400);
    expect(await status(dispatch(db, w.emp1, "GET", "employee/team-shifts", new URLSearchParams(), null))).toBe(400);
    const viaApi = await dispatch(db, w.emp1, "GET", "employee/team-shifts", new URLSearchParams({ from: "2026-12-20", to: "2026-12-20" }), null);
    expect(viaApi.kind === "json" && (viaApi.data as { mine: unknown[] }).mine).toHaveLength(1);
  });

  it("利用できる役割: 従業員(と従業員情報を持つ店長)だけ。給与担当・従業員情報の無い店長は403", async () => {
    await seed();
    expect(await status(dispatch(db, w.payA, "GET", "employee/team-shifts", new URLSearchParams({ from: "2026-12-01", to: "2026-12-31" }), null))).toBe(403);
    expect(await status(dispatch(db, w.mgr1, "GET", "employee/team-shifts", new URLSearchParams({ from: "2026-12-01", to: "2026-12-31" }), null))).toBe(403); // employeeId なし
  });

  it("従来の employee/shifts は変更されない(ポリシーに関わらず自分の公開済みシフトだけ・同じ形)", async () => {
    await seed();
    await setPolicy(w.d.store1.id, "team_names");
    const mine = await shift.getMyShifts(db, w.emp1, { from: "2026-12-01", to: "2027-12-31" });
    expect(mine.map((m) => m.date)).toEqual(["2026-12-20", "2026-12-22"]);
    expect(Object.keys(mine[0]).sort()).toEqual(["date", "endAt", "id", "startAt", "storeName", "version"]);
  });
});

describe("店長の公開シフト履歴(manager/published-shifts)", () => {
  const archive = (actor: World["mgr1"], storeId: string, from: string, to: string) => vis.getManagerPublishedShifts(db, actor, { storeId, from, to });

  it("2000年より前・12か月より前の月も取得できる(日付の下限なし)。過去の公開済み・退職者の勤務も保存どおり、時刻つきで返る", async () => {
    const { companyA, store1 } = w.d;
    const old = await period(store1.id, companyA.id, "1999-03-01", "1999-03-31", "published");
    await assign(old, w.d.emp4.id, "1999-03-10", "09:00", "17:30");
    await admin.employee.update({ where: { id: w.d.emp4.id }, data: { status: "resigned" } });
    const r = await archive(w.mgr1, store1.id, "1999-03-01", "1999-03-31");
    expect(r.shifts).toEqual([expect.objectContaining({ employeeId: w.d.emp4.id, name: "試験 四郎", date: "1999-03-10", startAt: "1999-03-10T00:00:00.000Z", endAt: "1999-03-10T08:30:00.000Z" })]);
    expect(Object.keys(r.shifts[0]).sort()).toEqual(["date", "employeeId", "endAt", "name", "startAt"]);
  });

  it("下書きの期間は含めない。未来の公開済みは保存どおり返る", async () => {
    await seed();
    const jan = await archive(w.mgr1, w.d.store1.id, "2027-01-01", "2027-01-31");
    expect(jan.shifts).toEqual([]);
    const { companyA, store1 } = w.d;
    const future = await period(store1.id, companyA.id, "2028-01-01", "2028-01-31", "published");
    await assign(future, w.d.emp2.id, "2028-01-10", "10:00", "15:00");
    expect((await archive(w.mgr1, store1.id, "2028-01-01", "2028-01-31")).shifts).toHaveLength(1);
  });

  it("店舗・法人の境界: 担当外の店舗(同法人・別法人)は403で、他店舗の勤務は混ざらない", async () => {
    await seed();
    const dec = await archive(w.mgr1, w.d.store1.id, "2026-12-01", "2026-12-31");
    expect(dec.shifts.map((s) => s.date)).toEqual(["2026-12-20", "2026-12-20", "2026-12-20", "2026-12-21"]);
    expect(JSON.stringify(dec)).not.toContain(w.d.emp3.id);
    expect(JSON.stringify(dec)).not.toContain(w.d.empB.id);
    expect(await status(archive(w.mgr1, w.d.store2.id, "2026-12-01", "2026-12-31"))).toBe(403);
    expect(await status(archive(w.mgr1, w.d.storeB.id, "2026-12-01", "2026-12-31"))).toBe(403);
    expect(await status(archive(w.mgrB, w.d.store1.id, "2026-12-01", "2026-12-31"))).toBe(403);
  });

  it("役割: 従業員・給与担当は403。従業員用の team-shifts は店長の権限では広がらない", async () => {
    await seed();
    const q = new URLSearchParams({ storeId: w.d.store1.id, from: "2026-12-01", to: "2026-12-31" });
    expect(await status(dispatch(db, w.emp1, "GET", "manager/published-shifts", q, null))).toBe(403);
    expect(await status(dispatch(db, w.payA, "GET", "manager/published-shifts", q, null))).toBe(403);
    expect(await status(dispatch(db, w.mgr1, "GET", "employee/team-shifts", new URLSearchParams({ from: "2026-12-01", to: "2026-12-31" }), null))).toBe(403);
    const ok = await dispatch(db, w.mgr1, "GET", "manager/published-shifts", q, null);
    expect(ok.kind === "json" && (ok.data as { shifts: unknown[] }).shifts).toHaveLength(4);
  });

  it("日付の範囲は1回の取得の日数だけを制限する(62日まで。逆順・不正・欠落は400)", async () => {
    await seed();
    expect((await archive(w.mgr1, w.d.store1.id, "2026-12-01", "2027-01-31")).from).toBe("2026-12-01");
    for (const [from, to] of [["2026-12-01", "2027-02-01"], ["2026-12-31", "2026-12-01"], ["2026-02-30", "2026-03-01"], ["", ""]]) {
      expect(await status(archive(w.mgr1, w.d.store1.id, from, to)), `${from}..${to}`).toBe(400);
    }
  });

  it("従業員の team-shifts も過去の公開済みを制限なく返す(12か月より前)", async () => {
    const { companyA, store1 } = w.d;
    const old = await period(store1.id, companyA.id, "2023-05-01", "2023-05-31", "published");
    await assign(old, w.d.emp1.id, "2023-05-02", "09:00", "13:00");
    const r = await team(w.emp1, "2023-05-01", "2023-05-31");
    expect(r.mine.map((m) => m.date)).toEqual(["2023-05-02"]);
  });
});
