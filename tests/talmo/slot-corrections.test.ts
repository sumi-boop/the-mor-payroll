import { afterAll, describe, expect, it } from "vitest";
import { dispatch } from "@/lib/talmo/api";
import type { Actor } from "@/lib/talmo/authz";
import { closeAttendance, computeMonthSummary, getAttendanceBoard, readWorkEvidence } from "@/lib/talmo/services/attendance";
import { getPunchState } from "@/lib/talmo/services/punch";
import { createPeriod, publishPeriod, saveAssignment } from "@/lib/talmo/services/shift";
import { addDays, parseJst } from "@/lib/talmo/time";
import { withTenant } from "@/lib/talmo/tenantContext";
import { admin, db, disconnectAll, freshWorld, qrPunch, workShift } from "./fixture";

afterAll(disconnectAll);

const call = async (actor: Actor, method: string, path: string, body?: unknown, query: Record<string, string> = {}) => {
  const result = await dispatch(db, actor, method, path, new URLSearchParams(query), body);
  if (result.kind !== "json") throw new Error("JSON応答が必要です");
  return result.data;
};

describe("試験店舗で1週間のシフト運用", () => {
  it("枠ごとの打刻漏れ・誤打刻・休憩を申請し、店長が承認して勤怠を締められる", async () => {
    const w = await freshWorld();
    const storeId = w.d.store1.id;
    const employeeId = w.d.emp1.id;
    const first = "2026-12-07";
    const date = (n: number) => addDays(first, n);
    const last = date(6);
    const days = Array.from({ length: 7 }, (_, i) => date(i));
    const period = await createPeriod(db, w.mgr1, { storeId, startDate: first, endDate: last });
    for (const [i, day] of days.entries()) {
      const base = { periodId: period.id, employeeId, date: day, plannedBreakMinutes: 0 };
      await saveAssignment(db, w.mgr1, { ...base, startTime: i === 5 ? "10:00" : "09:00", endTime: "12:00" });
      await saveAssignment(db, w.mgr1, { ...base, addSlot: true, startTime: i === 5 ? "21:00" : "17:00", endTime: i === 5 ? "02:00" : "21:00" });
    }
    await publishPeriod(db, w.mgr1, { periodId: period.id });
    const close = () => closeAttendance(db, w.mgr1, { storeId, periodStart: first, periodEnd: last });
    const query = (n: number) => ({ storeId, workDate: date(n) });
    const getSlots = (n: number) => call(w.emp1, "GET", "employee/correction-slots", undefined, query(n)) as Promise<{
      slots: { id: string; punches: { id: string; type: string; occurredAt: string }[] }[];
    }>;
    const ask = async (n: number, index: number, edits: { type: string; occurredAt: string; replaces?: string }[]) => {
      const { slots } = await getSlots(n);
      const result = await call(w.emp1, "POST", "employee/correction-slots", {
        ...query(n), shiftSlotId: slots[index].id, reason: "1週間の試験用打刻修正", edits,
      });
      return result as { id: string; status: string };
    };
    const approve = (id: string) => call(w.mgr1, "POST", "manager/corrections/decide", { id, decision: "approve" });
    const edit = (type: string, n: number, time: string) => ({ type, occurredAt: `${date(n)}T${time}` });

    await workShift(w.emp1, storeId, date(0), "09:00", "12:00");
    await workShift(w.emp1, storeId, date(0), "17:00", "21:00");

    await workShift(w.emp1, storeId, date(1), "09:00", "12:00", { noOut: true });
    expect((await getPunchState(db, w.emp1, parseJst(date(1), "16:50"))).state).toBe("working");
    const missingOut = await ask(1, 0, [edit("clock_out", 1, "12:00")]);
    expect(missingOut.status).toBe("pending");
    await expect(close()).rejects.toMatchObject({ status: 409 });
    await expect(call(w.mgr2, "POST", "manager/corrections/decide", { id: missingOut.id, decision: "approve" })).rejects.toMatchObject({ status: 403 });
    await approve(missingOut.id);
    expect((await getPunchState(db, w.emp1, parseJst(date(1), "16:50"))).state).toBe("off");
    await workShift(w.emp1, storeId, date(1), "17:00", "21:00");

    await workShift(w.emp1, storeId, date(2), "09:00", "12:00");
    const missingSlot = await ask(2, 1, [edit("clock_in", 2, "17:00"), edit("clock_out", 2, "21:00")]);
    await approve(missingSlot.id);

    await workShift(w.emp1, storeId, date(3), "09:00", "12:15");
    await workShift(w.emp1, storeId, date(3), "17:00", "21:00");
    const { slots } = await getSlots(3);
    const rawOut = slots[0].punches.find((it) => it.type === "clock_out")!;
    await expect(call(w.emp2, "POST", "employee/correction-slots", {
      ...query(3), shiftSlotId: slots[0].id, reason: "他人の勤務枠", edits: [edit("clock_out", 3, "12:00")],
    })).rejects.toMatchObject({ status: 404 });
    const wrongOut = await ask(3, 0, [{ ...edit("clock_out", 3, "12:00"), replaces: rawOut.id }]);
    await expect(ask(3, 0, [{ ...edit("clock_out", 3, "12:05"), replaces: rawOut.id }])).rejects.toMatchObject({ status: 409 });
    const evening = await ask(3, 1, [
      { ...edit("clock_in", 3, "16:55"), replaces: slots[1].punches.find((it) => it.type === "clock_in")!.id },
      { ...edit("clock_out", 3, "20:55"), replaces: slots[1].punches.find((it) => it.type === "clock_out")!.id },
    ]);
    await approve(wrongOut.id);
    await approve(evening.id);
    expect((await admin.timeEvent.findUniqueOrThrow({ where: { id: rawOut.id } })).occurredAt).toEqual(parseJst(date(3), "12:15"));

    await workShift(w.emp1, storeId, date(4), "09:00", "12:00");
    await qrPunch(w.emp1, { type: "clock_in", storeId }, parseJst(date(4), "17:00"));
    await qrPunch(w.emp1, { type: "break_start", storeId }, parseJst(date(4), "19:00"));
    await approve((await ask(4, 1, [edit("break_end", 4, "19:30")])).id);
    await qrPunch(w.emp1, { type: "clock_out", storeId }, parseJst(date(4), "21:00"));

    await workShift(w.emp1, storeId, date(5), "10:00", "12:00");
    await workShift(w.emp1, storeId, date(5), "21:00", "02:00", { noOut: true });
    await approve((await ask(5, 1, [edit("clock_out", 6, "02:00")])).id);

    await workShift(w.emp1, storeId, date(6), "09:00", "12:00");
    await workShift(w.emp1, storeId, date(6), "17:00", "21:00");
    const board = await getAttendanceBoard(db, w.mgr1, { storeId, from: first, to: last });
    expect(board.pendingCorrections).toEqual([]);
    expect(board.rows.map((r) => r.workMinutes)).toEqual([420, 420, 420, 420, 390, 420, 420]);
    expect(board.rows.every((r) => r.issues.length === 0 && !r.closed)).toBe(true);
    expect(board.rows[1].offDuty).toEqual([{ start: parseJst(date(1), "12:00").toISOString(), end: parseJst(date(1), "17:00").toISOString() }]);
    expect(board.rows[5].nightMinutes).toBe(240);
    const summary = async () => computeMonthSummary(await withTenant(db, w.emp1,
      (tx) => readWorkEvidence(tx, w.emp1.companyId, [employeeId], first, last)));
    expect(await summary()).toMatchObject({ confirmedMinutes: 0, provisionalMinutes: 2910, workDays: 7 });
    expect((await close()).recordCount).toBe(7);
    expect((await close()).alreadyClosed).toBe(true);
    expect(await summary()).toMatchObject({ confirmedMinutes: 2910, provisionalMinutes: 0, workDays: 7 });
    await expect(ask(3, 0, [edit("clock_out", 3, "12:10")])).rejects.toMatchObject({ status: 409 });
  }, 60_000);
});

