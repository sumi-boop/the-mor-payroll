/**
 * TALMO 必須22ケース。サービス層を実DB(SQLite試験DB)で実行する。
 * ケース名は C01〜C22。1ケース=1 describe(複数の it を含む場合がある)。
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { NextRequest } from "next/server";
import { db, freshWorld, key, workShift, qrPunch, confirmAllPunchReviews, MONTH, PAY_DATE, type World, admin, disconnectAll } from "./fixture";
import { HttpError, loadActor, type Actor } from "@/lib/talmo/authz";
import { dispatch } from "@/lib/talmo/api";
import * as shift from "@/lib/talmo/services/shift";
import * as punchReal from "@/lib/talmo/services/punch";
import * as att from "@/lib/talmo/services/attendance";
import * as pay from "@/lib/talmo/services/payroll";
import * as out from "@/lib/talmo/services/outputs";
import { parseJst } from "@/lib/talmo/time";
import { formatYen } from "@/lib/format";
import { proxy } from "@/proxy";

/**
 * 打刻はQR経由だけ(直接打刻はサービス・API・DBとも拒否: tests/talmo/punch-qr.test.ts)。
 * この試験では従来の呼び方のまま、店舗の表示セッションを用意したQR打刻の確定処理(punchByQr)を使う。
 */
const punchSvc = {
  getPunchState: punchReal.getPunchState,
  punch: (_db: unknown, actor: Actor, input: { type: string; requestKey?: string; storeId?: string }, at?: Date) => qrPunch(actor, input, at),
};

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

async function publishedPeriod(storeId = w.d.store1.id, mgr = w.mgr1) {
  const p = await shift.createPeriod(db, mgr, { storeId, startDate: "2026-12-01", endDate: "2026-12-31" });
  return p;
}

/** 全員の給与条件と控除を承認済みにして、給与計算を完走できる状態にする */
async function setupPay(opts: { skipDeductionFor?: string } = {}) {
  const terms: [string, object][] = [
    [w.d.emp1.id, { payType: "hourly", hourlyWage: 1200, commuteAllowance: 3000 }],
    [w.d.emp2.id, { payType: "hourly", hourlyWage: 1100, commuteAllowance: 0 }],
    [w.d.emp3.id, { payType: "monthly", monthlyAmount: 250000, commuteAllowance: 10000 }],
    [w.d.emp4.id, { payType: "hourly", hourlyWage: 1000, commuteAllowance: 0 }],
  ];
  for (const [employeeId, t] of terms) {
    await pay.setPayTerm(db, w.payA, { employeeId, effectiveFrom: "2026-04-01", ...(t as object) } as Parameters<typeof pay.setPayTerm>[2]);
  }
  const emps = await admin.employee.findMany({ where: { companyId: w.d.companyA.id } });
  for (const e of emps) {
    if (e.id === opts.skipDeductionFor) continue;
    const kinds = ["incomeTax", "residentTax", ...(e.socialInsurance ? ["health", "pension"] : []), ...(e.employmentInsurance ? ["employment"] : [])];
    for (const kind of kinds) {
      const amountful = kind === "incomeTax" && e.id === w.d.emp3.id;
      await pay.setDeduction(db, w.payA, amountful
        ? { employeeId: e.id, targetMonth: MONTH, kind, state: "amount", amount: 5000 }
        : { employeeId: e.id, targetMonth: MONTH, kind, state: kind === "residentTax" ? "not_applicable" : "confirmed_zero" });
    }
  }
}

