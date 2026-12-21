import { afterAll, describe, expect, it } from "vitest";
import { dispatch } from "@/lib/talmo/api";
import type { Actor } from "@/lib/talmo/authz";
import { closeAttendance } from "@/lib/talmo/services/attendance";
import { computeDraft, finalizeRun, setDeduction, setPayTerm } from "@/lib/talmo/services/payroll";
import { createPeriod, publishPeriod, saveAssignment } from "@/lib/talmo/services/shift";
import { admin, db, disconnectAll, freshWorld, MONTH, PAY_DATE, workShift } from "./fixture";

afterAll(disconnectAll);

async function call(actor: Actor, method: string, path: string, body?: unknown, query?: Record<string, string>) {
  const result = await dispatch(db, actor, method, path, new URLSearchParams(query), body);
  if (result.kind !== "json") throw new Error("JSON応答が必要です");
  return result.data as { id: string; status: string };
}

const fare = (storeId: string, amount = 480, effectiveFrom = "2026-12-01") => ({
  storeId, mode: "daily" as const, fromStation: "試験出発駅", toStation: "試験到着駅", amount, effectiveFrom,
});
const submit = (actor: Actor, input: object) => call(actor, "POST", "employee/commute", input);
const decide = (actor: Actor, id: string, approved = true) => call(actor, "POST", "manager/commute", { id, approved });

