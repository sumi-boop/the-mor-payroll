/**
 * シフト表の空きの行から法定休日にする操作(requireEmptyDay)と、指定した日を自動配置から守る動き。標準の接続ロール(RLS有効)の実DBで確認する。
 * 暦(2026年12月): 12/14(月)〜12/20(日)の下書き期間。12/16は水曜。前週(12/7〜12/13)に本店の勤務がある。
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { dispatch } from "@/lib/talmo/api";
import type { Actor } from "@/lib/talmo/authz";
import * as pay from "@/lib/talmo/services/payroll";
import * as shift from "@/lib/talmo/services/shift";
import * as staffing from "@/lib/talmo/services/staffing";
import { shiftInstants } from "@/lib/talmo/time";
import { admin, db, disconnectAll, freshWorld, type World } from "./fixture";

let w: World;
beforeEach(async () => { w = await freshWorld(); });
afterAll(disconnectAll);

const DAY = "2026-12-16";
const DATES = ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20"];
const s1 = () => w.d.store1.id;

async function call<T = unknown>(actor: Actor, method: string, p: string, body?: unknown, query?: Record<string, string>) {
  const r = await dispatch(db, actor, method, p, new URLSearchParams(query), body);
  if (r.kind !== "json") throw new Error("JSON応答が必要です");
  return r.data as T;
}
/** シフト表の空きの行から(requireEmptyDay あり) */
const markFromRow = (actor: Actor, employeeId: string, date = DAY, storeId = s1()) =>
  call(actor, "POST", "manager/legal-holidays", { storeId, employeeId, date, legal: true, requireEmptyDay: true });
const clear = (actor: Actor, employeeId: string, date = DAY) =>
  call(actor, "POST", "manager/legal-holidays", { storeId: s1(), employeeId, date, legal: false });
const configureHolidayRule = (holidayRule: "employee" | "weekday") =>
  pay.setPayRule(db, w.payA, { weekStartDay: 1, holidayRule, legalHolidayWeekday: holidayRule === "weekday" ? 0 : null, roundingMode: "round", roundingScope: "month_item" });
const holidayCount = (employeeId: string, date = DAY) => admin.employeeLegalHoliday.count({ where: { employeeId, date } });
const assignedDates = async (employeeId: string, periodId: string) =>
  (await admin.shiftAssignment.findMany({ where: { employeeId, periodId }, orderBy: { date: "asc" } })).map((a) => a.date);
const submitAll = (actor: Actor, periodId: string) =>
  shift.submitPreferences(db, actor, { periodId, items: DATES.map((date) => ({ date, kind: "work", startTime: "10:00", endTime: "15:00" })) });

async function setup() {
  const { companyA } = w.d;
  const previous = await admin.shiftPeriod.create({ data: { companyId: companyA.id, storeId: s1(), startDate: "2026-12-07", endDate: "2026-12-13", status: "draft" } });
  const { startAt, endAt } = shiftInstants("2026-12-09", "09:00", "13:00");
  await admin.shiftAssignment.create({ data: { companyId: companyA.id, periodId: previous.id, storeId: s1(), employeeId: w.d.emp1.id, date: "2026-12-09", startAt, endAt } });
  await admin.fixedShift.create({ data: { companyId: companyA.id, employeeId: w.d.emp1.id, storeId: s1(), weekday: 3, startTime: "09:00", endTime: "13:00" } });
  const period = await shift.createPeriod(db, w.mgr1, { storeId: s1(), startDate: "2026-12-14", endDate: "2026-12-20" });
  await configureHolidayRule("employee");
  return period;
}

