/**
 * 商用共用基盤 Phase B: 2法人の並行実行で混在しないことの試験。
 * 一覧・詳細・更新・勤怠・給与・PDF/ZIP/振込・監査を、2法人分まとめて同時に実行する(PostgreSQLの別接続・別トランザクション)。
 * 実行はすべてアプリ通常ロール(talmo_app)+ RLS。結果は、単独実行した場合と同じであり、別法人の行・名前が混ざらないことを確認する。
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import JSZip from "jszip";
import { db, admin, freshWorld, workShift, qrPunch, disconnectAll, key, MONTH, PAY_DATE, type World } from "./fixture";
import { dispatch } from "@/lib/talmo/api";
import { HttpError, type Actor } from "@/lib/talmo/authz";
import * as shift from "@/lib/talmo/services/shift";
import * as att from "@/lib/talmo/services/attendance";
import * as pay from "@/lib/talmo/services/payroll";
import * as out from "@/lib/talmo/services/outputs";
import { rawClient } from "../testDb";

/** 打刻はQR経由だけ。従来の呼び方のまま、店舗の表示セッションを用意したQR打刻の確定処理(punchByQr)を使う */
const punchSvc = {
  punch: (_db: unknown, actor: Actor, input: { type: string; requestKey?: string; storeId?: string }, at?: Date) => qrPunch(actor, input, at),
};

let w: World;
beforeEach(async () => {
  w = await freshWorld();
});
afterAll(async () => {
  await disconnectAll();
});

const api = (actor: Actor, method: "GET" | "POST", path: string, query: Record<string, string> = {}, body?: unknown) =>
  dispatch(db, actor, method, path, new URLSearchParams(query), body);
const json = async (p: ReturnType<typeof api>) => {
  const r = await p;
  if (r.kind !== "json") throw new Error("json expected");
  return r.data as never as Record<string, unknown> & unknown[];
};

type FlowResult = {
  runId: string;
  total: number;
  net: number;
  lineNames: string[];
  zipNames: string[];
  zipPdfCount: number;
  csvRows: number;
  csvText: string;
  outputKinds: string[];
};

/** 1法人分の「勤怠締め → 給与条件・控除 → 計算 → 確定 → 振込/PDF/ZIP」 */
async function companyFlow(c: "A" | "B"): Promise<FlowResult> {
  const isA = c === "A";
  const mgr = isA ? w.mgr1 : w.mgrB;
  const payer = isA ? w.payA : w.payB;
  const storeId = isA ? w.d.store1.id : w.d.storeB.id;
  const people = isA
    ? [
        { actor: w.emp1, id: w.d.emp1.id, wage: 1200, commute: 3000 },
        { actor: w.emp2, id: w.d.emp2.id, wage: 1100, commute: 0 },
        { actor: w.emp4, id: w.d.emp4.id, wage: 1000, commute: 0 },
      ]
    : [{ actor: w.empB, id: w.d.empB.id, wage: 1300, commute: 0 }];

  // 打刻(従業員)→ 勤怠締め(店長)。2つの法人で同時に進む
  for (const day of ["2026-12-08", "2026-12-09", "2026-12-10"]) {
    await Promise.all(people.map((p) => workShift(p.actor, storeId, day, "09:00", "18:00", { breakStart: "12:00", breakEnd: "13:00" })));
  }
  await att.closeAttendance(db, mgr, { storeId, periodStart: "2026-12-01", periodEnd: "2026-12-31" });

  for (const p of people) {
    await pay.setPayTerm(db, payer, { employeeId: p.id, effectiveFrom: "2026-04-01", payType: "hourly", hourlyWage: p.wage, commuteAllowance: p.commute });
    for (const kind of ["incomeTax", "residentTax"]) {
      await pay.setDeduction(db, payer, { employeeId: p.id, targetMonth: MONTH, kind, state: "confirmed_zero" });
    }
  }
  if (isA) {
    // 月給者・社保の控除も承認する(法人Aの試験二郎は社保・雇用保険に加入)
    for (const kind of ["health", "pension", "employment"]) {
      await pay.setDeduction(db, payer, { employeeId: w.d.emp2.id, targetMonth: MONTH, kind, state: "confirmed_zero" });
    }
    await pay.setPayTerm(db, payer, { employeeId: w.d.emp3.id, effectiveFrom: "2026-04-01", payType: "monthly", monthlyAmount: 250000, commuteAllowance: 10000 });
    for (const kind of ["incomeTax", "residentTax"]) {
      await pay.setDeduction(db, payer, { employeeId: w.d.emp3.id, targetMonth: MONTH, kind, state: "confirmed_zero" });
    }
  }
  const draft = await pay.computeDraft(db, payer, { targetMonth: MONTH, payDate: PAY_DATE });
  await pay.finalizeRun(db, payer, { runId: draft.id });
  const run = await pay.getRun(db, payer, draft.id);

  // 帳票: ZIP・PDF・振込CSV・振込一覧を並行して取得
  const [zip, csv, list, ...pdfs] = await Promise.all([
    out.payslipZip(db, payer, run.id),
    out.transferCsv(db, payer, run.id),
    out.transferList(db, payer, run.id),
    ...run.lines.map((l) => out.payslipPdfByLine(db, payer, l.id)),
  ]);
  const z = await JSZip.loadAsync(zip.body);
  expect(pdfs.every((p) => p.body.subarray(0, 4).toString() === "%PDF")).toBe(true);
  const kinds = (await admin.payrollOutput.findMany({ where: { runId: run.id } })).map((o) => o.kind).sort();
  return {
    runId: run.id,
    total: run.summary.totalPayment,
    net: run.summary.netPayment,
    lineNames: run.lines.map((l) => l.employeeName).sort(),
    zipNames: Object.keys(z.files).sort(),
    zipPdfCount: Object.keys(z.files).length,
    csvRows: list.count,
    csvText: csv.body.toString("utf8"),
    outputKinds: kinds,
  };
}

