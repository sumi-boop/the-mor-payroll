/**
 * 公開後の勤務希望の提出と、公開済みの期間の中の「未公開の下書き」(ShiftAssignment.isDraft)。標準の接続ロール(RLS有効)の実DBで確認する。
 * 期間: 本店 2026-12-14(月)〜12-20(日)。emp1/emp2 は本店の所属。
 *  - 公開中の勤務は、希望の提出・変更・取り消しで変更・削除・再公開・通知されない(自動反映で作られたものも)。
 *  - 公開後の希望は、空いている日の未公開の下書きにだけ反映する。
 *  - 未公開の下書きは、従業員の一覧・人数・店長の公開履歴・代打・勤怠・打刻のどこにも出ない。
 *  - 通常の再公開は下書きを公開しない。明示的な確定(confirmDrafts)だけが公開し、そのときだけ版・履歴・通知を残す。
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { dispatch } from "@/lib/talmo/api";
import type { Actor } from "@/lib/talmo/authz";
import * as att from "@/lib/talmo/services/attendance";
import * as shift from "@/lib/talmo/services/shift";
import * as vis from "@/lib/talmo/services/shiftVisibility";
import { parseJst, shiftInstants } from "@/lib/talmo/time";
import { admin, db, disconnectAll, freshWorld, qrPunch, type World } from "./fixture";

let w: World;
beforeEach(async () => { w = await freshWorld(); });
afterAll(disconnectAll);

const s1 = () => w.d.store1.id;
const START = "2026-12-14";
const END = "2026-12-20";
const REPUBLISH_NOW = new Date("2026-12-10T00:00:00+09:00"); // 代打の「開始前」判定用(どの勤務よりも前)

const rows = (periodId: string, employeeId?: string) =>
  admin.shiftAssignment.findMany({ where: { periodId, ...(employeeId ? { employeeId } : {}) }, orderBy: [{ date: "asc" }, { slot: "asc" }] });
const row = (periodId: string, employeeId: string, date: string, slot = 1) =>
  admin.shiftAssignment.findUnique({ where: { periodId_employeeId_date_slot: { periodId, employeeId, date, slot } } });
const notices = (userId: string, type = "shift_changed") => admin.notification.count({ where: { recipientUserId: userId, type } });
const publications = (periodId: string) => admin.shiftPublication.findMany({ where: { periodId }, orderBy: { version: "asc" } });
const wish = (actor: Actor, periodId: string, date: string, kind: "work" | "off" | "standby", startTime = "10:00", endTime = "15:00") =>
  shift.submitPreferences(db, actor, { periodId, items: [{ date, kind, ...(kind === "off" ? {} : { startTime, endTime }) }] });

/**
 * 公開済みの期間(第1版)。
 *  - emp2: 12/15 は公開前の希望(09:00-13:00)から自動で作られた公開中の勤務(fromPreference)
 *  - emp1: 12/16 は店長が作った公開中の勤務
 */
async function publishedPeriod() {
  const period = await shift.createPeriod(db, w.mgr1, { storeId: s1(), startDate: START, endDate: END });
  await wish(w.emp2, period.id, "2026-12-15", "work", "09:00", "13:00");
  await shift.saveAssignment(db, w.mgr1, { periodId: period.id, employeeId: w.d.emp1.id, date: "2026-12-16", startTime: "10:00", endTime: "15:00" });
  await shift.publishPeriod(db, w.mgr1, { periodId: period.id });
  return period;
}