describe("通勤手当の申請と給与反映", () => {
  it("本人・所属店舗・管理権限を確認し、再送・取り消し・却下・再申請を扱う", async () => {
    const w = await freshWorld();
    const input = fare(w.d.store1.id);
    await expect(submit(w.emp1, fare(w.d.storeB.id))).rejects.toMatchObject({ status: 403 });
    await expect(submit(w.emp2, fare(w.d.store2.id))).rejects.toMatchObject({ status: 403 });
    await expect(submit(w.emp1, { ...input, mode: "monthly", effectiveFrom: "2026-12-02" })).rejects.toMatchObject({ status: 400 });
    const requests = await Promise.all([submit(w.emp1, input), submit(w.emp1, input)]);
    const first = requests[0];
    expect(requests[1].id).toBe(first.id);
    await expect(submit(w.emp1, { ...input, amount: 500 })).rejects.toMatchObject({ status: 409 });
    expect(await call(w.emp2, "GET", "employee/commute")).toMatchObject({ requests: [] });
    await expect(decide(w.mgr2, first.id)).rejects.toMatchObject({ status: 404 });
    await expect(decide(w.mgrB, first.id)).rejects.toMatchObject({ status: 404 });
    await expect(decide(w.emp1, first.id)).rejects.toMatchObject({ status: 403 });
    await expect(call(w.emp2, "POST", "employee/commute/cancel", { id: first.id })).rejects.toMatchObject({ status: 404 });
    expect(await call(w.emp1, "POST", "employee/commute/cancel", { id: first.id })).toMatchObject({ status: "canceled" });
    const second = await submit(w.emp1, input);
    expect(await decide(w.mgr1, second.id, false)).toMatchObject({ status: "rejected" });
    const third = await submit(w.emp1, input);
    expect(await decide(w.payA, third.id)).toMatchObject({ status: "approved" });
    await expect(decide(w.payA, third.id)).rejects.toMatchObject({ status: 409 });
  });

  it("同日同店舗の複数勤務を1日として数え、別店舗と月額定期代を給与に加算する", async () => {
    const w = await freshWorld();
    const first = "2026-12-01";
    const last = "2026-12-31";
    const a = w.d.store1.id;
    const b = w.d.store2.id;
    const employeeId = w.d.emp1.id;
    await admin.employee.updateMany({ where: { id: { in: [w.d.emp3.id, w.d.emp4.id] } }, data: { status: "resigned" } });
    for (const [employee, commuteAllowance] of [[w.d.emp1, 900], [w.d.emp2, 0]] as const) {
      await setPayTerm(db, w.payA, { employeeId: employee.id, effectiveFrom: first, payType: "hourly", hourlyWage: 1200, commuteAllowance });
      const kinds = ["incomeTax", "residentTax", ...(employee.socialInsurance ? ["health", "pension"] : []), ...(employee.employmentInsurance ? ["employment"] : [])];
      for (const kind of kinds) {
        await setDeduction(db, w.payA, { employeeId: employee.id, targetMonth: MONTH, kind, state: "confirmed_zero" });
      }
    }
    for (const [actor, storeId, rows] of [
      [w.mgr1, a, [["07", "09:00", "12:00"], ["07", "13:00", "16:00"], ["08", "09:00", "12:00"], ["09", "09:00", "12:00"]]],
      [w.mgr2, b, [["07", "18:00", "21:00"]]],
    ] as const) {
      const period = await createPeriod(db, actor, { storeId, startDate: first, endDate: last });
      for (const [day, startTime, endTime] of rows) {
        await saveAssignment(db, actor, { periodId: period.id, employeeId, date: `2026-12-${day}`, startTime, endTime, plannedBreakMinutes: 0, addSlot: startTime === "13:00" });
      }
      await publishPeriod(db, actor, { periodId: period.id });
      for (const [day, from, to] of rows.filter(([day]) => day !== "09")) {
        await workShift(w.emp1, storeId, `2026-12-${day}`, from, to);
      }
      await closeAttendance(db, actor, { storeId, periodStart: first, periodEnd: last });
    }
    const dailyA = await submit(w.emp1, fare(a, 480));
    const dailyB = await submit(w.emp1, fare(b, 720));
    const pass = await submit(w.emp2, { ...fare(a, 6400), mode: "monthly" });
    const draft = () => computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    const line = (run: Awaited<ReturnType<typeof draft>>, id = employeeId) => run.lines.find((row) => row.employeeId === id)!;
    expect(line(await draft()).commuteAllowance).toBe(900);
    await decide(w.mgr1, dailyA.id);
    await decide(w.mgr2, dailyB.id);
    await decide(w.payA, pass.id);
    const conflict = await draft();
    expect(line(conflict)).toMatchObject({ workDays: 2, commuteAllowance: 1680, flags: [{ code: "commute_allowance_conflict" }] });
    await expect(finalizeRun(db, w.payA, { runId: conflict.id })).rejects.toMatchObject({ status: 409 });
    await setPayTerm(db, w.payA, { employeeId, effectiveFrom: first, payType: "hourly", hourlyWage: 1200, commuteAllowance: 0 });
    const beforeChange = await draft();
    const laterFare = await submit(w.emp1, fare(a, 500, "2026-12-08"));
    await decide(w.mgr1, laterFare.id);
    await expect(finalizeRun(db, w.payA, { runId: beforeChange.id })).rejects.toMatchObject({ status: 409 });
    const current = await draft();
    expect(line(current)).toMatchObject({ workDays: 2, baseSalary: 14400, overtimeAllowance: 300, commuteAllowance: 1700, totalPayment: 16400 });
    expect(line(current, w.d.emp2.id)).toMatchObject({ workDays: 0, commuteAllowance: 6400, totalPayment: 6400 });
    const finalized = await finalizeRun(db, w.payA, { runId: current.id });
    expect(line(finalized).commuteAllowance).toBe(1700);
    expect(line(finalized, w.d.emp2.id).commuteAllowance).toBe(6400);

    const stopMidMonth = await submit(w.emp2, { storeId: a, effectiveFrom: "2027-01-15", mode: "none" });
    await expect(decide(w.payA, stopMidMonth.id)).rejects.toMatchObject({ status: 409 });
    await decide(w.payA, stopMidMonth.id, false);
    const stop = await submit(w.emp2, { storeId: a, effectiveFrom: "2027-01-01", mode: "none" });
    await decide(w.payA, stop.id);
    const january = await computeDraft(db, w.payA, { targetMonth: "2027-01", payDate: "2027-01-25" });
    expect(line(january, w.d.emp2.id).commuteAllowance).toBe(0);
    expect(await admin.payrollRunLine.findFirst({ where: { runId: finalized.id, employeeId: w.d.emp2.id } }))
      .toMatchObject({ commuteAllowance: 6400 });
  });
});
