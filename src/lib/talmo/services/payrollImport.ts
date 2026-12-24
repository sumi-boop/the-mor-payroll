/**
 * 給与条件・控除のCSV一括登録。書き込みは画面の1件ずつの登録と同じ setPayTerm / setDeduction(監査も同じ)。
 * 給与の計算・確定・通知はしない。
 */
import { createHash } from "node:crypto";
import { type Actor, type Db, HttpError, requirePayrollAccess, scoped } from "../authz";
import { DEDUCTION_LABELS, requiredDeductionKinds, termAt } from "../payCalc";
import { type CsvError, parsePayrollCsv } from "../payrollCsv";
import { tenantDb } from "../tenant";
import { MONTH_RE, monthRange } from "../time";
import { lockPayrollInputs } from "./commute";
import { setDeduction, setPayTerm } from "./payroll";

export type ImportChange = { label: string; before: string | null; after: string; overwrite: boolean };
export type ImportRow = { row: number; employeeNumber: string; name: string; effectiveFrom: string | null; changes: ImportChange[]; warnings: string[] };
export type ImportPreview = { targetMonth: string; rows: ImportRow[]; errors: CsvError[]; changeCount: number; digest: string | null };

type Input = { targetMonth: string; csv: string };
type Write =
  | { type: "term"; input: Parameters<typeof setPayTerm>[2] }
  | { type: "deduction"; input: Parameters<typeof setDeduction>[2] };

const yen = (n: number) => `${n.toLocaleString("ja-JP")}円`;
const rateText = (payType: string, amount: number | null) => `${payType === "hourly" ? "時給" : "月給"}${yen(amount ?? 0)}`;
const deductionText = (state: string, amount: number) =>
  state === "amount" ? yen(amount) : state === "confirmed_zero" ? "確認済み0円" : state === "not_applicable" ? "適用なし" : "未設定";