describe("C01 希望シフト提出", () => {
  it("勤務希望を提出でき、同じ日の再提出は上書き(1日1件)", async () => {
    const p = await publishedPeriod();
    await shift.submitPreferences(db, w.emp1, { periodId: p.id, items: [{ date: "2026-12-07", kind: "work", startTime: "10:00", endTime: "18:00" }] });
    await shift.submitPreferences(db, w.emp1, { periodId: p.id, items: [{ date: "2026-12-07", kind: "work", startTime: "11:00", endTime: "19:00" }] });
    const rows = await admin.shiftPreference.findMany({ where: { periodId: p.id, employeeId: w.d.emp1.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "work", startTime: "11:00", endTime: "19:00" });
  });
  it("勤務希望に時刻が無い・期間外・不正な日付は拒否", async () => {
    const p = await publishedPeriod();
    await rejects(shift.submitPreferences(db, w.emp1, { periodId: p.id, items: [{ date: "2026-12-07", kind: "work" }] }), 400);
    await rejects(shift.submitPreferences(db, w.emp1, { periodId: p.id, items: [{ date: "2027-01-07", kind: "off" }] }), 400);
    await rejects(shift.submitPreferences(db, w.emp1, { periodId: p.id, items: [{ date: "2026-02-30", kind: "off" }] }), 400);
  });
});

describe("C02 休み希望提出", () => {
  it("休み希望は時刻なしで保存され、店長の画面に出る", async () => {
    const p = await publishedPeriod();
    await shift.submitPreferences(db, w.emp2, { periodId: p.id, items: [{ date: "2026-12-14", kind: "off", note: "私用" }] });
    const board = await shift.getStoreBoard(db, w.mgr1, p.id);
    expect(board.preferences).toEqual([expect.objectContaining({ employeeId: w.d.emp2.id, date: "2026-12-14", kind: "off", startTime: null })]);
  });
});

describe("C03 店長のシフト作成・公開", () => {
  it("固定勤務を反映(休み希望の日は除く)→手動追加→公開。必要人数の不足が日別に出る", async () => {
    const p = await publishedPeriod();
    await shift.submitPreferences(db, w.emp2, { periodId: p.id, items: [{ date: "2026-12-14", kind: "off" }] });
    const r = await shift.applyFixedShifts(db, w.mgr1, { periodId: p.id });
    expect(r.created).toBe(3); // 12/7,21,28(月曜)。12/14は休み希望のため除外
    await shift.saveAssignment(db, w.mgr1, { periodId: p.id, employeeId: w.d.emp1.id, date: "2026-12-07", startTime: "10:00", endTime: "19:00" });
    const before = await shift.getStoreBoard(db, w.mgr1, p.id);
    expect(before.days.find((x) => x.date === "2026-12-07")).toMatchObject({ assigned: 2, required: 2, shortage: 0 });
    expect(before.days.find((x) => x.date === "2026-12-21")).toMatchObject({ assigned: 1, shortage: 1 });
    const pub = await shift.publishPeriod(db, w.mgr1, { periodId: p.id });
    expect(pub.version).toBe(1);
    expect((await admin.shiftPeriod.findUniqueOrThrow({ where: { id: p.id } })).status).toBe("published");
  });
});

describe("C04 公開後変更と履歴", () => {
  it("公開後の変更の理由は任意。空白だけの理由はnullで残り、版・履歴・公開記録は理由の有無によらず進む。長すぎる理由は拒否", async () => {
    const p = await publishedPeriod();
    await shift.saveAssignment(db, w.mgr1, { periodId: p.id, employeeId: w.d.emp1.id, date: "2026-12-07", startTime: "10:00", endTime: "18:00" });
    await shift.publishPeriod(db, w.mgr1, { periodId: p.id });
    await rejects(shift.saveAssignment(db, w.mgr1, { periodId: p.id, employeeId: w.d.emp1.id, date: "2026-12-07", startTime: "12:00", endTime: "20:00", reason: "あ".repeat(201) }), 400);
    const blank = await shift.saveAssignment(db, w.mgr1, { periodId: p.id, employeeId: w.d.emp1.id, date: "2026-12-07", startTime: "11:00", endTime: "19:00", reason: "   " });
    expect(blank.version).toBe(2);
    const added = await shift.saveAssignment(db, w.mgr1, { periodId: p.id, employeeId: w.d.emp2.id, date: "2026-12-08", startTime: "10:00", endTime: "15:00", draft: false });
    expect(added.version).toBe(3);
    expect((await shift.deleteAssignment(db, w.mgr1, { periodId: p.id, employeeId: w.d.emp2.id, date: "2026-12-08" })).version).toBe(4);
    const blankLogs = await shift.listChangeLogs(db, w.mgr1, p.id);
    expect(blankLogs.filter((l) => l.version >= 2).map((l) => l.reason ?? null)).toEqual([null, null, null]);
    expect(await admin.shiftPublication.count({ where: { periodId: p.id } })).toBe(4);
    const r = await shift.saveAssignment(db, w.mgr1, { periodId: p.id, employeeId: w.d.emp1.id, date: "2026-12-07", startTime: "12:00", endTime: "20:00", reason: "人員調整" });
    expect(r.version).toBe(5);
    const logs = await shift.listChangeLogs(db, w.mgr1, p.id);
    const upd = logs.find((l) => l.action === "update" && l.version === 5)!;
    expect(upd).toMatchObject({ version: 5, reason: "人員調整", date: "2026-12-07" });
    expect(upd.before.startAt).not.toBe(upd.after.startAt);
    expect(await admin.shiftPublication.count({ where: { periodId: p.id } })).toBe(5);
  });
});

describe("C05 従業員の確定シフト確認", () => {
  it("公開前は見えず、公開後は自分のシフトだけが見える", async () => {
    const p = await publishedPeriod();
    await shift.saveAssignment(db, w.mgr1, { periodId: p.id, employeeId: w.d.emp1.id, date: "2026-12-07", startTime: "10:00", endTime: "18:00" });
    await shift.saveAssignment(db, w.mgr1, { periodId: p.id, employeeId: w.d.emp2.id, date: "2026-12-07", startTime: "10:00", endTime: "19:00" });
    expect(await shift.getMyShifts(db, w.emp1, { from: "2026-12-01", to: "2026-12-31" })).toHaveLength(0);
    await shift.publishPeriod(db, w.mgr1, { periodId: p.id });
    const mine = await shift.getMyShifts(db, w.emp1, { from: "2026-12-01", to: "2026-12-31" });
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ date: "2026-12-07", startAt: "2026-12-07T01:00:00.000Z" });
  });
});

describe("C06 出勤打刻", () => {
  it("出勤を記録。休憩・退勤の前に出勤が必要", async () => {
    await rejects(punchSvc.punch(db, w.emp1, { type: "clock_out", requestKey: key() }), 409);
    const r = await punchSvc.punch(db, w.emp1, { type: "clock_in", requestKey: key(), storeId: w.d.store1.id }, parseJst("2026-12-07", "09:00"));
    expect(r.duplicate).toBe(false);
    const st = await punchSvc.getPunchState(db, w.emp1, parseJst("2026-12-07", "09:05"));
    expect(st.state).toBe("working");
    expect(st.allowed).toEqual(["break_start", "clock_out"]);
  });
});

describe("C07 休憩開始・終了", () => {
  it("休憩中は休憩終了だけ可能。休憩分が実績に反映される", async () => {
    await punchSvc.punch(db, w.emp1, { type: "clock_in", requestKey: key(), storeId: w.d.store1.id }, parseJst("2026-12-07", "09:00"));
    await punchSvc.punch(db, w.emp1, { type: "break_start", requestKey: key() }, parseJst("2026-12-07", "12:00"));
    await rejects(punchSvc.punch(db, w.emp1, { type: "clock_out", requestKey: key() }, parseJst("2026-12-07", "12:10")), 409);
    await punchSvc.punch(db, w.emp1, { type: "break_end", requestKey: key() }, parseJst("2026-12-07", "13:00"));
    await punchSvc.punch(db, w.emp1, { type: "clock_out", requestKey: key() }, parseJst("2026-12-07", "18:00"));
    // この日は公開シフトがないため、打刻は記録されたうえで店長確認待ち(punch_review)になる(QR打刻の仕様)。確認前は締めを止める
    const before = await att.getAttendanceBoard(db, w.mgr1, { storeId: w.d.store1.id, from: "2026-12-01", to: "2026-12-31" });
    expect(before.rows[0].issues).toContain("punch_review");
    // 店長が確認すると、休憩分が実績に反映された問題なしの勤務になる
    await confirmAllPunchReviews();
    const board = await att.getAttendanceBoard(db, w.mgr1, { storeId: w.d.store1.id, from: "2026-12-01", to: "2026-12-31" });
    expect(board.rows[0]).toMatchObject({ breakMinutes: 60, workMinutes: 480, issues: [] });
  });
});