it("別店舗で勤務した時間に重なる修正は承認できず、元打刻と申請状態を維持する", async () => {
  const w = await freshWorld();
  const employeeId = w.d.emp1.id;
  const date = "2026-12-14";
  const storeId = w.d.store1.id;
  const otherStoreId = w.d.store2.id;
  const primary = await createPeriod(db, w.mgr1, { storeId, startDate: date, endDate: date });
  const other = await createPeriod(db, w.mgr2, { storeId: otherStoreId, startDate: date, endDate: date });
  const { id: shiftSlotId } = await saveAssignment(db, w.mgr1, {
    employeeId, periodId: primary.id, date, startTime: "09:00", endTime: "12:00",
  });
  await saveAssignment(db, w.mgr2, { employeeId, periodId: other.id, date, startTime: "13:00", endTime: "16:00" });
  await publishPeriod(db, w.mgr1, { periodId: primary.id });
  await publishPeriod(db, w.mgr2, { periodId: other.id });
  await workShift(w.emp1, storeId, date, "09:00", "12:00");
  await workShift(w.emp1, otherStoreId, date, "13:00", "16:00");
  const raw = await admin.timeEvent.findFirstOrThrow({ where: { employeeId, storeId, workDate: date, type: "clock_out" } });
  const { id } = await call(w.emp1, "POST", "employee/correction-slots", {
    storeId, workDate: date, shiftSlotId, reason: "退勤の時刻を修正",
    edits: [{ type: "clock_out", occurredAt: `${date}T14:00`, replaces: raw.id }],
  }) as { id: string };
  await expect(call(w.mgr1, "POST", "manager/corrections/decide", { id, decision: "approve" })).rejects.toMatchObject({ status: 409 });
  expect((await admin.attendanceCorrection.findUniqueOrThrow({ where: { id } })).status).toBe("pending");
  expect((await admin.timeEvent.findUniqueOrThrow({ where: { id: raw.id } })).occurredAt).toEqual(parseJst(date, "12:00"));
});
