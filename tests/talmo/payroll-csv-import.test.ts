/**
 * 給与条件・控除のCSV一括登録(実DB: talmo_app・RLS有効)。
 */
import { readFileSync } from "node:fs";
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { db, freshWorld, type World, admin, disconnectAll, PAY_DATE } from "./fixture";
import { HttpError, loadActor, type Actor } from "@/lib/talmo/authz";
import { dispatch } from "@/lib/talmo/api";
import { resetRateLimits } from "@/lib/talmo/rateLimit";
import { PAYROLL_CSV_HEADERS, PAYROLL_CSV_TEMPLATE_PATH, decodePayrollCsv } from "@/lib/talmo/payrollCsv";
import { commitPayrollImport, previewPayrollImport } from "@/lib/talmo/services/payrollImport";
import * as pay from "@/lib/talmo/services/payroll";

const JAN = "2027-01";
let w: World;
beforeEach(async () => {
  w = await freshWorld();
  resetRateLimits();
});
afterAll(async () => {
  await disconnectAll();
});

type Cells = { no: string; month?: string; date?: string; type?: string; wage?: string; ded?: string[] };
const line = ({ no, month = JAN, date = "", type = "", wage = "", ded = [] }: Cells) =>
  [no, month, date, type, wage, ...Array.from({ length: 7 }, (_, i) => ded[i] ?? "")].join(",");
const csv = (...rows: (Cells | string)[]) => [PAYROLL_CSV_HEADERS.join(","), ...rows.map((r) => (typeof r === "string" ? r : line(r)))].join("\r\n") + "\r\n";

const no = async (id: string) => (await admin.employee.findUniqueOrThrow({ where: { id } })).employeeNumber!;
const preview = (actor: Actor, text: string) => previewPayrollImport(db, actor, { targetMonth: JAN, csv: text });
const commit = (actor: Actor, text: string, digest: string) => commitPayrollImport(db, actor, { targetMonth: JAN, csv: text, digest });
const counts = async () => ({
  terms: await admin.payTerm.count(),
  deductions: await admin.deductionDecision.count(),
  runs: await admin.payrollRun.count(),
  audits: await admin.auditLog.count({ where: { action: { in: ["pay_term_set", "deduction_decide"] } } }),
});
const status = async (p: Promise<unknown>, code: number) => {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(HttpError);
  expect((e as HttpError).status).toBe(code);
};

describe("CSVの形式", () => {
  it("テンプレートはBOM付きの見出しだけで、Shift_JISで保存したCSVも読める", () => {
    const bytes = readFileSync(`public${PAYROLL_CSV_TEMPLATE_PATH}`);
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(decodePayrollCsv(bytes)).toBe(`${PAYROLL_CSV_HEADERS.join(",")}\r\n`);
    expect(decodePayrollCsv(new Uint8Array([0x8e, 0x9e, 0x8b, 0x8b]))).toBe("時給");
  });
});