describe("C08 退勤打刻", () => {
  it("退勤後は状態が off に戻り、次の出勤打刻ができる", async () => {
    await workShift(w.emp1, w.d.store1.id, "2026-12-07", "09:00", "18:00");
    expect((await punchSvc.getPunchState(db, w.emp1, parseJst("2026-12-07", "18:01"))).state).toBe("off");
    await punchSvc.punch(db, w.emp1, { type: "clock_in", requestKey: key(), storeId: w.d.store1.id }, parseJst("2026-12-08", "09:00"));
    expect(await admin.timeEvent.count({ where: { employeeId: w.d.emp1.id } })).toBe(3);
  });
});

describe("C09 同一打刻再送の二重登録防止", () => {
  it("同じ requestKey の再送は1件のまま。並行して再送しても1件", async () => {
    const k = key();
    const at = parseJst("2026-12-07", "09:00");
    const [a, b, c] = await Promise.all([1, 2, 3].map(() => punchSvc.punch(db, w.emp1, { type: "clock_in", requestKey: k, storeId: w.d.store1.id }, at)));
    expect([a, b, c].filter((x) => !x.duplicate)).toHaveLength(1);
    expect(await admin.timeEvent.count({ where: { employeeId: w.d.emp1.id } })).toBe(1);
    // 別キーの重複出勤は状態遷移で拒否される
    await rejects(punchSvc.punch(db, w.emp1, { type: "clock_in", requestKey: key(), storeId: w.d.store1.id }, at), 409);
  });
});

