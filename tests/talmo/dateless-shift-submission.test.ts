/**
 * 「シフト期間」を意識させない運用(希望提出・店長のシフト表): 実DB(標準の接続ロール・RLS有効)で確認する。
 *  - 従業員は日付と勤務先だけで、いつの日でも希望を提出できる。期間が無ければ内部に暦月の期間を作る(公開・通知はしない)。
 *  - 読み取り(希望カレンダー・店長のシフト表)は、空の期間を作らない。
 *  - 旧データの期間(部分的な範囲・重なり)と重ならない範囲に作る。重なる旧データの扱いは決まっている。
 *  - 公開済みの勤務・版・履歴・通知は、新しい提出で変わらない。店舗・法人の分離と権限は従来どおり。
 *  - 同時の提出・旧来の期間作成が競合しても、期間は重複せず、複数の月にまたがる提出は全部保存か全部なしのどちらか。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { dispatch } from "@/lib/talmo/api";
import { HttpError, type Actor } from "@/lib/talmo/authz";
import * as shift from "@/lib/talmo/services/shift";
import { admin, db, disconnectAll, freshWorld, type World } from "./fixture";

let w: World;
beforeEach(async () => { w = await freshWorld(); });
afterAll(disconnectAll);

const s1 = () => w.d.store1.id;
const q = (params: Record<string, string> = {}) => new URLSearchParams(params);
const submit = (actor: Actor, body: object) => dispatch(db, actor, "POST", "employee/preferences", q(), body);
const item = (date: string, kind: "work" | "off" | "standby" = "work", startTime = "10:00", endTime = "15:00") => ({ date, kind, ...(kind === "off" ? {} : { startTime, endTime }) });
const periodsOf = (storeId = s1()) => admin.shiftPeriod.findMany({ where: { storeId }, orderBy: { startDate: "asc" } });
const ranges = async (storeId = s1()) => (await periodsOf(storeId)).map((p) => `${p.startDate}~${p.endDate}`);
const prefsOf = (employeeId: string) => admin.shiftPreference.findMany({ where: { employeeId }, orderBy: { date: "asc" } });
const rejects = async (p: Promise<unknown>, status: number) => {
  const err = await p.then(() => null, (e) => e);
  expect(err, "拒否されるはず").toBeInstanceOf(HttpError);
  expect((err as HttpError).status).toBe(status);
};
const calendar = async (actor: Actor, from: string, to: string) =>
  (await dispatch(db, actor, "GET", "employee/preference-calendar", q({ from, to }), null)).data as Awaited<ReturnType<typeof shift.getMyPreferenceCalendar>>;
const boardOn = async (actor: Actor, storeId: string, date: string) =>
  (await dispatch(db, actor, "GET", "manager/board", q({ storeId, date }), null)).data as Awaited<ReturnType<typeof shift.getStoreBoardForDate>>;

describe("期間を作らなくても、日付と勤務先だけで希望を提出できる", () => {
  it("期間が1つも無い月へ提出すると、その暦月の期間が内部に作られ、希望が保存される。締切・公開・通知・版は無い", async () => {
    expect(await periodsOf()).toHaveLength(0);
    const notifications = await admin.notification.count();
    const r = await submit(w.emp2, { storeId: s1(), items: [item("2027-02-10"), item("2027-02-11", "off")] });
    expect((r.data as { saved: number }).saved).toBe(2);

    const [period] = await periodsOf();
    expect(await ranges()).toEqual(["2027-02-01~2027-02-28"]);
    expect(period).toMatchObject({ status: "draft", publishedVersion: 0, submitDeadline: null, submitOpensAt: null, companyId: w.d.companyA.id });
    expect((await prefsOf(w.d.emp2.id)).map((p) => `${p.periodId === period.id}:${p.date}:${p.kind}`)).toEqual(["true:2027-02-10:work", "true:2027-02-11:off"]);
    // 公開前の期間: 勤務希望は店長の下書きに反映されるが、従業員には見えない。通知・公開版は作らない
    expect(await admin.notification.count()).toBe(notifications);
    expect(await admin.shiftPublication.count()).toBe(0);
    expect(await shift.getMyShifts(db, w.emp2, { from: "2027-02-01", to: "2027-02-28" })).toHaveLength(0);
    expect(await admin.auditLog.count({ where: { action: "shift_period_auto", targetId: period.id } })).toBe(1);

    // 同じ月への2回目は新しい期間を作らず、同じ日の再提出は上書き(1日1件)
    await submit(w.emp2, { storeId: s1(), items: [item("2027-02-10", "work", "11:00", "16:00")] });
    expect(await periodsOf()).toHaveLength(1);
    expect((await prefsOf(w.d.emp2.id)).filter((p) => p.date === "2027-02-10").map((p) => p.startTime)).toEqual(["11:00"]);
  });

  it("過去の日付・遠い未来の日付も提出できる。業務上の年の上限は無い(0100〜9998年)。存在しない日・技術上の範囲外・63日分は拒否する", async () => {
    await submit(w.emp2, { storeId: s1(), items: [item("2020-03-03"), item("2031-07-07", "off")] });
    expect(await ranges()).toEqual(["2020-03-01~2020-03-31", "2031-07-01~2031-07-31"]);
    await submit(w.emp2, { storeId: s1(), items: [item("1999-12-31"), item("2100-01-01", "off")] }); // 2000〜2099年の制限は無い
    for (const date of ["0099-12-31", "9999-01-01", "2027-02-29"]) await rejects(submit(w.emp2, { storeId: s1(), items: [item(date)] }), 400);
    const many = Array.from({ length: 63 }, (_, i) => item(`2027-0${1 + Math.floor(i / 28)}-${String((i % 28) + 1).padStart(2, "0")}`));
    await rejects(submit(w.emp2, { storeId: s1(), items: many }), 400);
    await rejects(submit(w.emp2, { storeId: s1(), items: [item("2027-02-10"), item("2027-02-10", "off")] }), 400); // 同じ日の重複
    await rejects(submit(w.emp2, { items: [item("2027-02-10")] }), 400); // 勤務先も期間も無い
    expect(await ranges()).toEqual(["1999-12-01~1999-12-31", "2020-03-01~2020-03-31", "2031-07-01~2031-07-31", "2100-01-01~2100-01-31"]); // 拒否された提出は期間を作らない
  });

  it("勤務希望は、新しい期間(公開前)の店長の下書きに反映されるが、従業員には公開前は見えない", async () => {
    await submit(w.emp2, { storeId: s1(), items: [item("2027-02-10", "work", "09:00", "13:00")] });
    const [period] = await periodsOf();
    const shifts = await admin.shiftAssignment.findMany({ where: { periodId: period.id } });
    expect(shifts.map((s) => `${s.employeeId}:${s.date}:${s.fromPreference}:${s.isDraft}`)).toEqual([`${w.d.emp2.id}:2027-02-10:true:false`]);
    expect(await shift.getMyShifts(db, w.emp2, { from: "2027-02-01", to: "2027-02-28" })).toHaveLength(0);
  });
});

describe("読み取り(提出画面の移動・店長のシフト表)は、空の期間を作らない", () => {
  it("希望カレンダーを何か月動かしても、期間は作られない。勤務先は所属店舗だけ", async () => {
    for (const month of ["2026-11", "2027-02", "2028-03", "2031-12"]) {
      const cal = await calendar(w.emp1, `${month}-01`, `${month}-28`);
      expect(cal.preferences).toEqual([]);
      expect(cal.periods).toEqual([]);
    }
    const cal = await calendar(w.emp1, "2027-02-01", "2027-02-28");
    expect(cal.stores.map((s) => s.name).sort()).toEqual(["架空・本店", "架空・駅前店"]); // emp1 は本店(所属)と駅前店(応援)
    expect((await calendar(w.emp3, "2027-02-01", "2027-02-28")).stores.map((s) => s.name)).toEqual(["架空・駅前店"]);
    expect(await admin.shiftPeriod.count()).toBe(0);
  });

  it("希望カレンダーの範囲は100日まで。日付が不正・逆順は400", async () => {
    await rejects(shift.getMyPreferenceCalendar(db, w.emp1, { from: "2027-01-01", to: "2027-04-11" }), 400); // 101日
    await shift.getMyPreferenceCalendar(db, w.emp1, { from: "2027-01-01", to: "2027-04-10" }); // 100日
    await rejects(shift.getMyPreferenceCalendar(db, w.emp1, { from: "2027-02-02", to: "2027-02-01" }), 400);
    await rejects(shift.getMyPreferenceCalendar(db, w.emp1, { from: "0099-01-01", to: "0099-01-10" }), 400);
  });

  it("店長が日付でシフト表を開くと、期間が無ければ『作成される範囲』の空のシフト表を返し、何も作らない", async () => {
    const board = await boardOn(w.mgr1, s1(), "2028-03-15");
    expect(board.period).toMatchObject({ id: "", startDate: "2028-03-01", endDate: "2028-03-31", status: "draft", publishedVersion: 0 });
    expect(board.created).toBe(false);
    expect(board.assignments).toEqual([]);
    expect(board.days).toHaveLength(31);
    expect(board.members.length).toBeGreaterThan(0);
    const changes = await dispatch(db, w.mgr1, "GET", "manager/changes", q({ storeId: s1(), date: "2028-03-15" }), null);
    expect(changes.data).toEqual([]);
    // 勤務の削除・下書きの確定・希望の一括反映は、期間が無い日では何も作らずに終わる
    await rejects(shift.deleteAssignment(db, w.mgr1, { storeId: s1(), employeeId: w.d.emp2.id, date: "2028-03-15" }), 404);
    await rejects(shift.confirmDrafts(db, w.mgr1, { storeId: s1(), date: "2028-03-15" }), 409);
    expect(await shift.reflectExistingPreferences(db, w.mgr1, { storeId: s1(), date: "2028-03-15" })).toEqual({ saved: 0 });
    expect(await admin.shiftPeriod.count()).toBe(0);
  });
});

describe("複数の月にまたがる提出は、すべて保存されるか、すべて保存されないか", () => {
  it("2か月にまたがる提出が通ると、それぞれの月の期間に保存される", async () => {
    await submit(w.emp2, { storeId: s1(), items: [item("2027-03-31"), item("2027-04-01", "off"), item("2027-04-02")] });
    expect(await ranges()).toEqual(["2027-03-01~2027-03-31", "2027-04-01~2027-04-30"]);
    const periodByDate = new Map((await periodsOf()).map((p) => [p.startDate, p.id]));
    expect((await prefsOf(w.d.emp2.id)).map((p) => `${p.date}:${p.periodId === periodByDate.get(p.date.slice(0, 8) + "01")}`)).toEqual(["2027-03-31:true", "2027-04-01:true", "2027-04-02:true"]);
  });

  it("後の月の1日が店舗の営業時間に合わず拒否されたら、前の月の希望も、そのために作った期間も残らない", async () => {
    await shift.setPreferenceHours(db, w.mgr1, { storeId: s1(), hours: { mode: "within", open: "09:00", close: "18:00" } });
    await rejects(submit(w.emp2, { storeId: s1(), items: [item("2027-03-31", "work", "10:00", "15:00"), item("2027-04-02", "work", "07:00", "08:00")] }), 400);
    expect(await periodsOf()).toHaveLength(0);
    expect(await prefsOf(w.d.emp2.id)).toHaveLength(0);
    expect(await admin.shiftAssignment.count()).toBe(0);
    await submit(w.emp2, { storeId: s1(), items: [item("2027-03-31", "work", "10:00", "15:00"), item("2027-04-02", "work", "10:00", "15:00")] });
    expect(await periodsOf()).toHaveLength(2);
    expect(await prefsOf(w.d.emp2.id)).toHaveLength(2);
  });
});

describe("旧データの期間(部分的な範囲・重なり)と重ならない範囲に作る", () => {
  it("旧データの前後・間の隙間に、暦月を切り詰めた期間が作られ、旧データの期間は変わらない", async () => {
    const legacy = await shift.createPeriod(db, w.mgr1, { storeId: s1(), startDate: "2027-05-10", endDate: "2027-06-08" });
    const a = await shift.createPeriod(db, w.mgr1, { storeId: s1(), startDate: "2027-08-01", endDate: "2027-08-05" });
    const b = await shift.createPeriod(db, w.mgr1, { storeId: s1(), startDate: "2027-08-20", endDate: "2027-08-31" });
    await submit(w.emp2, { storeId: s1(), items: [item("2027-05-05"), item("2027-05-20", "off"), item("2027-06-08"), item("2027-06-20"), item("2027-08-10"), item("2027-08-03", "off")] });
    expect(await ranges()).toEqual([
      "2027-05-01~2027-05-09", "2027-05-10~2027-06-08", "2027-06-09~2027-06-30", "2027-08-01~2027-08-05", "2027-08-06~2027-08-19", "2027-08-20~2027-08-31",
    ]);
    const all = await periodsOf();
    for (const [i, x] of all.entries()) for (const y of all.slice(i + 1)) expect(x.endDate < y.startDate, `${x.startDate} と ${y.startDate} が重なる`).toBe(true);
    for (const p of [legacy, a, b]) expect(await admin.shiftPeriod.findUniqueOrThrow({ where: { id: p.id } })).toMatchObject({ startDate: p.startDate, endDate: p.endDate, status: "draft" });
    const where = async (date: string) => (await admin.shiftPeriod.findUniqueOrThrow({ where: { id: (await admin.shiftPreference.findFirstOrThrow({ where: { employeeId: w.d.emp2.id, date } })).periodId } })).startDate;
    expect([await where("2027-05-05"), await where("2027-05-20"), await where("2027-06-08"), await where("2027-06-20"), await where("2027-08-10")])
      .toEqual(["2027-05-01", "2027-05-10", "2027-05-10", "2027-06-09", "2027-08-06"]);
  });

  it("店長が旧データの期間の月を日付で開くと、部分的な範囲ごとに表が分かれ、範囲の外の日付は別の表(期間が無ければ空の表)になる", async () => {
    const legacy = await shift.createPeriod(db, w.mgr1, { storeId: s1(), startDate: "2027-05-10", endDate: "2027-06-08" });
    expect((await boardOn(w.mgr1, s1(), "2027-05-20")).period).toMatchObject({ id: legacy.id, startDate: "2027-05-10", endDate: "2027-06-08" });
    expect((await boardOn(w.mgr1, s1(), "2027-06-08")).period.id).toBe(legacy.id);
    expect((await boardOn(w.mgr1, s1(), "2027-05-05")).period).toMatchObject({ id: "", startDate: "2027-05-01", endDate: "2027-05-09" });
    expect((await boardOn(w.mgr1, s1(), "2027-06-09")).period).toMatchObject({ id: "", startDate: "2027-06-09", endDate: "2027-06-30" });
    expect(await periodsOf()).toHaveLength(1);
  });

  it("期間が重なる旧データ: 開始日が新しい期間を使うが、その人の希望が既にある期間があればそこに上書きする(同じ日に2件にならない)", async () => {
    const older = await shift.createPeriod(db, w.mgr1, { storeId: s1(), startDate: "2027-09-01", endDate: "2027-09-20" });
    const newer = await shift.createPeriod(db, w.mgr1, { storeId: s1(), startDate: "2027-09-10", endDate: "2027-09-30" });
    await submit(w.emp2, { periodId: older.id, items: [item("2027-09-12")] }); // 従来の期間指定で、古い期間に希望がある
    await submit(w.emp2, { storeId: s1(), items: [item("2027-09-12", "off"), item("2027-09-15"), item("2027-09-05")] });
    const prefs = await prefsOf(w.d.emp2.id);
    expect(prefs.map((p) => `${p.date}:${p.kind}:${p.periodId === older.id ? "older" : p.periodId === newer.id ? "newer" : "?"}`)).toEqual([
      "2027-09-05:work:older", "2027-09-12:off:older", "2027-09-15:work:newer",
    ]);
    expect(await periodsOf()).toHaveLength(2); // 新しい期間は作らない
    // 読み取りも、同じ日は1件
    const cal = await calendar(w.emp2, "2027-09-01", "2027-09-30");
    expect(cal.preferences.filter((p) => p.storeId === s1()).map((p) => `${p.date}:${p.kind}`)).toEqual(["2027-09-05:work", "2027-09-12:off", "2027-09-15:work"]);
    // 管理画面の日付→表も決まっている(重なる日は開始日が新しい期間)
    expect((await boardOn(w.mgr1, s1(), "2027-09-15")).period.id).toBe(newer.id);
    expect((await boardOn(w.mgr1, s1(), "2027-09-05")).period.id).toBe(older.id);
  });
});

describe("既存の提出済みの希望・従来の期間指定は読めて、使える", () => {
  it("締切つきの旧期間の希望が、希望カレンダーにも従来の一覧(employee/periods)にも出る。従来の periodId での提出は期間内だけ", async () => {
    const legacy = await shift.createPeriod(db, w.mgr1, { storeId: s1(), startDate: "2026-12-21", endDate: "2026-12-27", submitDeadline: "2026-12-18T18:00" });
    await submit(w.emp2, { periodId: legacy.id, items: [item("2026-12-22", "work", "09:00", "13:00")] });
    const cal = await calendar(w.emp2, "2026-12-14", "2026-12-31");
    expect(cal.preferences).toEqual([{ storeId: s1(), date: "2026-12-22", kind: "work", startTime: "09:00", endTime: "13:00", note: null }]);
    expect(cal.periods).toEqual([{ storeId: s1(), startDate: "2026-12-21", endDate: "2026-12-27", status: "draft" }]);
    const mine = await shift.listMyPeriods(db, w.emp2);
    expect(mine.find((p) => p.id === legacy.id)?.preferences).toHaveLength(1);
    await rejects(submit(w.emp2, { periodId: legacy.id, items: [item("2026-12-28")] }), 400); // 期間外
    // 期間内の日付を店舗+日付で出しても、その期間の同じ行を更新する(新しい期間は作らない)
    await submit(w.emp2, { storeId: s1(), items: [item("2026-12-22", "off")] });
    expect(await periodsOf()).toHaveLength(1);
    expect((await prefsOf(w.d.emp2.id)).map((p) => `${p.date}:${p.kind}`)).toEqual(["2026-12-22:off"]);
    // 従来の期間作成(スクリプト・既存の試験)は、締切つきでも同じ契約で使える
    expect(legacy.submitDeadline).not.toBeNull();
  });
});

describe("公開済みのシフトは、新しい提出で変わらない", () => {
  it("公開済みの期間の日付へ提出しても、公開中の勤務・版・履歴・通知は変わらず、新しい勤務希望は未公開の下書きにだけ入る", async () => {
    const period = await shift.createPeriod(db, w.mgr1, { storeId: s1(), startDate: "2026-12-14", endDate: "2026-12-20" });
    await shift.saveAssignment(db, w.mgr1, { periodId: period.id, employeeId: w.d.emp1.id, date: "2026-12-16", startTime: "10:00", endTime: "15:00" });
    await shift.publishPeriod(db, w.mgr1, { periodId: period.id });
    const snapshot = async () => ({
      assignments: (await admin.shiftAssignment.findMany({ where: { periodId: period.id }, orderBy: { id: "asc" } })).map((a) => [a.id, a.employeeId, a.date, a.startAt.toISOString(), a.endAt.toISOString(), a.isDraft, a.updatedAt.toISOString()]),
      period: (await admin.shiftPeriod.findUniqueOrThrow({ where: { id: period.id } })).publishedVersion,
      publications: (await admin.shiftPublication.findMany({ where: { periodId: period.id } })).map((p) => [p.version, p.snapshotJson]),
      logs: await admin.shiftChangeLog.count({ where: { periodId: period.id } }),
      notices: await admin.notification.count(),
    });
    const before = await snapshot();
    expect(before.period).toBe(1);

    // emp1 は、公開中の勤務がある日と、空いている日の両方へ提出する(店舗+日付)
    await submit(w.emp1, { storeId: s1(), items: [item("2026-12-16", "off"), item("2026-12-18", "work", "12:00", "17:00")] });
    const after = await snapshot();
    expect(await periodsOf()).toHaveLength(1); // 公開済みの期間の範囲内なので、新しい期間は作らない
    const draft = await admin.shiftAssignment.findFirstOrThrow({ where: { periodId: period.id, employeeId: w.d.emp1.id, date: "2026-12-18" } });
    expect(draft).toMatchObject({ isDraft: true, fromPreference: true });
    // 公開中の勤務(12/16)・版・公開履歴・通知は変わらない。変わるのは未公開の下書き(12/18)とその履歴だけ
    expect(after.assignments.filter((a) => a[2] !== "2026-12-18")).toEqual(before.assignments);
    expect({ ...after, assignments: undefined, logs: undefined }).toEqual({ ...before, assignments: undefined, logs: undefined });
    expect(after.logs).toBe(before.logs + 1);
    expect((await shift.getMyShifts(db, w.emp1, { from: "2026-12-14", to: "2026-12-20" })).map((s) => s.date)).toEqual(["2026-12-16"]); // 下書きは従業員に見えない
    // 公開済みの期間は希望カレンダーで公開済みと分かる
    expect((await calendar(w.emp1, "2026-12-14", "2026-12-20")).periods).toEqual([{ storeId: s1(), startDate: "2026-12-14", endDate: "2026-12-20", status: "published" }]);
  });

  it("店長の日付ベースの保存・公開: 期間が無い日の最初の保存で期間が作られ、公開は明示的に押したときだけ(通知・版は公開時に1回)", async () => {
    const notices = await admin.notification.count();
    const saved = await shift.saveAssignment(db, w.mgr1, { storeId: s1(), employeeId: w.d.emp2.id, date: "2027-02-10", startTime: "09:00", endTime: "13:00" });
    expect(saved.version).toBe(0);
    expect(await ranges()).toEqual(["2027-02-01~2027-02-28"]);
    const board = await boardOn(w.mgr1, s1(), "2027-02-20"); // 同じ月の別の日でも、作られた期間のシフト表
    expect(board.created).toBe(true);
    expect(board.assignments.map((a) => a.date)).toEqual(["2027-02-10"]);
    expect(await admin.notification.count()).toBe(notices); // 作っただけでは公開も通知もしない
    expect(await admin.shiftPublication.count()).toBe(0);

    await shift.saveAssignment(db, w.mgr1, { storeId: s1(), employeeId: w.d.emp2.id, date: "2027-02-11", startTime: "09:00", endTime: "13:00" });
    expect(await periodsOf()).toHaveLength(1);
    expect(await shift.getMyShifts(db, w.emp2, { from: "2027-02-01", to: "2027-02-28" })).toHaveLength(0);

    const published = await shift.publishPeriod(db, w.mgr1, { storeId: s1(), date: "2027-02-01" });
    expect(published.version).toBe(1);
    expect((await shift.getMyShifts(db, w.emp2, { from: "2027-02-01", to: "2027-02-28" })).map((s) => s.date)).toEqual(["2027-02-10", "2027-02-11"]);
    expect(await admin.notification.count({ where: { type: "shift_published" } })).toBeGreaterThan(0);
    // 別の月は何も作らず、公開もされない
    expect((await boardOn(w.mgr1, s1(), "2027-03-05")).period.id).toBe("");
    expect(await periodsOf()).toHaveLength(1);
  });

  it("従来の periodId での保存・期間外の日付の拒否は変わらない", async () => {
    const period = await shift.createPeriod(db, w.mgr1, { storeId: s1(), startDate: "2026-12-14", endDate: "2026-12-20" });
    await shift.saveAssignment(db, w.mgr1, { periodId: period.id, employeeId: w.d.emp2.id, date: "2026-12-15", startTime: "09:00", endTime: "13:00" });
    await rejects(shift.saveAssignment(db, w.mgr1, { periodId: period.id, employeeId: w.d.emp2.id, date: "2026-12-21", startTime: "09:00", endTime: "13:00" }), 400);
    expect(await periodsOf()).toHaveLength(1);
  });
});

describe("店舗・法人の分離と権限", () => {
  it("所属していない店舗・別法人の店舗へは提出できず(404)、期間も作られない", async () => {
    await rejects(submit(w.emp3, { storeId: s1(), items: [item("2027-02-10")] }), 404); // emp3 は駅前店だけ
    await rejects(submit(w.empB, { storeId: s1(), items: [item("2027-02-10")] }), 404); // 別法人
    await rejects(submit(w.emp2, { storeId: w.d.storeB.id, items: [item("2027-02-10")] }), 404);
    await rejects(submit(w.emp2, { storeId: w.d.store2.id, items: [item("2027-02-10")] }), 404); // emp2 は本店だけ
    expect(await admin.shiftPeriod.count()).toBe(0);
    // 応援先(emp1 の駅前店)へは出せる。期間は駅前店に作られ、本店には作られない
    await submit(w.emp1, { storeId: w.d.store2.id, items: [item("2027-02-10")] });
    expect(await ranges(w.d.store2.id)).toEqual(["2027-02-01~2027-02-28"]);
    expect(await periodsOf(s1())).toHaveLength(0);
  });

  it("店長は担当店舗の日付でだけシフト表を開いて保存できる。従業員は店長の画面を使えない", async () => {
    await rejects(shift.getStoreBoardForDate(db, w.mgr2, { storeId: s1(), date: "2027-02-10" }), 403);
    await rejects(shift.getStoreBoardForDate(db, w.mgrB, { storeId: s1(), date: "2027-02-10" }), 403);
    await rejects(shift.saveAssignment(db, w.mgr1, { storeId: w.d.store2.id, employeeId: w.d.emp3.id, date: "2027-02-10", startTime: "09:00", endTime: "13:00" }), 403);
    await rejects(shift.saveAssignment(db, w.mgr1, { storeId: s1(), employeeId: w.d.emp3.id, date: "2027-02-10", startTime: "09:00", endTime: "13:00" }), 403); // 本店の所属ではないスタッフ
    await rejects(dispatch(db, w.emp1, "GET", "manager/board", q({ storeId: s1(), date: "2027-02-10" }), null), 403);
    await rejects(dispatch(db, w.mgr1, "POST", "manager/publish", q(), { storeId: w.d.store2.id, date: "2027-02-10" }), 403);
    await rejects(dispatch(db, w.mgr1, "POST", "manager/publish", q(), { storeId: s1() }), 400); // 日付が無い
    expect(await admin.shiftPeriod.count()).toBe(0);
  });
});

describe("同時の書き込み", () => {
  it("同じ店舗・同じ新しい月への同時の提出で、期間は1つだけ作られ、全員の希望が保存される", async () => {
    const actors = [w.emp1, w.emp2, w.emp4];
    const results = await Promise.allSettled(
      [...actors, ...actors].map((a, i) => submit(a, { storeId: s1(), items: [item(`2027-11-${String(5 + i).padStart(2, "0")}`), item("2027-11-30", "off")] })),
    );
    expect(results.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason)).toEqual([]);
    expect(await ranges()).toEqual(["2027-11-01~2027-11-30"]);
    expect(await admin.shiftPreference.count()).toBe(3 * 2 + 3); // 各人: 5日+月末(重複は上書き)、同じ人が2回出した日は上書き
  });

  it("同時の提出と従来の期間作成が競合しても、期間は重ならず、提出も作成も失敗(500)しない", async () => {
    const results = await Promise.allSettled([
      shift.createPeriod(db, w.mgr1, { storeId: s1(), startDate: "2027-12-01", endDate: "2027-12-15" }),
      submit(w.emp2, { storeId: s1(), items: [item("2027-12-05")] }),
      submit(w.emp4, { storeId: s1(), items: [item("2027-12-20")] }),
      shift.createPeriod(db, w.mgr1, { storeId: s1(), startDate: "2027-12-01", endDate: "2027-12-31" }),
    ]);
    for (const r of results) {
      if (r.status === "rejected") expect((r.reason as HttpError).status, String(r.reason)).toBe(409); // 同じ開始日の別の範囲だけ
    }
    expect(results[1].status).toBe("fulfilled");
    expect(results[2].status).toBe("fulfilled");
    const all = await periodsOf();
    for (const [i, x] of all.entries()) for (const y of all.slice(i + 1)) expect(x.endDate < y.startDate, `${x.startDate}~${x.endDate} と ${y.startDate}~${y.endDate}`).toBe(true);
    for (const [date, who] of [["2027-12-05", w.d.emp2.id], ["2027-12-20", w.d.emp4.id]] as const) {
      const pref = await admin.shiftPreference.findFirstOrThrow({ where: { employeeId: who, date }, include: { period: true } });
      expect(pref.period.startDate <= date && date <= pref.period.endDate).toBe(true);
    }
  });

  it("期間A・Bをまたぐ提出と、Bだけの提出が同時でも、ロックの順序が逆にならずデッドロックしない", async () => {
    await shift.createPeriod(db, w.mgr1, { storeId: s1(), startDate: "2027-12-01", endDate: "2027-12-15" });
    await shift.createPeriod(db, w.mgr1, { storeId: s1(), startDate: "2027-12-16", endDate: "2027-12-31" });
    const jobs = Array.from({ length: 6 }, (_, i) => [
      submit(w.emp1, { storeId: s1(), items: [item("2027-12-03"), item(`2027-12-${20 + i}`)] }),
      submit(w.emp2, { storeId: s1(), items: [item(`2027-12-${20 + i}`)] }),
    ]).flat();
    const results = await Promise.allSettled(jobs);
    expect(results.filter((x) => x.status === "rejected").map((x) => (x as PromiseRejectedResult).reason)).toEqual([]);
  });

  it("まだ作られていない空のシフト表は公開できず、期間も作られない", async () => {
    await rejects(shift.publishPeriod(db, w.mgr1, { storeId: s1(), date: "2029-05-10" }), 400);
    expect(await periodsOf()).toHaveLength(0);
  });

  it("同時の店長の保存(日付ベース)も、期間は1つだけ作られる", async () => {
    const save = (employeeId: string, date: string) => shift.saveAssignment(db, w.mgr1, { storeId: s1(), employeeId, date, startTime: "09:00", endTime: "13:00" });
    const results = await Promise.allSettled([save(w.d.emp1.id, "2028-01-04"), save(w.d.emp2.id, "2028-01-05"), save(w.d.emp4.id, "2028-01-06")]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
    expect(await ranges()).toEqual(["2028-01-01~2028-01-31"]);
    expect(await admin.shiftAssignment.count()).toBe(3);
  });
});

describe("画面から期間の作成・選択・締切が無くなっている(静的)", () => {
  const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");

  it("従業員ホームは過去の締切を促さない(期間一覧も読まない)", () => {
    const home = read("src/app/(talmo)/talmo/employee/employee-home.tsx");
    expect(home).not.toMatch(/submitDeadline|締切|employee\/periods|home-pref-pending|pendingPrefs/);
    expect(home).toContain("希望を出す");
  });

  it("店長の画面に、シフト期間の選択・追加・締切の入力欄が無く、日付と店舗でシフト表を開く。勤怠の期間指定は残る", () => {
    const manager = read("src/app/(talmo)/talmo/manager/manager-app.tsx");
    expect(manager).not.toMatch(/mgr-period|期間を追加|期間を作成|シフト期間の追加|NewPeriod|np-start|np-deadline|manager\/periods|period-deadline|submitDeadline/);
    expect(manager).toContain("manager/board?${query}");
    expect(manager).toContain("shift-jump-date");
    // 勤怠(確認・修正申請・締め)の日付範囲と、締めのAPI(manager/close)は従来どおり
    expect(manager).toContain("mgr-range-start");
    expect(manager).toContain('"manager/close"');
    expect(manager).toContain("manager/attendance?storeId=${storeId}&from=${period.startDate}&to=${period.endDate}");
  });

  it("従来の期間指定のAPI(manager/periods・period-deadline・employee/periods)はルート表に残っている", () => {
    const api = read("src/lib/talmo/api.ts");
    for (const route of ['"POST manager/periods"', '"POST manager/period-deadline"', '"GET employee/periods"']) expect(api).toContain(route);
  });
});