describe("公開後の勤務希望の提出", () => {
  it("公開済みの期間でも、勤務・休み・応援可能の希望を提出・変更できる(APIも同じ)", async () => {
    const period = await publishedPeriod();
    await wish(w.emp2, period.id, "2026-12-18", "work");
    await wish(w.emp2, period.id, "2026-12-19", "off");
    await wish(w.emp2, period.id, "2026-12-20", "standby", "11:00", "16:00");
    await wish(w.emp2, period.id, "2026-12-18", "work", "11:00", "16:00");
    const kinds = (await admin.shiftPreference.findMany({ where: { periodId: period.id, employeeId: w.d.emp2.id }, orderBy: { date: "asc" } })).map((p) => `${p.date}:${p.kind}:${p.startTime}`);
    expect(kinds).toEqual(["2026-12-15:work:09:00", "2026-12-18:work:11:00", "2026-12-19:off:null", "2026-12-20:standby:11:00"]);
    const r = await dispatch(db, w.emp2, "POST", "employee/preferences", new URLSearchParams(), { periodId: period.id, items: [{ date: "2026-12-17", kind: "off" }] });
    expect(r.kind).toBe("json");
    // 従来どおり: 他店舗の期間・期間外の日・店舗の時間ルールは守られる
    await expect(wish(w.emp2, period.id, "2026-12-21", "off")).rejects.toMatchObject({ status: 400 });
    await expect(shift.submitPreferences(db, w.empB, { periodId: period.id, items: [{ date: "2026-12-17", kind: "off" }] })).rejects.toMatchObject({ status: 404 });
  });

  it("公開中の勤務(自動反映で作られたものを含む)は、希望を変更・取り消しても変更・削除・再公開・通知されない", async () => {
    const period = await publishedPeriod();
    const before = await row(period.id, w.d.emp2.id, "2026-12-15");
    expect(before).toMatchObject({ fromPreference: true, isDraft: false });
    const versionBefore = (await admin.shiftPeriod.findUniqueOrThrow({ where: { id: period.id } })).publishedVersion;
    const publicationsBefore = (await publications(period.id)).length;
    const logsBefore = await admin.shiftChangeLog.count({ where: { periodId: period.id } });
    const noticesBefore = await admin.notification.count();

    await wish(w.emp2, period.id, "2026-12-15", "work", "13:00", "18:00"); // 別の時間へ
    await wish(w.emp2, period.id, "2026-12-15", "off"); // 休みへ(取り消し)
    await wish(w.emp1, period.id, "2026-12-16", "off"); // 店長が作った公開中の勤務の日に休み希望

    const after = await row(period.id, w.d.emp2.id, "2026-12-15");
    expect(after).toMatchObject({ id: before!.id, isDraft: false, fromPreference: true });
    expect(after!.startAt).toEqual(before!.startAt);
    expect(after!.endAt).toEqual(before!.endAt);
    expect(after!.updatedAt).toEqual(before!.updatedAt);
    expect((await row(period.id, w.d.emp1.id, "2026-12-16"))).toMatchObject({ isDraft: false });
    expect((await admin.shiftPeriod.findUniqueOrThrow({ where: { id: period.id } })).publishedVersion).toBe(versionBefore);
    expect((await publications(period.id)).length).toBe(publicationsBefore);
    expect(await admin.shiftChangeLog.count({ where: { periodId: period.id } })).toBe(logsBefore);
    expect(await admin.notification.count()).toBe(noticesBefore);
    // 店長の表には、更新した希望が公開中の勤務と並んで見える(店長が判断する)
    const board = await shift.getStoreBoard(db, w.mgr1, period.id);
    expect(board.preferences.find((p) => p.employeeId === w.d.emp2.id && p.date === "2026-12-15")).toMatchObject({ kind: "off" });
    expect(board.preferences.find((p) => p.employeeId === w.d.emp1.id && p.date === "2026-12-16")).toMatchObject({ kind: "off" });
    expect(board.assignments.filter((a) => a.date === "2026-12-15" || a.date === "2026-12-16").every((a) => a.isDraft === false)).toBe(true);
  });

  it("空いている日の勤務希望は、未公開の下書きにだけ反映する(公開版・通知・従業員の一覧は変わらない)。変更・取り消しに追従する", async () => {
    const period = await publishedPeriod();
    const version = (await admin.shiftPeriod.findUniqueOrThrow({ where: { id: period.id } })).publishedVersion;
    const noticesBefore = await admin.notification.count();

    await wish(w.emp2, period.id, "2026-12-17", "work", "10:00", "15:00");
    expect(await row(period.id, w.d.emp2.id, "2026-12-17")).toMatchObject({ isDraft: true, fromPreference: true });
    await wish(w.emp2, period.id, "2026-12-17", "work", "11:00", "16:00"); // 変更に追従
    const moved = await row(period.id, w.d.emp2.id, "2026-12-17");
    expect(moved).toMatchObject({ isDraft: true });
    expect(moved!.startAt).toEqual(shiftInstants("2026-12-17", "11:00", "16:00").startAt);
    await wish(w.emp2, period.id, "2026-12-17", "off"); // 取り消し(休み)で下書きも消える
    expect(await row(period.id, w.d.emp2.id, "2026-12-17")).toBeNull();
    await wish(w.emp2, period.id, "2026-12-18", "standby", "10:00", "15:00"); // 応援可能は勤務を作らない
    expect(await row(period.id, w.d.emp2.id, "2026-12-18")).toBeNull();
    await wish(w.emp2, period.id, "2026-12-19", "work"); // 残しておく下書き

    expect((await admin.shiftPeriod.findUniqueOrThrow({ where: { id: period.id } })).publishedVersion).toBe(version);
    expect(await admin.notification.count()).toBe(noticesBefore);
    expect((await publications(period.id)).length).toBe(1);
    expect(JSON.parse((await publications(period.id))[0].snapshotJson)).toHaveLength(2); // 公開版に下書きは入らない
  });

  it("店長が作った下書き・公開中の勤務のある日は、希望で上書きされない。店長が削除した下書きも復活しない", async () => {
    const period = await publishedPeriod();
    await shift.saveAssignment(db, w.mgr1, { periodId: period.id, employeeId: w.d.emp2.id, date: "2026-12-17", startTime: "08:00", endTime: "12:00", draft: true });
    const manual = await row(period.id, w.d.emp2.id, "2026-12-17");
    expect(manual).toMatchObject({ isDraft: true, fromPreference: false });
    await wish(w.emp2, period.id, "2026-12-17", "work", "14:00", "18:00");
    await wish(w.emp2, period.id, "2026-12-17", "off");
    expect((await row(period.id, w.d.emp2.id, "2026-12-17"))!.startAt).toEqual(manual!.startAt);

    // 下書きを削除すると、同じ日の希望の再提出でも復活しない
    await wish(w.emp2, period.id, "2026-12-19", "work");
    await shift.deleteAssignment(db, w.mgr1, { periodId: period.id, employeeId: w.d.emp2.id, date: "2026-12-19" });
    await wish(w.emp2, period.id, "2026-12-19", "work", "11:00", "14:00");
    expect(await row(period.id, w.d.emp2.id, "2026-12-19")).toBeNull();

    // 公開中の勤務が(別の枠にでも)ある日は、下書きを作らない
    const second = shiftInstants("2026-12-20", "09:00", "12:00");
    await admin.shiftAssignment.create({ data: { companyId: w.d.companyA.id, periodId: period.id, storeId: s1(), employeeId: w.d.emp1.id, date: "2026-12-20", slot: 2, ...second } });
    await wish(w.emp1, period.id, "2026-12-20", "work", "13:00", "18:00");
    expect((await rows(period.id, w.d.emp1.id)).filter((r) => r.date === "2026-12-20")).toHaveLength(1);
  });
});