describe("C10 打刻漏れを確認待ちにする", () => {
  it("退勤打刻漏れは確認待ちになり、勤怠の締めを止める。前日の出勤が残っていても翌日は出勤打刻できる", async () => {
    await workShift(w.emp1, w.d.store1.id, "2026-12-07", "09:00", "", { noOut: true });
    const board = await att.getAttendanceBoard(db, w.mgr1, { storeId: w.d.store1.id, from: "2026-12-01", to: "2026-12-31" });
    expect(board.rows[0].issues).toContain("clock_out_missing");
    expect(board.summary.needsReview).toBe(1);
    await rejects(att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" }), 409);
    const next = await punchSvc.punch(db, w.emp1, { type: "clock_in", requestKey: key(), storeId: w.d.store1.id }, parseJst("2026-12-08", "09:00"));
    expect(next.duplicate).toBe(false);
  });
  it("シフトがあるのに打刻が無い日は『打刻なし』として表示される(締めは止めない)", async () => {
    const p = await publishedPeriod();
    await shift.saveAssignment(db, w.mgr1, { periodId: p.id, employeeId: w.d.emp4.id, date: "2026-12-09", startTime: "10:00", endTime: "18:00" });
    await shift.publishPeriod(db, w.mgr1, { periodId: p.id });
    const board = await att.getAttendanceBoard(db, w.mgr1, { storeId: w.d.store1.id, from: "2026-12-01", to: "2026-12-31" });
    expect(board.rows[0].issues).toEqual(["no_punch"]);
    expect(board.summary.noPunch).toBe(1);
  });
});

describe("C11 理由付き修正申請", () => {
  it("理由が空・長すぎる・内容なしは拒否。理由付きで申請でき、同じ日の重複申請は不可", async () => {
    const base = { storeId: w.d.store1.id, workDate: "2026-12-07", clockIn: "2026-12-07T09:00", clockOut: "2026-12-07T18:00" };
    await rejects(att.submitCorrection(db, w.emp1, { ...base, reason: "  " }), 400);
    await rejects(att.submitCorrection(db, w.emp1, { ...base, reason: "あ".repeat(201) }), 400);
    await rejects(att.submitCorrection(db, w.emp1, { ...base, reason: "退勤を押し忘れ", clockIn: null, clockOut: null }), 400);
    await rejects(att.submitCorrection(db, w.emp1, { ...base, reason: "不正", clockOut: "2026-12-07T08:00" }), 400);
    const ok = await att.submitCorrection(db, w.emp1, { ...base, reason: "退勤を押し忘れ" });
    expect(ok.status).toBe("pending");
    await rejects(att.submitCorrection(db, w.emp1, { ...base, reason: "再申請" }), 409);
    expect(await att.listMyCorrections(db, w.emp1)).toHaveLength(1);
  });
});

describe("C12 店長の修正承認・却下", () => {
  it("承認で実績に反映され締められる。却下は理由必須で実績は変わらない。並行承認は1件だけ成立", async () => {
    await workShift(w.emp1, w.d.store1.id, "2026-12-07", "09:00", "", { noOut: true });
    await workShift(w.emp4, w.d.store1.id, "2026-12-08", "09:00", "", { noOut: true });
    const c1 = await att.submitCorrection(db, w.emp1, { storeId: w.d.store1.id, workDate: "2026-12-07", reason: "退勤押し忘れ", clockOut: "2026-12-07T18:00" });
    const c2 = await att.submitCorrection(db, w.emp4, { storeId: w.d.store1.id, workDate: "2026-12-08", reason: "退勤押し忘れ", clockOut: "2026-12-08T18:00" });

    // 並行承認
    const results = await Promise.allSettled([1, 2, 3].map(() => att.decideCorrection(db, w.mgr1, { id: c1.id, decision: "approve" })).flat());
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(2);

    await rejects(att.decideCorrection(db, w.mgr1, { id: c2.id, decision: "reject" }), 400);
    await att.decideCorrection(db, w.mgr1, { id: c2.id, decision: "reject", note: "実際は18時前に退勤" });
    // 却下された日は退勤漏れのまま、承認された日は解消
    const board = await att.getAttendanceBoard(db, w.mgr1, { storeId: w.d.store1.id, from: "2026-12-01", to: "2026-12-31" });
    expect(board.rows.find((r) => r.workDate === "2026-12-07")).toMatchObject({ source: "correction", issues: [], workMinutes: 540 });
    expect(board.rows.find((r) => r.workDate === "2026-12-08")!.issues).toEqual(["clock_out_missing"]);
    expect((await att.listMyCorrections(db, w.emp4))[0]).toMatchObject({ status: "rejected", decisionNote: "実際は18時前に退勤" });
  });
});

describe("C13 日またぎ・深夜勤務の時間保持", () => {
  it("20:00→翌05:00の勤務は開始日の1行で、深夜時間が分断されず保持される", async () => {
    await workShift(w.emp1, w.d.store1.id, "2026-12-05", "20:00", "05:00", { breakStart: "23:00", breakEnd: "23:59", outDate: "2026-12-06" });
    const board = await att.getAttendanceBoard(db, w.mgr1, { storeId: w.d.store1.id, from: "2026-12-01", to: "2026-12-31" });
    expect(board.rows).toHaveLength(1);
    expect(board.rows[0]).toMatchObject({ workDate: "2026-12-05", overnight: true, breakMinutes: 59, issues: [] });
    expect(board.rows[0].workMinutes).toBe(540 - 59);
    // 原本T01: 休憩の時間帯そのものを差し引く。23:00-23:59の休憩は深夜帯内なので、深夜は420-59=361分
    // (旧候補は「休憩は通常時間帯から先に差し引く」として420分としていたが、原本T01(深夜210分)と不一致のため是正)
    expect(board.rows[0].nightMinutes).toBe(361);
    expect(board.rows[0].breakPositionAssumed).toBe(false);
    await att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
    const rec = await admin.attendanceRecord.findFirstOrThrow({});
    expect(rec.workDate).toBe("2026-12-05");
    expect(rec.endAt.toISOString()).toBe("2026-12-05T20:00:00.000Z"); // 12/6 05:00 JST
  });
});

describe("C14 店舗応援を法人内で本人に集約", () => {
  it("応援先の勤務は応援先の店長に『応援』と見え、給与は本人1行に集約される(同日の時間外も合算)", async () => {
    await workShift(w.emp1, w.d.store1.id, "2026-12-03", "09:00", "14:00");
    await workShift(w.emp1, w.d.store2.id, "2026-12-03", "15:00", "20:00");
    const b2 = await att.getAttendanceBoard(db, w.mgr2, { storeId: w.d.store2.id, from: "2026-12-01", to: "2026-12-31" });
    expect(b2.rows).toHaveLength(1);
    expect(b2.rows[0]).toMatchObject({ employeeName: "試験 一郎", support: true });
    await att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
    await att.closeAttendance(db, w.mgr2, { storeId: w.d.store2.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
    await setupPay();
    const run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    const lines = run.lines.filter((l) => l.employeeId === w.d.emp1.id);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ workMinutes: 600, overtimeMinutes: 120, workDays: 1 });
    // 1200円(原本の内訳): 基本賃金=全実働600分×1200円/60=12,000 + 時間外割増25%=120分分の600 + 通勤3,000 = 15,600
    // (旧候補は基本9,600+時間外3,000(1.25倍込み)だった。総額は同じ15,600円)
    expect(lines[0]).toMatchObject({ baseSalary: 12000, overtimeAllowance: 600, totalPayment: 15600 });
  });
});

describe("C15 従業員が他人のデータを閲覧できない", () => {
  it("他人のシフト・打刻・申請・明細・他店舗の期間にアクセスできない", async () => {
    const p = await publishedPeriod();
    await shift.saveAssignment(db, w.mgr1, { periodId: p.id, employeeId: w.d.emp2.id, date: "2026-12-07", startTime: "10:00", endTime: "19:00" });
    await shift.publishPeriod(db, w.mgr1, { periodId: p.id });
    expect(await shift.getMyShifts(db, w.emp4, { from: "2026-12-01", to: "2026-12-31" })).toHaveLength(0);
    expect(await shift.getMyShifts(db, w.emp1, { from: "2026-12-01", to: "2026-12-31" })).toHaveLength(0);
    // 所属しない店舗の期間への提出は404
    const p2 = await shift.createPeriod(db, w.mgr2, { storeId: w.d.store2.id, startDate: "2026-12-01", endDate: "2026-12-31" });
    await rejects(shift.submitPreferences(db, w.emp2, { periodId: p2.id, items: [{ date: "2026-12-02", kind: "off" }] }), 404);
    await rejects(att.submitCorrection(db, w.emp2, { storeId: w.d.store2.id, workDate: "2026-12-02", reason: "x", clockIn: "2026-12-02T09:00", clockOut: "2026-12-02T18:00" }), 403);
    await rejects(punchSvc.punch(db, w.emp2, { type: "clock_in", requestKey: key(), storeId: w.d.store2.id }), 403);
    // 他人の明細は存在も伏せて404
    await workShift(w.emp2, w.d.store1.id, "2026-12-08", "09:00", "18:00", { breakStart: "12:00", breakEnd: "13:00" });
    await att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
    await setupPay();
    const run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    await pay.finalizeRun(db, w.payA, { runId: run.id });
    const line2 = (await admin.payrollRunLine.findFirstOrThrow({ where: { employeeId: w.d.emp2.id } }));
    await rejects(out.myPayslipPdf(db, w.emp1, line2.id), 404);
    expect(await pay.listMyPayslips(db, w.emp1)).toHaveLength(1);
    expect((await pay.listMyPayslips(db, w.emp1))[0].id).not.toBe(line2.id);
    // 従業員は店長・給与担当のAPIを使えない
    await rejects(dispatch(db, w.emp1, "GET", "payroll/runs", new URLSearchParams({ month: MONTH }), undefined), 403);
    await rejects(dispatch(db, w.emp1, "GET", "manager/stores", new URLSearchParams(), undefined), 403);
  });
  it("未確定の自分の明細は参照できない(確定済みだけ)", async () => {
    await workShift(w.emp1, w.d.store1.id, "2026-12-08", "09:00", "18:00", { breakStart: "12:00", breakEnd: "13:00" });
    await att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
    await setupPay();
    await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    expect(await pay.listMyPayslips(db, w.emp1)).toHaveLength(0);
    const draftLine = await admin.payrollRunLine.findFirstOrThrow({ where: { employeeId: w.d.emp1.id } });
    await rejects(out.myPayslipPdf(db, w.emp1, draftLine.id), 404);
  });
});

describe("C16 店長が担当外店舗を閲覧できない", () => {
  it("本店の店長は駅前店の期間・勤怠・申請・締めを操作できない(別法人も同様)", async () => {
    const p2 = await shift.createPeriod(db, w.mgr2, { storeId: w.d.store2.id, startDate: "2026-12-01", endDate: "2026-12-31" });
    await workShift(w.emp3, w.d.store2.id, "2026-12-02", "09:00", "", { noOut: true });
    const c = await att.submitCorrection(db, w.emp3, { storeId: w.d.store2.id, workDate: "2026-12-02", reason: "退勤押し忘れ", clockOut: "2026-12-02T18:00" });
    await rejects(shift.getStoreBoard(db, w.mgr1, p2.id), 403);
    await rejects(shift.saveAssignment(db, w.mgr1, { periodId: p2.id, employeeId: w.d.emp3.id, date: "2026-12-02", startTime: "09:00", endTime: "18:00" }), 403);
    await rejects(shift.publishPeriod(db, w.mgr1, { periodId: p2.id }), 403);
    await rejects(shift.listChangeLogs(db, w.mgr1, p2.id), 403);
    await rejects(att.getAttendanceBoard(db, w.mgr1, { storeId: w.d.store2.id, from: "2026-12-01", to: "2026-12-31" }), 403);
    await rejects(att.decideCorrection(db, w.mgr1, { id: c.id, decision: "approve" }), 403);
    await rejects(att.closeAttendance(db, w.mgr1, { storeId: w.d.store2.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" }), 403);
    await rejects(shift.createPeriod(db, w.mgr1, { storeId: w.d.storeB.id, startDate: "2026-12-01", endDate: "2026-12-31" }), 403);
    await rejects(att.getAttendanceBoard(db, w.mgrB, { storeId: w.d.store1.id, from: "2026-12-01", to: "2026-12-31" }), 403);
    expect((await shift.listManagerStores(db, w.mgr1)).map((s) => s.name)).toEqual(["架空・本店"]);
    // 担当店舗に所属しない従業員は割り当てられない
    const p1 = await publishedPeriod();
    await rejects(shift.saveAssignment(db, w.mgr1, { periodId: p1.id, employeeId: w.d.emp3.id, date: "2026-12-02", startTime: "09:00", endTime: "18:00" }), 403);
    // 担当外の申請は未処理のまま
    expect((await admin.attendanceCorrection.findUniqueOrThrow({ where: { id: c.id } })).status).toBe("pending");
  });
});

describe("C17 給与担当が別法人を閲覧できない", () => {
  it("別法人の従業員・給与期間・出力へアクセスできず、計算対象にも入らない", async () => {
    await workShift(w.emp1, w.d.store1.id, "2026-12-08", "09:00", "18:00", { breakStart: "12:00", breakEnd: "13:00" });
    await att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
    await setupPay();
    const run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    expect(run.lines.map((l) => l.employeeName)).not.toContain("別法人 花子");
    await rejects(pay.getRun(db, w.payB, run.id), 404);
    await rejects(pay.finalizeRun(db, w.payB, { runId: run.id }), 404);
    await rejects(pay.setDeduction(db, w.payB, { employeeId: w.d.emp1.id, targetMonth: MONTH, kind: "incomeTax", state: "confirmed_zero" }), 404);
    await rejects(pay.setPayTerm(db, w.payB, { employeeId: w.d.emp1.id, effectiveFrom: "2026-04-01", payType: "hourly", hourlyWage: 9999 }), 404);
    await pay.finalizeRun(db, w.payA, { runId: run.id });
    await rejects(out.transferCsv(db, w.payB, run.id), 404);
    await rejects(out.payslipZip(db, w.payB, run.id), 404);
    const line = await admin.payrollRunLine.findFirstOrThrow({ where: { employeeId: w.d.emp1.id } });
    await rejects(out.payslipPdfByLine(db, w.payB, line.id), 404);
    expect((await pay.listDeductionSetup(db, w.payB, MONTH)).map((e) => e.name)).toEqual(["別法人 花子"]);
    expect(await pay.listRuns(db, w.payB, MONTH)).toHaveLength(0);
    // 給与担当は店長・従業員のAPIを使えない
    await rejects(dispatch(db, w.payA, "GET", "manager/stores", new URLSearchParams(), undefined), 403);
  });
});

describe("C18 未認証APIが拒否される", () => {
  it("Cookieなし・不正トークンは401(proxy)。無効ユーザー・旧管理者・存在しないユーザーはTALMO APIの権限を得られない", async () => {
    process.env.SESSION_SECRET = "test-only-secret-not-for-production-use";
    for (const p of ["/api/talmo/me", "/api/talmo/payroll/run?id=x", "/api/payroll", "/api/employees", "/api/pdf/zip"]) {
      const res = await proxy(new NextRequest(`http://localhost${p}`));
      expect(res.status, p).toBe(401);
    }
    const forged = await proxy(new NextRequest("http://localhost/api/talmo/me", { headers: { cookie: "mor_session=forged.token.value" } }));
    expect(forged.status).toBe(401);
    await rejects(loadActor(db, "no-such-user"), 401);
    await admin.user.update({ where: { id: w.d.users.uEmp1.id }, data: { isActive: false } });
    await rejects(loadActor(db, w.d.users.uEmp1.id), 401);
    const legacy = await admin.legacyUser.create({ data: { loginId: "legacy-admin", name: "旧管理者(試験)", passwordHash: "x", role: "admin" } });
    await rejects(loadActor(db, legacy.id), 401); // 旧管理者はlegacy schema。TALMOの利用者としては引けない
    await rejects(dispatch(db, w.emp2, "GET", "no/such/route", new URLSearchParams(), undefined), 404);
  });
});

describe("C19 承認済み勤怠だけで給与締め", () => {
  it("店長が締めていない打刻は給与に採用されず、要確認として確定を止める。締めると採用される", async () => {
    await setupPay();
    await workShift(w.emp1, w.d.store1.id, "2026-12-08", "09:00", "18:00", { breakStart: "12:00", breakEnd: "13:00" });
    let run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    let l1 = run.lines.find((l) => l.employeeId === w.d.emp1.id)!;
    expect(l1.workMinutes).toBe(0);
    expect(l1.flags.map((f) => f.code)).toContain("attendance_unclosed");
    await rejects(pay.finalizeRun(db, w.payA, { runId: run.id }), 409);

    await att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
    run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    l1 = run.lines.find((l) => l.employeeId === w.d.emp1.id)!;
    expect(l1).toMatchObject({ workMinutes: 480, baseSalary: 9600, totalPayment: 12600 });
    expect(l1.flags.map((f) => f.code)).not.toContain("attendance_unclosed");
    // 勤怠なしの時給者は0円・非ブロッキングの注記
    const l4 = run.lines.find((l) => l.employeeId === w.d.emp4.id)!;
    expect(l4.flags.map((f) => f.code)).toEqual(["no_attendance"]);
    expect(run.blockingCount).toBe(0);
    expect((await pay.finalizeRun(db, w.payA, { runId: run.id })).status).toBe("finalized");
  });
  it("勤怠締め後は、締め済みの日の新しい出勤打刻がQRでは記録されず(409)、給与計算の結果は変わらない", async () => {
    await setupPay();
    await workShift(w.emp1, w.d.store1.id, "2026-12-08", "09:00", "18:00", { breakStart: "12:00", breakEnd: "13:00" });
    await att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
    // 締め後の変更は修正申請で扱う。QRでの出勤は拒否され、打刻は1件も増えない
    const before = await admin.timeEvent.count({ where: { employeeId: w.d.emp1.id } });
    await rejects(punchSvc.punch(db, w.emp1, { type: "clock_in", requestKey: key(), storeId: w.d.store1.id }, parseJst("2026-12-09", "09:00")), 409);
    expect(await admin.timeEvent.count({ where: { employeeId: w.d.emp1.id } })).toBe(before);
    const run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    expect(run.lines.find((l) => l.employeeId === w.d.emp1.id)!.workMinutes).toBe(480);
  });
});

describe("C20 確認済み0円と未設定控除を区別", () => {
  it("未設定は要確認で確定不可。確認済み0円・適用なしは0円で確定できる。金額は1円以上のみ", async () => {
    await setupPay({ skipDeductionFor: w.d.emp2.id });
    await workShift(w.emp2, w.d.store1.id, "2026-12-08", "09:00", "18:00", { breakStart: "12:00", breakEnd: "13:00" });
    await att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
    let run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    const l2 = run.lines.find((l) => l.employeeId === w.d.emp2.id)!;
    const f = l2.flags.find((x) => x.code === "deduction_unset")!;
    expect(f.kinds!.sort()).toEqual(["employment", "health", "incomeTax", "pension", "residentTax"]);
    expect(run.blockingCount).toBe(1);
    await rejects(pay.finalizeRun(db, w.payA, { runId: run.id }), 409);

    await rejects(pay.setDeduction(db, w.payA, { employeeId: w.d.emp2.id, targetMonth: MONTH, kind: "health", state: "amount", amount: 0 }), 400);
    const decide = (kind: string, state: string, amount?: number) =>
      pay.setDeduction(db, w.payA, { employeeId: w.d.emp2.id, targetMonth: MONTH, kind, state, amount });
    await decide("health", "amount", 4500);
    await decide("pension", "amount", 3000);
    await decide("employment", "confirmed_zero");
    await decide("incomeTax", "confirmed_zero");
    await decide("residentTax", "not_applicable");
    run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    const after = run.lines.find((l) => l.employeeId === w.d.emp2.id)!;
    expect(after).toMatchObject({ healthInsurance: 4500, pensionInsurance: 3000, employmentInsurance: 0, incomeTax: 0, residentTax: 0, totalDeduction: 7500 });
    expect(after.flags.map((x) => x.code)).not.toContain("deduction_unset");
    expect(run.blockingCount).toBe(0);
    const setup = (await pay.listDeductionSetup(db, w.payA, MONTH)).find((e) => e.employeeId === w.d.emp2.id)!;
    const st = Object.fromEntries(setup.deductions.map((d) => [d.kind, d.status]));
    expect(st).toMatchObject({ health: "amount", employment: "confirmed_zero", residentTax: "not_applicable", care: "not_required" });
  });
  it("控除合計が総支給額を超える場合は確定できない", async () => {
    await setupPay();
    await pay.setDeduction(db, w.payA, { employeeId: w.d.emp4.id, targetMonth: MONTH, kind: "incomeTax", state: "amount", amount: 1000 });
    const run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    expect(run.lines.find((l) => l.employeeId === w.d.emp4.id)!.flags.map((f) => f.code)).toContain("deduction_exceeds_payment");
    await rejects(pay.finalizeRun(db, w.payA, { runId: run.id }), 409);
  });
});

async function monthWithAttendance() {
  await setupPay();
  await workShift(w.emp1, w.d.store1.id, "2026-12-03", "09:00", "20:00", { breakStart: "12:00", breakEnd: "13:00" });
  await workShift(w.emp1, w.d.store2.id, "2026-12-04", "17:00", "23:30");
  await workShift(w.emp2, w.d.store1.id, "2026-12-05", "20:00", "05:00", { breakStart: "23:00", breakEnd: "23:30", outDate: "2026-12-06" });
  await workShift(w.emp4, w.d.store1.id, "2026-12-07", "10:00", "19:00", { breakStart: "13:00", breakEnd: "14:00" });
  await att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
  await att.closeAttendance(db, w.mgr2, { storeId: w.d.store2.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "talmo-test-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("C21 画面・確定版・明細PDF・振込一覧の件数・金額一致", () => {
  it("同一確定版から出した 画面/確定版/PDF/ZIP/振込一覧/CSV/本人明細 の件数と金額が一致する", async () => {
    await setupPay();
    // 本人確認用に社保・雇用保険の控除額を入れる
    await pay.setDeduction(db, w.payA, { employeeId: w.d.emp2.id, targetMonth: MONTH, kind: "health", state: "amount", amount: 4500 });
    await workShift(w.emp1, w.d.store1.id, "2026-12-03", "09:00", "20:00", { breakStart: "12:00", breakEnd: "13:00" });
    await workShift(w.emp1, w.d.store2.id, "2026-12-04", "17:00", "23:30");
    await workShift(w.emp2, w.d.store1.id, "2026-12-05", "20:00", "05:00", { breakStart: "23:00", breakEnd: "23:30", outDate: "2026-12-06" });
    await workShift(w.emp4, w.d.store1.id, "2026-12-07", "10:00", "19:00", { breakStart: "13:00", breakEnd: "14:00" });
    await att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
    await att.closeAttendance(db, w.mgr2, { storeId: w.d.store2.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });

    const draft = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    expect(draft.blockingCount).toBe(0);
    const fin = await pay.finalizeRun(db, w.payA, { runId: draft.id });
    const screen = draft.summary;
    expect(fin.summary).toEqual(screen); // 画面(下書き)=確定版

    // 確定版のDB行
    const lines = await admin.payrollRunLine.findMany({ where: { runId: draft.id } });
    expect(lines).toHaveLength(screen.count);
    expect(lines.reduce((s, l) => s + l.netPayment, 0)).toBe(screen.netPayment);
    for (const l of lines) {
      expect(l.netPayment).toBe(l.totalPayment - l.totalDeduction);
      expect(l.totalPayment).toBe(l.baseSalary + l.overtimeAllowance + l.nightAllowance + l.commuteAllowance);
    }

    // 明細ZIP/PDF: 件数と、各PDFに差引支給額・氏名が載っている
    const zip = await out.payslipZip(db, w.payA, draft.id);
    expect(zip.count).toBe(screen.count);
    expect(zip.totalAmount).toBe(screen.netPayment);
    const z = await JSZip.loadAsync(zip.body);
    const names = Object.keys(z.files);
    expect(names).toHaveLength(screen.count);
    for (const l of lines) {
      const entry = names.find((n) => n.includes(l.employeeName));
      expect(entry, l.employeeName).toBeTruthy();
      const f = path.join(tmp, `${l.id}.pdf`);
      fs.writeFileSync(f, await z.files[entry!].async("nodebuffer"));
      const text = execFileSync("pdftotext", ["-layout", f, "-"], { encoding: "utf8" });
      expect(text).toContain(formatYen(l.netPayment));
      expect(text).toContain(formatYen(l.totalPayment));
      expect(text).toContain(l.employeeName);
      expect(text).not.toContain("�");
    }

    // 振込一覧・CSV
    const tl = await out.transferList(db, w.payA, draft.id);
    const payable = lines.filter((l) => l.netPayment > 0);
    expect(tl.count).toBe(payable.length);
    expect(tl.totalAmount).toBe(payable.reduce((s, l) => s + l.netPayment, 0));
    expect(tl.totalAmount).toBe(screen.transferAmount);
    const csv = await out.transferCsv(db, w.payA, draft.id);
    const rows = csv.body.toString("utf8").replace(/^﻿/, "").trim().split("\r\n").slice(1);
    expect(rows).toHaveLength(tl.count);
    const csvTotal = rows.reduce((s, r) => s + Number(r.split('","')[10]), 0);
    expect(csvTotal).toBe(tl.totalAmount);
    expect(csv.count).toBe(tl.count);

    // 本人の確定済み明細(画面の値)も同じ
    const mine = await pay.listMyPayslips(db, w.emp1);
    const l1 = lines.find((l) => l.employeeId === w.d.emp1.id)!;
    expect(mine).toEqual([expect.objectContaining({ id: l1.id, netPayment: l1.netPayment, totalPayment: l1.totalPayment, version: 1 })]);
    const pdf = await out.myPayslipPdf(db, w.emp1, l1.id);
    expect(pdf.body.subarray(0, 5).toString()).toBe("%PDF-");

    // 出力履歴(件数・金額・ハッシュ)が残る
    const outputs = await admin.payrollOutput.findMany({ where: { runId: draft.id } });
    expect(outputs.map((o) => o.kind).sort()).toEqual(["payslip_zip", "transfer_csv"]);
    expect(outputs.find((o) => o.kind === "transfer_csv")).toMatchObject({ lineCount: tl.count, totalAmount: tl.totalAmount });
  });
});

describe("C22 再取込・再締め・並行承認で重複確定を作らない", () => {
  it("勤怠の再締め(並行含む)は1件。給与の再計算・再確定(並行含む)も確定版は1つ。CSV再出力は同一内容", async () => {
    await monthWithAttendance();
    const recordCount = await admin.attendanceRecord.count();
    // 再締め
    const again = await att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
    expect(again.alreadyClosed).toBe(true);
    await Promise.all([1, 2].map(() => att.closeAttendance(db, w.mgr2, { storeId: w.d.store2.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" })));
    expect(await admin.attendanceRecord.count()).toBe(recordCount);
    expect(await admin.attendanceClose.count()).toBe(2);
    await rejects(att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart: "2026-12-10", periodEnd: "2026-12-20" }), 409);

    // 再計算(下書き上書き)
    const r1 = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    const r2 = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    expect(r2.id).toBe(r1.id);
    expect(await admin.payrollRunLine.count({ where: { runId: r1.id } })).toBe(r1.lines.length);
    expect(await admin.payrollRun.count()).toBe(1);

    // 並行確定
    const fins = await Promise.all([1, 2, 3].map(() => pay.finalizeRun(db, w.payA, { runId: r1.id })));
    expect(fins.filter((f) => !f.alreadyFinalized)).toHaveLength(1);
    expect(await admin.payrollRun.count({ where: { status: "finalized" } })).toBe(1);
    expect(await admin.auditLog.count({ where: { action: "payroll_finalize" } })).toBe(1);

    // 再出力しても同一の振込対象(キー・金額)で、新しい支払対象は増えない
    const c1 = await out.transferCsv(db, w.payA, r1.id);
    const c2 = await out.transferCsv(db, w.payA, r1.id);
    expect(c2.body.equals(c1.body)).toBe(true);
    const keys = c1.body.toString("utf8").split("\r\n").slice(1, -1).map((r) => r.split('","')[0].replace('"', ""));
    expect(new Set(keys).size).toBe(keys.length);
    expect(await admin.payrollRunLine.count({ where: { runId: r1.id } })).toBe(r1.lines.length);
  });

  it("確定後の再計算は訂正版(版2)になり、振込対象は差額だけ。版1は変わらず、二重払いにならない", async () => {
    await monthWithAttendance();
    const v1 = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    await pay.finalizeRun(db, w.payA, { runId: v1.id });
    const v1Net = v1.lines.find((l) => l.employeeId === w.d.emp4.id)!.netPayment;
    const v1Frozen = await admin.payrollRunLine.findMany({ where: { runId: v1.id }, orderBy: { employeeId: "asc" } });

    // 締め後訂正: 試験四郎の所得税を確認済み0円→1,000円(控除が増える=手取りが減る)、試験一郎は時給改定で増額
    await pay.setDeduction(db, w.payA, { employeeId: w.d.emp4.id, targetMonth: MONTH, kind: "incomeTax", state: "amount", amount: 500 });
    await pay.setPayTerm(db, w.payA, { employeeId: w.d.emp1.id, effectiveFrom: "2026-12-01", payType: "hourly", hourlyWage: 1300, commuteAllowance: 3000 });
    const v2 = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    expect(v2.version).toBe(2);
    expect(v2.id).not.toBe(v1.id);
    const fin2 = await pay.finalizeRun(db, w.payA, { runId: v2.id });
    expect(fin2.status).toBe("finalized");

    // 版1は不変
    expect(await admin.payrollRunLine.findMany({ where: { runId: v1.id }, orderBy: { employeeId: "asc" } })).toEqual(v1Frozen);

    const tl2 = await out.transferList(db, w.payA, v2.id);
    const e1 = tl2.rows.find((r) => r.employeeName === "試験 一郎")!;
    const e1v1 = v1.lines.find((l) => l.employeeId === w.d.emp1.id)!;
    const e1v2 = v2.lines.find((l) => l.employeeId === w.d.emp1.id)!;
    expect(e1v2.netPayment).toBeGreaterThan(e1v1.netPayment);
    expect(e1.amount).toBe(e1v2.netPayment - e1v1.netPayment); // 差額だけ
    expect(e1.kind).toBe("訂正差額");
    // 手取りが減った人は振込対象外で、過払いとして別掲
    expect(tl2.rows.map((r) => r.employeeName)).not.toContain("試験 四郎");
    expect(tl2.overpaid).toEqual([{ employeeName: "試験 四郎", amount: v1Net - v2.lines.find((l) => l.employeeId === w.d.emp4.id)!.netPayment }]);
    // 変更のない人は振込対象に再度載らない
    expect(tl2.rows.map((r) => r.employeeName)).not.toContain("試験 二郎");
    // 版ごとの累計振込額 = 最新の手取り(過払い者を除く)を超えない
    const tl1 = await out.transferList(db, w.payA, v1.id);
    const paid = (name: string) => [...tl1.rows, ...tl2.rows].filter((r) => r.employeeName === name).reduce((s, r) => s + r.amount, 0);
    expect(paid("試験 一郎")).toBe(e1v2.netPayment);
    // 振込管理キーは版ごとに異なる(版1のキーを再取込しても版2は別キー)
    expect(new Set([...tl1.rows, ...tl2.rows].map((r) => r.key)).size).toBe(tl1.rows.length + tl2.rows.length);
    // 版2を再確定・再出力しても版は増えない
    await pay.finalizeRun(db, w.payA, { runId: v2.id });
    expect(await admin.payrollRun.count({ where: { status: "finalized" } })).toBe(2);
    // 従業員の明細一覧には版1と訂正版が並び、訂正版と分かる
    expect((await pay.listMyPayslips(db, w.emp1)).map((p) => p.version)).toEqual([2, 1]);
  });

  it("計算後にデータが変わった下書きは確定できない(再計算が必要)", async () => {
    await monthWithAttendance();
    const run = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    await pay.setDeduction(db, w.payA, { employeeId: w.d.emp4.id, targetMonth: MONTH, kind: "incomeTax", state: "amount", amount: 300 });
    await rejects(pay.finalizeRun(db, w.payA, { runId: run.id }), 409);
    const again = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    expect((await pay.finalizeRun(db, w.payA, { runId: again.id })).status).toBe("finalized");
  });
});