describe("空きの行からの指定", () => {
  it("全日に勤務希望を出していても、勤務のない日だけ指定でき、希望は消えない。下書きは先に外す", async () => {
    const period = await setup();
    await submitAll(w.emp2, period.id); // 希望から下書きが全日できる
    expect(await assignedDates(w.d.emp2.id, period.id)).toEqual(DATES);
    // 下書きが残っている日は指定できない(希望は残る)。理由は他店舗の内容を含まない固定文言
    await expect(markFromRow(w.mgr1, w.d.emp2.id)).rejects.toMatchObject({ status: 409 });
    expect(await holidayCount(w.d.emp2.id)).toBe(0);
    // 既存の削除操作で下書きを外すと指定できる。希望・他の日の下書きはそのまま
    await shift.deleteAssignment(db, w.mgr1, { periodId: period.id, employeeId: w.d.emp2.id, date: DAY });
    await markFromRow(w.mgr1, w.d.emp2.id);
    await markFromRow(w.mgr1, w.d.emp2.id); // 再送は1件のまま
    expect(await holidayCount(w.d.emp2.id)).toBe(1);
    expect(await admin.shiftPreference.count({ where: { employeeId: w.d.emp2.id, periodId: period.id } })).toBe(7);
    expect(await assignedDates(w.d.emp2.id, period.id)).toEqual(DATES.filter((d) => d !== DAY));
    const listing = await call<{ dates: { employeeId: string; date: string }[] }>(w.mgr1, "GET", "manager/legal-holidays", undefined, { storeId: s1(), from: "2026-12-08", to: "2026-12-26" });
    expect(listing.dates).toEqual([{ employeeId: w.d.emp2.id, date: DAY }]);
  });

  it("日またぎ・他店舗の勤務が指定日にかかるときも断る(店舗名などは出さない)。従来の指定(フラグなし)はそのまま使える", async () => {
    const period = await setup();
    const { companyA, store2 } = w.d;
    // 前日の夜から指定日の朝までの日またぎ(本店)
    const night = shiftInstants("2026-12-15", "22:00", "03:00");
    await admin.shiftAssignment.create({ data: { companyId: companyA.id, periodId: period.id, storeId: s1(), employeeId: w.d.emp2.id, date: "2026-12-15", ...night } });
    await expect(markFromRow(w.mgr1, w.d.emp2.id)).rejects.toMatchObject({ status: 409 });
    // 他店舗(駅前店)の勤務: 応援の一郎を給与担当が指定する
    const other = await admin.shiftPeriod.create({ data: { companyId: companyA.id, storeId: store2.id, startDate: "2026-12-14", endDate: "2026-12-20", status: "draft" } });
    const day = shiftInstants(DAY, "12:00", "18:00");
    await admin.shiftAssignment.create({ data: { companyId: companyA.id, periodId: other.id, storeId: store2.id, employeeId: w.d.emp1.id, date: DAY, ...day } });
    const error = await markFromRow(w.payA, w.d.emp1.id).then(() => null, (e: Error & { status: number }) => e);
    expect(error).toMatchObject({ status: 409 });
    expect(error?.message).not.toContain(store2.name);
    expect(await holidayCount(w.d.emp1.id)).toBe(0);
    // 日またぎの勤務(12/15 22:00〜12/16 03:00)は前日(12/15)にもかかるが、勤務のない12/14は指定できる
    await expect(markFromRow(w.mgr1, w.d.emp2.id, "2026-12-15")).rejects.toMatchObject({ status: 409 });
    await markFromRow(w.mgr1, w.d.emp2.id, "2026-12-14");
    // 従来の指定(フラグなし)は勤務があっても通る。後から勤務を入れても指定は残る
    await call(w.mgr1, "POST", "manager/legal-holidays", { storeId: s1(), employeeId: w.d.emp2.id, date: "2026-12-16", legal: true });
    await shift.saveAssignment(db, w.mgr1, { periodId: period.id, employeeId: w.d.emp2.id, date: "2026-12-14", startTime: "09:00", endTime: "12:00" });
    expect(await holidayCount(w.d.emp2.id, "2026-12-14")).toBe(1);
    expect(await holidayCount(w.d.emp2.id, "2026-12-16")).toBe(1);
  });

  it("権限: 従業員・担当外の店長・別法人は指定できず、主所属外の店長も上書きできない", async () => {
    await setup();
    await expect(markFromRow(w.emp2, w.d.emp2.id)).rejects.toMatchObject({ status: 403 });
    await expect(markFromRow(w.mgr2, w.d.emp2.id)).rejects.toMatchObject({ status: 403 });
    await expect(markFromRow(w.mgrB, w.d.emp2.id)).rejects.toMatchObject({ status: 403 });
    await expect(markFromRow(w.mgr2, w.d.emp1.id, DAY, w.d.store2.id)).rejects.toMatchObject({ status: 403 }); // 一郎の主所属は本店
    expect(await admin.employeeLegalHoliday.count()).toBe(0);
  });
});