const strip = (r: FlowResult) => ({ total: r.total, net: r.net, lineNames: r.lineNames, zipNames: r.zipNames, csvRows: r.csvRows, outputKinds: r.outputKinds });

describe("2法人の並行実行(勤怠 → 給与 → 確定 → PDF/ZIP/振込)", () => {
  it("2法人を同時に流しても、単独で流した結果と同じで、別法人の行・名前・金額が混ざらない(3回繰り返す)", async () => {
    // 単独実行(基準)
    const soloA = await companyFlow("A");
    const soloB = await companyFlow("B");
    for (let round = 1; round <= 3; round++) {
      w = await freshWorld();
      const [a, b] = await Promise.all([companyFlow("A"), companyFlow("B")]);
      expect(strip(a), `round${round} A`).toEqual(strip(soloA));
      expect(strip(b), `round${round} B`).toEqual(strip(soloB));
      // 混在検査: A側の成果物にBの氏名・口座・番号が無く、B側にAが無い
      for (const text of [a.csvText, ...a.zipNames, ...a.lineNames]) expect(text).not.toMatch(/別法人|T-B001/);
      for (const text of [b.csvText, ...b.zipNames, ...b.lineNames]) expect(text).not.toMatch(/試験 |T-A00/);
      expect(b.lineNames).toEqual(["別法人 花子"]);
      expect(a.lineNames).toHaveLength(4);

      // DBの結果も法人ごとに独立: 行の親子の法人が一致し、版・出力・監査が法人ごとに揃う
      const runs = await admin.payrollRun.findMany({ include: { lines: true, outputs: true }, orderBy: { companyId: "asc" } });
      expect(runs).toHaveLength(2);
      for (const r of runs) {
        expect(r.status).toBe("finalized");
        expect(r.version).toBe(1);
        expect(r.lines.every((l) => l.companyId === r.companyId)).toBe(true);
        expect(r.outputs.every((o) => o.companyId === r.companyId)).toBe(true);
        expect(r.outputs.map((o) => o.kind).sort()).toEqual([...Array(r.lines.length).fill("payslip_pdf"), "payslip_zip", "transfer_csv"].sort());
      }
      const crossRefs = await admin.$queryRaw<{ n: number }[]>`
        SELECT (
          (SELECT count(*) FROM payroll_run_lines l JOIN payroll_runs r ON r.id = l."runId" WHERE l."companyId" <> r."companyId") +
          (SELECT count(*) FROM payroll_run_lines l JOIN employees e ON e.id = l."employeeId" WHERE l."companyId" <> e."companyId") +
          (SELECT count(*) FROM attendance_records a JOIN employees e ON e.id = a."employeeId" WHERE a."companyId" <> e."companyId") +
          (SELECT count(*) FROM attendance_records a JOIN stores s ON s.id = a."storeId" WHERE a."companyId" <> s."companyId") +
          (SELECT count(*) FROM time_events t JOIN employees e ON e.id = t."employeeId" WHERE t."companyId" <> e."companyId") +
          (SELECT count(*) FROM audit_logs al JOIN users u ON u.id = al."userId" WHERE al."companyId" <> u."companyId")
        )::int AS n`;
      expect(crossRefs[0].n, "法人をまたぐ親子参照が1件も無い").toBe(0);
      const audits = await admin.auditLog.groupBy({ by: ["companyId", "action"], _count: true });
      for (const company of [w.d.companyA.id, w.d.companyB.id]) {
        const acts = audits.filter((g) => g.companyId === company).map((g) => g.action);
        expect(acts).toEqual(expect.arrayContaining(["pay_term_set", "payroll_finalize", "payroll_output_payslip_zip", "payroll_output_transfer_csv", "attendance_close"]));
      }
      expect(await admin.auditLog.count({ where: { OR: [{ companyId: w.d.companyA.id, userId: { in: [w.d.users.payB.id, w.d.users.mgrB.id, w.d.users.uEmpB.id] } }, { companyId: w.d.companyB.id, userId: { in: [w.d.users.payA.id, w.d.users.mgr1.id] } }] } })).toBe(0);
    }
  });

  it("一覧・詳細・更新・勤怠・給与・PDF・振込の読取を2法人が入り乱れて同時に実行しても、各結果は自法人のデータだけ", async () => {
    // 各法人1期間分を確定しておく
    const [a, b] = await Promise.all([companyFlow("A"), companyFlow("B")]);
    const lineA = await admin.payrollRunLine.findFirstOrThrow({ where: { runId: a.runId } });
    const lineB = await admin.payrollRunLine.findFirstOrThrow({ where: { runId: b.runId } });
    const periodA = await shift.createPeriod(db, w.mgr1, { storeId: w.d.store1.id, startDate: "2026-12-01", endDate: "2026-12-31" });
    const periodB = await shift.createPeriod(db, w.mgrB, { storeId: w.d.storeB.id, startDate: "2026-12-01", endDate: "2026-12-31" });

    type Check = () => Promise<void>;
    const checks: Check[] = [];
    const own = (name: string, text: string, mine: "A" | "B") => {
      const foreign = mine === "A" ? /別法人|T-B001/ : /試験 |T-A00|架空商事/;
      expect(text, `${name}: ${mine}の応答に他法人の文字列が混ざる`).not.toMatch(foreign);
    };
    for (let i = 0; i < 6; i++) {
      checks.push(
        // 法人A
        async () => own("me", JSON.stringify(await json(api(w.payA, "GET", "me"))), "A"),
        async () => own("setup", JSON.stringify(await json(api(w.payA, "GET", "payroll/setup", { month: MONTH }))), "A"),
        async () => own("runs", JSON.stringify(await json(api(w.payA, "GET", "payroll/runs", { month: MONTH }))), "A"),
        async () => own("run", JSON.stringify(await json(api(w.payA, "GET", "payroll/run", { id: a.runId }))), "A"),
        async () => own("transfer", JSON.stringify(await json(api(w.payA, "GET", "payroll/transfer-list", { id: a.runId }))), "A"),
        async () => own("board", JSON.stringify(await json(api(w.mgr1, "GET", "manager/board", { periodId: periodA.id }))), "A"),
        async () => own("attendance", JSON.stringify(await json(api(w.mgr1, "GET", "manager/attendance", { storeId: w.d.store1.id, from: "2026-12-01", to: "2026-12-31" }))), "A"),
        async () => own("payslips", JSON.stringify(await json(api(w.emp1, "GET", "employee/payslips"))), "A"),
        async () => {
          const r = await api(w.payA, "GET", "payroll/payslip-pdf", { id: lineA.id });
          expect(r.kind).toBe("binary");
        },
        async () => {
          await api(w.payA, "POST", "payroll/holiday", {}, { date: `2026-12-${String(20 + i).padStart(2, "0")}`, kind: "scheduled" });
        },
        // 法人B
        async () => own("me", JSON.stringify(await json(api(w.payB, "GET", "me"))), "B"),
        async () => own("setup", JSON.stringify(await json(api(w.payB, "GET", "payroll/setup", { month: MONTH }))), "B"),
        async () => own("runs", JSON.stringify(await json(api(w.payB, "GET", "payroll/runs", { month: MONTH }))), "B"),
        async () => own("run", JSON.stringify(await json(api(w.payB, "GET", "payroll/run", { id: b.runId }))), "B"),
        async () => own("transfer", JSON.stringify(await json(api(w.payB, "GET", "payroll/transfer-list", { id: b.runId }))), "B"),
        async () => own("board", JSON.stringify(await json(api(w.mgrB, "GET", "manager/board", { periodId: periodB.id }))), "B"),
        async () => own("attendance", JSON.stringify(await json(api(w.mgrB, "GET", "manager/attendance", { storeId: w.d.storeB.id, from: "2026-12-01", to: "2026-12-31" }))), "B"),
        async () => own("payslips", JSON.stringify(await json(api(w.empB, "GET", "employee/payslips"))), "B"),
        async () => {
          const r = await api(w.payB, "GET", "payroll/payslip-pdf", { id: lineB.id });
          expect(r.kind).toBe("binary");
        },
        async () => {
          await api(w.payB, "POST", "payroll/holiday", {}, { date: `2026-12-${String(20 + i).padStart(2, "0")}`, kind: "legal" });
        },
        // 越境の試行(失敗が正しい)も混ぜる
        async () => {
          await expect(api(w.payA, "GET", "payroll/run", { id: b.runId })).rejects.toMatchObject({ status: 404 });
          await expect(api(w.payB, "GET", "payroll/payslip-pdf", { id: lineA.id })).rejects.toMatchObject({ status: 404 });
          await expect(api(w.mgr1, "GET", "manager/board", { periodId: periodB.id })).rejects.toMatchObject({ status: 403 });
        }
      );
    }
    // 順序を入れ替えて、同時に全部流す
    const shuffled = checks.map((c, i) => [(i * 7919) % checks.length, c] as const).sort((x, y) => x[0] - y[0]).map(([, c]) => c);
    await Promise.all(shuffled.map((c) => c()));

    // 更新(休日)は各法人の行だけに入り、種別も取り違えていない
    const holidays = await admin.holidayDate.findMany({ orderBy: [{ companyId: "asc" }, { date: "asc" }] });
    expect(holidays.filter((h) => h.companyId === w.d.companyA.id)).toHaveLength(6);
    expect(holidays.filter((h) => h.companyId === w.d.companyA.id).every((h) => h.kind === "scheduled" && h.createdById === w.d.users.payA.id)).toBe(true);
    expect(holidays.filter((h) => h.companyId === w.d.companyB.id)).toHaveLength(6);
    expect(holidays.filter((h) => h.companyId === w.d.companyB.id).every((h) => h.kind === "legal" && h.createdById === w.d.users.payB.id)).toBe(true);
  });

  it("同じ requestKey の打刻を同時に5回送っても1件だけ記録される(PostgreSQLの一意制約・SAVEPOINT・従業員単位の直列化)。10回繰り返しても安定", async () => {
    for (let round = 0; round < 10; round++) {
      const k = key();
      const results = await Promise.all(
        Array.from({ length: 5 }, () => punchSvc.punch(db, w.emp1, { type: "clock_in", requestKey: k, storeId: w.d.store1.id }))
      );
      expect(results.filter((r) => !r.duplicate), `round ${round}`).toHaveLength(1);
      expect(results.filter((r) => r.duplicate)).toHaveLength(4);
      expect(new Set(results.map((r) => r.id)).size).toBe(1);
      await punchSvc.punch(db, w.emp1, { type: "clock_out", requestKey: key() }); // 次のラウンドのため退勤
    }
    expect(await admin.timeEvent.count({ where: { employeeId: w.d.emp1.id } })).toBe(20);
    // 別法人の同時打刻は互いを待たせず、取り違えない
    const [a, b] = await Promise.all([
      punchSvc.punch(db, w.emp2, { type: "clock_in", requestKey: key(), storeId: w.d.store1.id }),
      punchSvc.punch(db, w.empB, { type: "clock_in", requestKey: key(), storeId: w.d.storeB.id }),
    ]);
    expect((await admin.timeEvent.findUniqueOrThrow({ where: { id: a.id } })).companyId).toBe(w.d.companyA.id);
    expect((await admin.timeEvent.findUniqueOrThrow({ where: { id: b.id } })).companyId).toBe(w.d.companyB.id);
  });

  it("同じ給与期間の確定を同時に2回実行しても、確定は1回だけ(二重確定・二重の監査記録をしない)", async () => {
    await workShift(w.emp1, w.d.store1.id, "2026-12-08", "09:00", "18:00", { breakStart: "12:00", breakEnd: "13:00" });
    await att.closeAttendance(db, w.mgr1, { storeId: w.d.store1.id, periodStart: "2026-12-01", periodEnd: "2026-12-31" });
    for (const [id, wage] of [[w.d.emp1.id, 1200], [w.d.emp2.id, 1100], [w.d.emp4.id, 1000]] as const) {
      await pay.setPayTerm(db, w.payA, { employeeId: id, effectiveFrom: "2026-04-01", payType: "hourly", hourlyWage: wage });
    }
    await pay.setPayTerm(db, w.payA, { employeeId: w.d.emp3.id, effectiveFrom: "2026-04-01", payType: "monthly", monthlyAmount: 250000 });
    for (const e of [w.d.emp1, w.d.emp2, w.d.emp3, w.d.emp4]) {
      const kinds = ["incomeTax", "residentTax", ...(e.id === w.d.emp2.id ? ["health", "pension", "employment"] : [])];
      for (const kind of kinds) await pay.setDeduction(db, w.payA, { employeeId: e.id, targetMonth: MONTH, kind, state: "confirmed_zero" });
    }
    const draft = await pay.computeDraft(db, w.payA, { targetMonth: MONTH, payDate: PAY_DATE });
    const settled = await Promise.allSettled([pay.finalizeRun(db, w.payA, { runId: draft.id }), pay.finalizeRun(db, w.payA, { runId: draft.id })]);
    const ok = settled.filter((s) => s.status === "fulfilled");
    const ng = settled.filter((s): s is PromiseRejectedResult => s.status === "rejected");
    expect(ok.length + ng.length).toBe(2);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    for (const r of ng) expect(r.reason).toBeInstanceOf(HttpError);
    expect(await admin.payrollRun.count({ where: { status: "finalized" } })).toBe(1);
    expect(await admin.auditLog.count({ where: { action: "payroll_finalize" } }), "確定の監査記録は1回だけ").toBe(1);
  });

  it("接続プールを再利用しても法人コンテキストが持ち越されない(同時リクエストの後、素の接続は0行・別法人のコンテキストは自法人の行だけ)", async () => {
    await Promise.all(Array.from({ length: 30 }, (_, i) => api(i % 2 === 0 ? w.payA : w.payB, "GET", "payroll/setup", { month: MONTH })));
    const c = await rawClient("app");
    try {
      expect((await c.query(`SELECT count(*)::int AS n FROM employees`)).rows[0].n).toBe(0);
    } finally {
      await c.end();
    }
    // 各リクエストが開いたトランザクションが残っていない
    const stuck = await admin.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = 'talmo_app' AND state = 'idle in transaction'`;
    expect(stuck[0].n).toBe(0);
  });
});