describe("未公開の下書きは公開の範囲に出ない", () => {
  it("従業員の自分・チームの一覧、人数、店長の公開履歴、代打、勤怠、打刻のどれにも使われない", async () => {
    const period = await publishedPeriod();
    await admin.store.update({ where: { id: s1() }, data: { employeeShiftVisibility: "team_names" } });
    await wish(w.emp2, period.id, "2026-12-17", "work", "10:00", "15:00"); // emp2 の下書き
    await shift.saveAssignment(db, w.mgr1, { periodId: period.id, employeeId: w.d.emp1.id, date: "2026-12-18", startTime: "09:00", endTime: "13:00", draft: true }); // emp1 の下書き
    const draftIds = (await rows(period.id)).filter((r) => r.isDraft).map((r) => r.id);
    expect(draftIds).toHaveLength(2);

    const range = { from: START, to: END };
    for (const actor of [w.emp2, w.emp1]) {
      const mine = await shift.getMyShifts(db, actor, range);
      expect(mine.map((m) => m.id).filter((id) => draftIds.includes(id))).toEqual([]);
      const teamView = await vis.getTeamShifts(db, actor, { from: START, to: END });
      expect(teamView.mine.map((m) => m.id).filter((id) => draftIds.includes(id))).toEqual([]);
      expect(teamView.mine.some((m) => m.date === "2026-12-17" || m.date === "2026-12-18")).toBe(false);
      expect(teamView.team.some((t) => t.date === "2026-12-17" || t.date === "2026-12-18")).toBe(false);
    }
    await admin.store.update({ where: { id: s1() }, data: { employeeShiftVisibility: "counts_only" } });
    const counts = (await vis.getTeamShifts(db, w.emp1, range)).counts;
    expect(counts.filter((c) => c.date === "2026-12-17" || c.date === "2026-12-18")).toEqual([]);
    expect(counts.map((c) => c.date)).toEqual(["2026-12-15", "2026-12-16"]);
    const history = await vis.getManagerPublishedShifts(db, w.mgr1, { storeId: s1(), ...range });
    expect(history.shifts.map((s) => s.date)).toEqual(["2026-12-15", "2026-12-16"]);

    // 代打: 下書きは対象にできず、一覧にも出ない
    const draft = (await rows(period.id, w.d.emp2.id)).find((r) => r.isDraft)!;
    await expect(shift.createCover(db, w.emp2, { assignmentId: draft.id }, REPUBLISH_NOW)).rejects.toMatchObject({ status: 404 });
    expect((await shift.listMyCover(db, w.emp2, REPUBLISH_NOW)).shifts.map((s) => s.id)).not.toContain(draft.id);
    // 勤怠: 下書きだけの日は予定にならない
    const board = await att.getAttendanceBoard(db, w.mgr1, { storeId: s1(), from: START, to: END });
    expect(board.rows.filter((r) => r.workDate === "2026-12-17" || r.workDate === "2026-12-18")).toEqual([]);
    // 打刻: 下書きの日の打刻は「シフトなし」として確認待ちになる
    await qrPunch(w.emp2, { type: "clock_in", storeId: s1() }, parseJst("2026-12-17", "10:00"));
    expect(await admin.punchReview.findMany({ where: { employeeId: w.d.emp2.id, workDate: "2026-12-17" } })).toMatchObject([{ reason: "no_shift" }]);
  });
});