describe("一括登録", () => {
  it("1月分だけを登録し、12月の条件・控除と今の設定を変えない。同じ内容の再送は登録しない", async () => {
    const id = w.d.emp3.id;
    await pay.setPayTerm(db, w.payA, { employeeId: id, effectiveFrom: "2026-04-01", payType: "monthly", monthlyAmount: 250000, commuteAllowance: 5000, fixedOvertimeAmount: 30000, holidayBasisCents: 150000, previewPaymentMethod: "cash" });
    for (const month of ["2026-12", JAN]) await pay.setDeduction(db, w.payA, { employeeId: id, targetMonth: month, kind: "other", state: "amount", amount: 100, label: "社宅" });
    await pay.setDeduction(db, w.payA, { employeeId: id, targetMonth: JAN, kind: "residentTax", state: "amount", amount: 9000 });
    const december = () => admin.deductionDecision.findMany({ where: { targetMonth: "2026-12" }, orderBy: { id: "asc" } });
    const oldTerm = () => admin.payTerm.findFirstOrThrow({ where: { employeeId: id, effectiveFrom: "2026-04-01" } });
    const before = { december: await december(), term: await oldTerm(), ...(await counts()) };

    const text = csv({ no: await no(id), type: "月給", wage: "260000", ded: ["", "", "", "", "0", "", "200"] });
    const p = await preview(w.payA, text);
    expect(p.errors).toEqual([]);
    expect(p.changeCount).toBe(3);
    expect(p.rows[0].changes.map((c) => c.overwrite)).toEqual([false, false, true]);
    expect((await counts()).audits).toBe(before.audits); // preview は書き込まない

    expect(await commit(w.payA, text, p.digest!)).toEqual({ employees: 1, payTerms: 1, deductions: 2 });
    expect(await admin.payTerm.findFirstOrThrow({ where: { employeeId: id, effectiveFrom: "2027-01-01" } })).toMatchObject({ monthlyAmount: 260000, commuteAllowance: 5000, fixedOvertimeAmount: 30000, holidayBasisCents: 150000, previewPaymentMethod: "cash" });
    const jan = await admin.deductionDecision.findMany({ where: { employeeId: id, targetMonth: JAN } });
    const by = Object.fromEntries(jan.map((d) => [d.kind, d]));
    expect(by.other).toMatchObject({ amount: 200, label: "社宅" });
    expect(by.incomeTax).toMatchObject({ state: "confirmed_zero", amount: 0 });
    expect(by.residentTax).toMatchObject({ amount: 9000 }); // 空欄は変えない
    expect(await december()).toEqual(before.december);
    expect(await oldTerm()).toEqual(before.term);
    expect(await counts()).toMatchObject({ audits: before.audits + 3, runs: before.runs });

    await status(commit(w.payA, text, p.digest!), 409);
    expect((await preview(w.payA, text)).digest).toBeNull(); // 変更なし
  });

  it("不正な行が1つでもあれば、行番号つきのエラーにして1件も登録しない", async () => {
    const [a, b, c] = [await no(w.d.emp1.id), await no(w.d.emp2.id), await no(w.d.emp4.id)];
    await admin.employee.update({ where: { id: w.d.emp4.id }, data: { status: "resigned" } });
    const good = { no: a, type: "時給", wage: "1300" };
    const before = await counts();
    const cases: (Cells | string)[] = [
      good, // 重複
      { no: "NOPE", type: "時給", wage: "1300" },
      { no: c, type: "時給", wage: "1300" }, // 退職
      { no: await no(w.d.empB.id).then((x) => `${x}-B`), type: "時給", wage: "1300" },
      { no: b, month: "2026-12", type: "時給", wage: "1300" },
      { no: b, type: "時給" },
      { no: b, date: "2027-02-01", type: "時給", wage: "1300" },
      { no: b, type: "時給", wage: "0" },
      { no: b, ded: ["-1"] },
      `${b},${JAN}`,
    ];
    for (const bad of cases) {
      const p = await preview(w.payA, csv(good, bad));
      expect(p.errors.map((e) => e.row), JSON.stringify(bad)).toEqual([3]);
      expect(p.digest).toBeNull();
      await status(commit(w.payA, csv(good, bad), "0".repeat(64)), 409);
    }
    expect(await counts()).toEqual(before);
  });

  it("確認後にデータが変わった場合と、確定済みの月は登録しない", async () => {
    const id = w.d.emp1.id;
    const text = csv({ no: await no(id), type: "時給", wage: "1300", ded: ["", "", "", "", "500"] });
    const p = await preview(w.payA, text);
    await pay.setDeduction(db, w.payA, { employeeId: id, targetMonth: JAN, kind: "incomeTax", state: "amount", amount: 700 });
    const before = await counts();
    await status(commit(w.payA, text, p.digest!), 409);
    expect(await counts()).toEqual(before);

    const again = await preview(w.payA, text);
    await admin.payrollRun.create({ data: { companyId: w.d.companyA.id, targetMonth: JAN, version: 1, status: "finalized", payDate: PAY_DATE, finalizedAt: new Date(), finalizedById: w.payA.userId } });
    await status(preview(w.payA, text), 409);
    await status(commit(w.payA, text, again.digest!), 409);
    expect(await counts()).toEqual({ ...before, runs: before.runs + 1 });
  });

  it("給与の権限がない店長・従業員は使えず、他の法人の従業員には届かない。付与された店長は使える", async () => {
    const number = await no(w.d.emp1.id);
    const text = csv({ no: number, type: "時給", wage: "1300" });
    const call = (actor: Actor, path: string, body: object) => dispatch(db, actor, "POST", `payroll/import/${path}`, new URLSearchParams(), body);
    for (const actor of [w.mgr1, w.emp1]) {
      await status(call(actor, "preview", { targetMonth: JAN, csv: text }), 403);
      await status(call(actor, "commit", { targetMonth: JAN, csv: text, digest: "0".repeat(64) }), 403);
      await status(preview(actor, text), 403);
    }
    // 法人Bに同じ番号がなければ「見つからない」。同じ番号があっても法人Bの従業員だけが対象
    const other = await preview(w.payB, csv({ no: "ONLY-A", type: "時給", wage: "1300" }));
    expect(other.errors).toHaveLength(1);
    await admin.employee.update({ where: { id: w.d.emp1.id }, data: { employeeNumber: "ONLY-A" } });
    expect((await preview(w.payB, csv({ no: "ONLY-A", type: "時給", wage: "1300" }))).rows).toEqual([]);

    await admin.$executeRaw`INSERT INTO public.user_payroll_access ("userId", "companyId", reason) VALUES (${w.d.users.mgr1.id}, ${w.d.companyA.id}, 'test-approval')`;
    const manager = await loadActor(db, w.d.users.mgr1.id);
    const granted = csv({ no: "ONLY-A", type: "時給", wage: "1300" });
    const p = (await call(manager, "preview", { targetMonth: JAN, csv: granted })) as { data: { digest: string } };
    await call(manager, "commit", { targetMonth: JAN, csv: granted, digest: p.data.digest });
    expect(await admin.payTerm.count({ where: { employeeId: w.d.emp1.id, effectiveFrom: "2027-01-01" } })).toBe(1);
  });
});