describe("指定した日は自動配置しない", () => {
  it("提出・希望の反映・固定勤務・前週コピーが指定日を飛ばし、希望は残る。取り消すと配置できる", async () => {
    const period = await setup();
    await markFromRow(w.mgr1, w.d.emp1.id);
    // 提出: 希望は全日保存されるが、下書きは指定日を除く
    await submitAll(w.emp1, period.id);
    expect(await admin.shiftPreference.count({ where: { employeeId: w.d.emp1.id, periodId: period.id } })).toBe(7);
    expect(await assignedDates(w.d.emp1.id, period.id)).toEqual(DATES.filter((d) => d !== DAY));
    // 希望の一括反映
    await admin.shiftAssignment.deleteMany({ where: { employeeId: w.d.emp1.id, periodId: period.id } });
    expect(await shift.reflectExistingPreferences(db, w.mgr1, { periodId: period.id })).toEqual({ saved: 6 });
    expect(await assignedDates(w.d.emp1.id, period.id)).toEqual(DATES.filter((d) => d !== DAY));
    // 固定勤務(水曜)・前週コピー(前週の水曜)
    await admin.shiftAssignment.deleteMany({ where: { employeeId: w.d.emp1.id, periodId: period.id } });
    // 従業員2の月曜の固定勤務は正当に作られる(1件)。指定日の従業員1には作られない(下の assignedDates で確認)
    expect(await shift.applyFixedShifts(db, w.mgr1, { periodId: period.id })).toEqual({ created: 1 });
    expect(await shift.copyPreviousWeek(db, w.mgr1, { periodId: period.id, date: DAY })).toEqual({ created: 0 });
    expect(await assignedDates(w.d.emp1.id, period.id)).toEqual([]);
    // 手動の追加は従来どおりできて、指定は残る(休日勤務は給与側の扱い)
    await shift.saveAssignment(db, w.mgr1, { periodId: period.id, employeeId: w.d.emp1.id, date: DAY, startTime: "10:00", endTime: "14:00" });
    expect(await assignedDates(w.d.emp1.id, period.id)).toEqual([DAY]);
    expect(await holidayCount(w.d.emp1.id)).toBe(1);
    // 取り消すと固定勤務・前週コピーが働く
    await admin.shiftAssignment.deleteMany({ where: { employeeId: w.d.emp1.id, periodId: period.id } });
    await clear(w.mgr1, w.d.emp1.id);
    expect(await shift.applyFixedShifts(db, w.mgr1, { periodId: period.id })).toEqual({ created: 1 });
    await admin.shiftAssignment.deleteMany({ where: { employeeId: w.d.emp1.id, periodId: period.id } });
    expect(await shift.copyPreviousWeek(db, w.mgr1, { periodId: period.id, date: DAY })).toEqual({ created: 1 });
  });

  it("不足枠の自動割当は指定日の人を使わず、取り消すと使う", async () => {
    const period = await setup();
    await staffing.saveStaffing(db, w.mgr1, { storeId: s1(), slots: [{ weekday: 3, startTime: "12:00", endTime: "15:00", headcount: 1 }] });
    await shift.submitPreferences(db, w.emp2, { periodId: period.id, items: [{ date: DAY, kind: "standby", startTime: "11:00", endTime: "16:00" }] });
    await markFromRow(w.mgr1, w.d.emp2.id);
    expect(await shift.fillStaffingGaps(db, w.mgr1, { periodId: period.id, date: DAY })).toMatchObject({ created: 0 });
    await clear(w.mgr1, w.d.emp2.id);
    expect(await shift.fillStaffingGaps(db, w.mgr1, { periodId: period.id, date: DAY })).toMatchObject({ created: 1 });
  });

  it("給与の方式が「従業員ごと」でなければ、保存された指定は自動配置に影響しない", async () => {
    const period = await setup();
    await markFromRow(w.mgr1, w.d.emp1.id);
    await configureHolidayRule("weekday");
    await submitAll(w.emp1, period.id);
    expect(await assignedDates(w.d.emp1.id, period.id)).toEqual(DATES);
    expect(await holidayCount(w.d.emp1.id)).toBe(1);
  });

  it("指定と自動反映が同時に走っても、指定日に勤務のある人は指定されない(どちらが先でも矛盾しない)", async () => {
    const period = await setup();
    await admin.shiftPreference.create({ data: { companyId: w.d.companyA.id, periodId: period.id, employeeId: w.d.emp2.id, date: DAY, kind: "work", startTime: "10:00", endTime: "15:00" } });
    await Promise.allSettled([
      shift.reflectExistingPreferences(db, w.mgr1, { periodId: period.id }),
      markFromRow(w.mgr1, w.d.emp2.id),
    ]);
    const worked = (await admin.shiftAssignment.count({ where: { employeeId: w.d.emp2.id, date: DAY } })) > 0;
    const marked = (await holidayCount(w.d.emp2.id)) > 0;
    expect(worked && marked).toBe(false);
    expect(worked || marked).toBe(true);
  });
});