describe("店長の下書きと、明示的な確定", () => {
  it("新しい枠を下書きで保存・編集・削除しても、公開版・履歴の公開・通知は動かない。公開中の勤務は下書きに戻せない", async () => {
    const period = await publishedPeriod();
    const version = (await admin.shiftPeriod.findUniqueOrThrow({ where: { id: period.id } })).publishedVersion;
    const noticesBefore = await admin.notification.count();
    const save = (extra: Record<string, unknown>) => shift.saveAssignment(db, w.mgr1, { periodId: period.id, employeeId: w.d.emp2.id, date: "2026-12-18", startTime: "09:00", endTime: "13:00", ...extra });

    const created = await save({ draft: true });
    expect(created).toMatchObject({ draft: true, version });
    await save({ startTime: "10:00", endTime: "14:00" }); // draft 省略 = 下書きのまま更新
    expect(await row(period.id, w.d.emp2.id, "2026-12-18")).toMatchObject({ isDraft: true, fromPreference: false });
    await save({ draft: true, startTime: "10:00", endTime: "15:00" });
    await shift.deleteAssignment(db, w.mgr1, { periodId: period.id, employeeId: w.d.emp2.id, date: "2026-12-18" });
    expect(await row(period.id, w.d.emp2.id, "2026-12-18")).toBeNull();

    expect((await admin.shiftPeriod.findUniqueOrThrow({ where: { id: period.id } })).publishedVersion).toBe(version);
    expect((await publications(period.id)).length).toBe(1);
    expect(await admin.notification.count()).toBe(noticesBefore);
    // 公開中の勤務は下書きへ戻せない(公開の取り消しにはならない)
    await expect(shift.saveAssignment(db, w.mgr1, { periodId: period.id, employeeId: w.d.emp1.id, date: "2026-12-16", startTime: "10:00", endTime: "15:00", draft: true })).rejects.toMatchObject({ status: 409 });
    expect(await row(period.id, w.d.emp1.id, "2026-12-16")).toMatchObject({ isDraft: false });
    // 公開済みの期間では、draft を省略した新しい枠は非公開の下書き。公開するには draft:false の明示が必要
    await save({});
    expect(await row(period.id, w.d.emp2.id, "2026-12-18")).toMatchObject({ isDraft: true });
    expect((await admin.shiftPeriod.findUniqueOrThrow({ where: { id: period.id } })).publishedVersion).toBe(version);
    expect(await notices(w.d.users.uEmp2.id)).toBe(0);
    await save({ draft: false });
    expect(await row(period.id, w.d.emp2.id, "2026-12-18")).toMatchObject({ isDraft: false });
    expect((await admin.shiftPeriod.findUniqueOrThrow({ where: { id: period.id } })).publishedVersion).toBe(version + 1);
    expect(await notices(w.d.users.uEmp2.id)).toBe(1);
  });

  it("通常の再公開は下書きを公開しない。確定(confirmDrafts)だけが公開し、その1回だけ版・履歴・通知を残す", async () => {
    const period = await publishedPeriod();
    await wish(w.emp2, period.id, "2026-12-17", "work", "10:00", "15:00");
    await shift.saveAssignment(db, w.mgr1, { periodId: period.id, employeeId: w.d.emp1.id, date: "2026-12-18", startTime: "09:00", endTime: "13:00", draft: true });
    // 公開中の勤務の変更(保存して通知)は、同じ期間の下書きを公開しない
    await shift.saveAssignment(db, w.mgr1, { periodId: period.id, employeeId: w.d.emp1.id, date: "2026-12-16", startTime: "10:00", endTime: "16:00" });
    // 通常の再公開も同じ
    const republished = await shift.publishPeriod(db, w.mgr1, { periodId: period.id });
    expect(republished).toMatchObject({ version: 3, pendingDrafts: 2 });
    for (const p of await publications(period.id)) {
      expect(JSON.parse(p.snapshotJson).map((s: { date: string }) => s.date)).toEqual(["2026-12-15", "2026-12-16"]);
    }
    expect((await rows(period.id)).filter((r) => r.isDraft)).toHaveLength(2);

    const emp2Notices = await notices(w.d.users.uEmp2.id);
    // 確認した件数と違う(下書きが増減した)ときは公開しない
    await expect(shift.confirmDrafts(db, w.mgr1, { periodId: period.id, expectedCount: 1 })).rejects.toMatchObject({ status: 409 });
    expect((await rows(period.id)).filter((r) => r.isDraft)).toHaveLength(2);
    expect(await notices(w.d.users.uEmp2.id)).toBe(emp2Notices);
    // 他店舗の店長・従業員は確定できない
    await expect(shift.confirmDrafts(db, w.mgr2, { periodId: period.id })).rejects.toMatchObject({ status: 403 });
    await expect(shift.confirmDrafts(db, w.emp2, { periodId: period.id })).rejects.toBeTruthy();

    const confirmed = await shift.confirmDrafts(db, w.mgr1, { periodId: period.id, expectedCount: 2 });
    expect(confirmed).toEqual({ version: 4, confirmed: 2 });
    expect((await rows(period.id)).filter((r) => r.isDraft)).toEqual([]);
    expect(JSON.parse((await publications(period.id)).at(-1)!.snapshotJson)).toHaveLength(4);
    expect(await notices(w.d.users.uEmp2.id)).toBe(emp2Notices + 1);
    expect(await admin.auditLog.count({ where: { action: "shift_drafts_confirm" } })).toBe(1);
    const mine = await shift.getMyShifts(db, w.emp2, { from: START, to: END });
    expect(mine.map((m) => m.date)).toEqual(["2026-12-15", "2026-12-17"]);
    // 確定後は下書きがないので、もう一度は409。希望の更新が確定した勤務を動かさない
    await expect(shift.confirmDrafts(db, w.mgr1, { periodId: period.id })).rejects.toMatchObject({ status: 409 });
    await wish(w.emp2, period.id, "2026-12-17", "off");
    expect(await row(period.id, w.d.emp2.id, "2026-12-17")).toMatchObject({ isDraft: false });
  });

  it("確定は公開中の勤務との重複を確認する。公開前の期間では使えない。公開前の最初の公開は従来どおり全勤務を公開する", async () => {
    const period = await publishedPeriod();
    // 同じ店舗の公開中の勤務と重なる下書きは、そもそも保存できない
    await expect(shift.saveAssignment(db, w.mgr1, { periodId: period.id, employeeId: w.d.emp1.id, date: "2026-12-16", startTime: "14:00", endTime: "18:00", addSlot: true, draft: true }))
      .rejects.toMatchObject({ status: 409 });
    // 他店舗(駅前店・応援の emp1)の公開中の勤務と重なる下書きは保存できるが、確定は拒否する(公開中の勤務は変わらない)
    const other = await admin.shiftPeriod.create({ data: { companyId: w.d.companyA.id, storeId: w.d.store2.id, startDate: START, endDate: END, status: "published", publishedVersion: 1 } });
    const busy = shiftInstants("2026-12-17", "13:00", "18:00");
    const busyRow = await admin.shiftAssignment.create({ data: { companyId: w.d.companyA.id, periodId: other.id, storeId: w.d.store2.id, employeeId: w.d.emp1.id, date: "2026-12-17", ...busy } });
    await shift.saveAssignment(db, w.mgr1, { periodId: period.id, employeeId: w.d.emp1.id, date: "2026-12-17", startTime: "14:00", endTime: "16:00", draft: true });
    await expect(shift.confirmDrafts(db, w.mgr1, { periodId: period.id })).rejects.toMatchObject({ status: 409 });
    expect(await row(period.id, w.d.emp1.id, "2026-12-17")).toMatchObject({ isDraft: true });
    expect((await admin.shiftPeriod.findUniqueOrThrow({ where: { id: period.id } })).publishedVersion).toBe(1);
    // 重なりを解消すると確定できる。公開中の勤務の保存(draft 省略)は、無関係な下書きに妨げられない
    await admin.shiftAssignment.delete({ where: { id: busyRow.id } });
    await shift.confirmDrafts(db, w.mgr1, { periodId: period.id, expectedCount: 1 });
    expect((await rows(period.id)).filter((r) => r.isDraft)).toEqual([]);

    const next = await shift.createPeriod(db, w.mgr1, { storeId: s1(), startDate: "2026-12-21", endDate: "2026-12-27" });
    await expect(shift.confirmDrafts(db, w.mgr1, { periodId: next.id })).rejects.toMatchObject({ status: 409 });
    await shift.saveAssignment(db, w.mgr1, { periodId: next.id, employeeId: w.d.emp1.id, date: "2026-12-22", startTime: "10:00", endTime: "15:00", draft: true }); // 公開前は draft を無視
    expect(await row(next.id, w.d.emp1.id, "2026-12-22")).toMatchObject({ isDraft: false });
    await shift.publishPeriod(db, w.mgr1, { periodId: next.id });
    expect((await shift.getMyShifts(db, w.emp1, { from: "2026-12-21", to: "2026-12-27" })).map((s) => s.date)).toEqual(["2026-12-22"]);
  });

  it("件数が同じでも下書きが差し替え・編集されたら、画面で確認した版では確定できない", async () => {
    const period = await publishedPeriod();
    const draft = (employeeId: string, startTime: string, endTime: string) => shift.saveAssignment(db, w.mgr1, { periodId: period.id, employeeId, date: "2026-12-18", startTime, endTime, draft: true });
    await draft(w.d.emp1.id, "09:00", "12:00");
    const seen = (await shift.getStoreBoard(db, w.mgr1, period.id)).draftRevision!;
    expect(seen).toMatch(/^[0-9a-f]{32}$/);
    expect((await shift.getStoreBoard(db, w.mgr1, period.id)).draftRevision).toBe(seen);
    // 編集(件数は1のまま)
    await draft(w.d.emp1.id, "09:00", "13:00");
    const edited = (await shift.getStoreBoard(db, w.mgr1, period.id)).draftRevision!;
    expect(edited).not.toBe(seen);
    await expect(shift.confirmDrafts(db, w.mgr1, { periodId: period.id, expectedCount: 1, expectedRevision: seen })).rejects.toMatchObject({ status: 409 });
    // 差し替え(削除して別の人を追加。件数は1のまま)
    await shift.deleteAssignment(db, w.mgr1, { periodId: period.id, employeeId: w.d.emp1.id, date: "2026-12-18" });
    await draft(w.d.emp2.id, "09:00", "13:00");
    await expect(shift.confirmDrafts(db, w.mgr1, { periodId: period.id, expectedCount: 1, expectedRevision: edited })).rejects.toMatchObject({ status: 409 });
    expect((await rows(period.id)).filter((r) => r.isDraft)).toHaveLength(1);
    const current = (await shift.getStoreBoard(db, w.mgr1, period.id)).draftRevision!;
    expect(await shift.confirmDrafts(db, w.mgr1, { periodId: period.id, expectedCount: 1, expectedRevision: current })).toMatchObject({ confirmed: 1 });
  });

  it("下書き専用の操作は、同時に確定されていたら公開中の勤務を編集・削除せず409になる", async () => {
    const period = await publishedPeriod();
    const base = { periodId: period.id, employeeId: w.d.emp1.id, date: "2026-12-16" };
    // emp1 の 12/16 は公開中の勤務
    await expect(shift.saveAssignment(db, w.mgr1, { ...base, startTime: "11:00", endTime: "15:00", expectedDraft: true })).rejects.toMatchObject({ status: 409 });
    await expect(shift.deleteAssignment(db, w.mgr1, { ...base, expectedDraft: true })).rejects.toMatchObject({ status: 409 });
    expect(await row(period.id, w.d.emp1.id, "2026-12-16")).toMatchObject({ isDraft: false });
    // 従来どおり(expectedDraft なし)・状態が合っていれば通る
    await shift.saveAssignment(db, w.mgr1, { ...base, startTime: "11:00", endTime: "15:00", expectedDraft: false });
    await shift.deleteAssignment(db, w.mgr1, { ...base, expectedDraft: false });
  });

  it("公開後の勤務希望が店舗の刻みに合わないときは、希望は残るが非公開の自動下書きは作らない", async () => {
    const period = await publishedPeriod();
    await admin.store.update({ where: { id: s1() }, data: { shiftTimeStepMinutes: 30 } });
    await wish(w.emp2, period.id, "2026-12-17", "work", "10:10", "15:00");
    expect(await row(period.id, w.d.emp2.id, "2026-12-17")).toBeNull();
    expect(await admin.shiftPreference.count({ where: { periodId: period.id, employeeId: w.d.emp2.id, date: "2026-12-17" } })).toBe(1);
    await wish(w.emp2, period.id, "2026-12-17", "work", "10:30", "15:00");
    expect(await row(period.id, w.d.emp2.id, "2026-12-17")).toMatchObject({ isDraft: true, fromPreference: true });
  });

  it("店長の表(board)は公開中と未公開の下書きを区別して返す", async () => {
    const period = await publishedPeriod();
    await wish(w.emp2, period.id, "2026-12-17", "work", "10:00", "15:00");
    const board = await shift.getStoreBoard(db, w.mgr1, period.id);
    expect(board.assignments.map((a) => `${a.date}:${a.isDraft}`)).toEqual(["2026-12-15:false", "2026-12-16:false", "2026-12-17:true"]);
    expect(await dispatch(db, w.emp2, "GET", "manager/board", new URLSearchParams({ periodId: period.id }), null).then(() => "ok", (e) => e.status)).toBe(403);
  });
});

describe("旧データ・移行", () => {
  it("isDraft の既定は false。既存の公開済みの勤務は何も変わらず従来どおり使われる", async () => {
    const period = await publishedPeriod();
    expect((await rows(period.id)).every((r) => r.isDraft === false)).toBe(true);
    const { startAt, endAt } = shiftInstants("2026-12-19", "09:00", "12:00");
    const legacy = await admin.shiftAssignment.create({ data: { companyId: w.d.companyA.id, periodId: period.id, storeId: s1(), employeeId: w.d.emp1.id, date: "2026-12-19", startAt, endAt } });
    expect(legacy.isDraft).toBe(false);
    expect((await shift.getMyShifts(db, w.emp1, { from: START, to: END })).map((m) => m.id)).toContain(legacy.id);
  });
});
