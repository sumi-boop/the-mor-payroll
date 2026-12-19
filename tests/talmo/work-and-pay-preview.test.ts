import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { db, admin, disconnectAll, freshWorld, qrPunch, type World } from "./fixture";
import { plannedWork, statutoryBreakMinutes } from "@/lib/talmo/shiftWork";
import { previewWork } from "@/lib/talmo/payPreview";
import { parseJst, shiftInstants, workDuration } from "@/lib/talmo/time";
import { createPeriod, getMyShifts, publishPeriod, saveAssignment } from "@/lib/talmo/services/shift";
import { getAttendanceBoard } from "@/lib/talmo/services/attendance";
import { getPayrollPayPreview, setDeduction, setPayTerm } from "@/lib/talmo/services/payroll";

describe("法定休憩と給与見込みの計算", () => {
  it("6時間・8時間ちょうどと超過を区別する", () => {
    expect([360, 360.1, 480, 480.1].map(statutoryBreakMinutes)).toEqual([0, 45, 45, 60]);
    const startAt = parseJst("2026-12-20", "09:00");
    const endAt = new Date(startAt.getTime() + 8 * 3_600_000 + 1000);
    expect(statutoryBreakMinutes(workDuration({ startAt, endAt, breakMinutes: 0 }).workMinutes)).toBe(60);
  });

  it("日またぎの休憩を深夜から差し引き、開始・終了ぴったりの休憩を拒否する", () => {
    const { startAt, endAt } = shiftInstants("2026-12-20", "20:00", "05:00");
    expect(plannedWork(startAt, endAt, { plannedBreakMinutes: 60, plannedBreakStartTime: "01:00" }))
      .toMatchObject({ workMinutes: 480, nightMinutes: 360, breakPositionAssumed: false });
    expect(plannedWork(startAt, endAt, { plannedBreakMinutes: 60, plannedBreakStartTime: "04:00" })).toBeNull();
    expect(plannedWork(startAt, endAt, { plannedBreakMinutes: null, plannedBreakStartTime: null })).toBeNull();
  });

  it("確定シフトと実績を二重計上せず、別店舗の時間重複と未設定休憩を区別する", () => {
    const date = "2026-12-20";
    const shift = { date, storeId: "A", ...shiftInstants(date, "09:00", "18:00"), plannedBreakMinutes: 60, plannedBreakStartTime: null };
    const actual = { workDate: date, storeId: "A", ...shiftInstants(date, "09:00", "18:00"), breakMinutes: 45 };
    const now = parseJst(date, "08:00");
    expect(previewWork([actual], [shift], now)).toMatchObject({ ok: true, work: [{ workMinutes: 495, scheduled: false }] });
    expect(previewWork([actual], [{ ...shift, storeId: "B" }], now)).toMatchObject({ ok: false });
    expect(previewWork([], [{ ...shift, plannedBreakMinutes: null }], now)).toMatchObject({ ok: false });
    expect(previewWork([], [shift], parseJst(date, "18:00"))).toMatchObject({ ok: false });
  });
});

describe("予定休憩と給与見込みのAPI", () => {
  let w: World;
  beforeEach(async () => { w = await freshWorld(); });
  afterAll(async () => { await disconnectAll(); });

  it("予定休憩が公開版に保存され、実際の休憩不足を実働から差し引かない", async () => {
    const date = "2026-12-20";
    const { id } = await createPeriod(db, w.mgr1, { storeId: w.d.store1.id, startDate: date, endDate: date });
    const input = { periodId: id, employeeId: w.d.emp1.id, date, startTime: "09:00", endTime: "18:00" };
    await expect(saveAssignment(db, w.mgr1, { ...input, plannedBreakMinutes: 60, plannedBreakStartTime: "17:30" })).rejects.toMatchObject({ status: 400 });
    await saveAssignment(db, w.mgr1, { ...input, plannedBreakMinutes: 60, plannedBreakStartTime: "13:00" });
    await publishPeriod(db, w.mgr1, { periodId: id });
    await saveAssignment(db, w.mgr1, { ...input, reason: "試験" });
    const latest = await admin.shiftPublication.findFirstOrThrow({ where: { periodId: id }, orderBy: { version: "desc" } });
    expect(JSON.parse(latest.snapshotJson)).toMatchObject([{ plannedBreakMinutes: 60, plannedBreakStartTime: "13:00" }]);
    expect(await getMyShifts(db, w.emp1, { from: date, to: date })).toMatchObject([{ date, version: 2 }]);
    expect(await getMyShifts(db, w.empB, { from: date, to: date })).toEqual([]);
    for (const [type, time] of [["clock_in", "09:00"], ["break_start", "13:00"], ["break_end", "13:45"], ["clock_out", "18:00"]]) {
      await qrPunch(w.emp1, { type, storeId: w.d.store1.id }, parseJst(date, time));
    }
    const board = await getAttendanceBoard(db, w.mgr1, { storeId: w.d.store1.id, from: date, to: date });
    expect(board.rows).toMatchObject([{ plannedWorkMinutes: 480, breakMinutes: 45, workMinutes: 495, diffMinutes: 15, restShortageMinutes: 15 }]);
  });

  it("予定から割増を計算し、未確定の控除を0円にせず、他法人の見込みを拒否する", async () => {
    const date = "2099-01-02";
    const month = "2099-01";
    const employeeId = w.d.emp1.id;
    const { id } = await createPeriod(db, w.mgr1, { storeId: w.d.store1.id, startDate: date, endDate: date });
    await saveAssignment(db, w.mgr1, { periodId: id, employeeId, date, startTime: "09:00", endTime: "18:00", plannedBreakMinutes: 45, plannedBreakStartTime: "13:00" });
    await publishPeriod(db, w.mgr1, { periodId: id });
    await setPayTerm(db, w.payA, { employeeId, effectiveFrom: `${month}-01`, payType: "hourly", hourlyWage: 1200, previewPaymentMethod: "cash" });
    const holiday = new Date(`${date}T00:00:00Z`).getUTCDay() === 0;
    const gross = holiday ? 13_365 : 9_975;
    expect(await getPayrollPayPreview(db, w.payA, { employeeId, month })).toMatchObject({ status: "estimate", method: "cash", gross, net: null, futureMinutes: 495 });
    await setDeduction(db, w.payA, { employeeId, targetMonth: month, kind: "incomeTax", state: "amount", amount: 500 });
    await setDeduction(db, w.payA, { employeeId, targetMonth: month, kind: "residentTax", state: "confirmed_zero" });
    expect(await getPayrollPayPreview(db, w.payA, { employeeId, month })).toMatchObject({ status: "estimate", net: gross - 500 });
    await expect(getPayrollPayPreview(db, w.payB, { employeeId, month })).rejects.toMatchObject({ status: 404 });
    await expect(getPayrollPayPreview(db, w.emp1, { employeeId, month })).rejects.toMatchObject({ status: 403 });
    expect(await admin.payrollRun.count()).toBe(0);
  });
});