async function buildPlan(db: Db, actor: Actor, { targetMonth, csv }: Input) {
  if (!MONTH_RE.test(targetMonth)) throw new HttpError(400, "対象年月が正しくありません");
  const finalized = await tenantDb(db, actor).payrollRuns.latestFinalized(targetMonth); // 法人条件つきrepository経由(tenant-boundary の ratchet)
  if (finalized) throw new HttpError(409, `${targetMonth}は確定済みの給与があるため、一括登録できません`);

  const parsed = parsePayrollCsv(csv, targetMonth);
  const errors = [...parsed.errors];
  const employees = parsed.rows.length === 0 ? [] : await tenantDb(db, actor).employees.byNumbersForImport(parsed.rows.map((r) => r.employeeNumber), targetMonth);
  const { last } = monthRange(targetMonth);
  const rows: ImportRow[] = [];
  const writes: Write[] = [];
  /** preview と commit の間に変わってはいけないもの */
  const basis: unknown[] = [];

  for (const r of parsed.rows) {
    const reject = (message: string) => errors.push({ row: r.row, message });
    const found = employees.filter((e) => e.employeeNumber === r.employeeNumber);
    if (found.length === 0) {
      reject("この従業員番号の従業員が見つかりません(先頭の0が消えていないか確認してください)");
      continue;
    }
    if (found.length > 1) {
      reject("同じ従業員番号の従業員が複数いるため、特定できません");
      continue;
    }
    const e = found[0];
    if (e.status !== "active") {
      reject("在籍中ではない従業員は登録できません");
      continue;
    }

    const warnings = [...r.warnings];
    const changes: ImportChange[] = [];
    let effectiveFrom: string | null = null;

    if (r.rate) {
      const { payType, amount, effectiveFrom: from } = r.rate;
      const same = e.payTerms.find((t) => t.effectiveFrom === from);
      const base = same ?? termAt(e.payTerms, from);
      const baseAmount = base ? (base.payType === "hourly" ? base.hourlyWage : base.monthlyAmount) : null;
      // 適用日時点の条件と同じなら、新しい条件は作らない
      if (!base || base.payType !== payType || baseAmount !== amount) {
        effectiveFrom = from;
        const keepMonthly = payType === "monthly" && base?.payType === "monthly";
        writes.push({
          type: "term",
          input: {
            employeeId: e.id,
            effectiveFrom: from,
            payType,
            hourlyWage: payType === "hourly" ? amount : null,
            monthlyAmount: payType === "monthly" ? amount : null,
            commuteAllowance: base?.commuteAllowance ?? 0,
            fixedOvertimeAmount: keepMonthly ? base.fixedOvertimeAmount : 0,
            holidayBasisCents: keepMonthly ? base.holidayBasisCents : null,
            previewPaymentMethod: (base?.previewPaymentMethod ?? null) as "transfer" | "cash" | null,
          },
        });
        changes.push({
          label: "給与条件",
          before: base ? `${rateText(base.payType, baseAmount)}(${base.effectiveFrom}〜)` : null,
          after: `${rateText(payType, amount)}(${from}〜)`,
          overwrite: !!same,
        });
        if (base?.payType === "monthly" && payType === "hourly" && (base.fixedOvertimeAmount > 0 || base.holidayBasisCents != null)) {
          warnings.push("時給に変わるため、固定残業代・休日労働の時給基準は解除されます");
        }
        const later = e.payTerms.find((t) => t.effectiveFrom > from);
        if (later) warnings.push(`${later.effectiveFrom}からの給与条件が登録済みのため、その日以降はそちらが優先されます`);
        if (payType === "monthly" && from > `${targetMonth}-01` && from <= last) warnings.push("月の途中で月給が変わるため、給与計算で要確認になります");
      }
    }

    const required = new Set<string>(requiredDeductionKinds(e));
    for (const d of r.deductions) {
      const current = e.deductionDecisions.find((x) => x.kind === d.kind);
      if (current && current.state === d.state && current.amount === d.amount) continue;
      writes.push({
        type: "deduction",
        input: { employeeId: e.id, targetMonth, kind: d.kind, state: d.state, amount: d.state === "amount" ? d.amount : undefined, label: current?.label ?? undefined },
      });
      changes.push({ label: DEDUCTION_LABELS[d.kind], before: current ? deductionText(current.state, current.amount) : null, after: deductionText(d.state, d.amount), overwrite: !!current });
      if (d.state === "amount" && d.kind !== "other" && !required.has(d.kind)) warnings.push(`${DEDUCTION_LABELS[d.kind]}は加入なし(対象外)の区分ですが、金額が入力されています`);
    }

    if (changes.length === 0) warnings.push("変更はありません");
    rows.push({ row: r.row, employeeNumber: r.employeeNumber, name: e.name, effectiveFrom, changes, warnings });
    basis.push({
      id: e.id,
      name: e.name,
      number: e.employeeNumber,
      enrollment: [e.socialInsurance, e.careInsurance, e.employmentInsurance],
      terms: e.payTerms.map((t) => [t.effectiveFrom, t.payType, t.hourlyWage, t.monthlyAmount, t.commuteAllowance, t.fixedOvertimeAmount, t.holidayBasisCents, t.previewPaymentMethod]),
      deductions: e.deductionDecisions.map((d) => [d.kind, d.state, d.amount, d.label]),
    });
  }

  if (errors.length === 0 && writes.length === 0) errors.push({ row: null, message: "登録する変更がありません(すべて空欄か、登録済みの内容と同じです)" });
  errors.sort((a, b) => (a.row ?? 0) - (b.row ?? 0));
  const digest = errors.length > 0 ? null : createHash("sha256").update(JSON.stringify({ companyId: actor.companyId, targetMonth, writes, basis })).digest("hex");
  const preview: ImportPreview = { targetMonth, rows, errors, changeCount: writes.length, digest };
  return { preview, writes };
}

async function previewPayrollImportImpl(db: Db, actor: Actor, input: Input): Promise<ImportPreview> {
  requirePayrollAccess(actor);
  return (await buildPlan(db, actor, input)).preview;
}

async function commitPayrollImportImpl(db: Db, actor: Actor, input: Input & { digest: string }) {
  requirePayrollAccess(actor);
  // 給与確定・1件ずつの登録と直列化してから読み直す。ここから先は1つのトランザクション(失敗したら全件取り消し)
  await lockPayrollInputs(db, actor.companyId);
  const { preview, writes } = await buildPlan(db, actor, input);
  if (preview.digest !== input.digest) throw new HttpError(409, "確認した後にデータが変わったため、登録しませんでした。もう一度「内容を確認」してください");
  for (const w of writes) {
    if (w.type === "term") await setPayTerm(db, actor, w.input);
    else await setDeduction(db, actor, w.input);
  }
  return {
    employees: preview.rows.filter((r) => r.changes.length > 0).length,
    payTerms: writes.filter((w) => w.type === "term").length,
    deductions: writes.filter((w) => w.type === "deduction").length,
  };
}

export const previewPayrollImport = scoped(previewPayrollImportImpl);
export const commitPayrollImport = scoped(commitPayrollImportImpl);
