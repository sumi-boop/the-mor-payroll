/**
 * 給与条件・控除の一括登録CSVの形式(DB非依存。画面とサーバーで共有する)。
 * エラー文にはセルの値を入れない(給与額などを画面の案内やログに写さない)。
 */
import Papa from "papaparse";
import { DEDUCTION_KINDS, DEDUCTION_LABELS, type DeductionKind } from "./payCalc";
import { isValidDate } from "./time";

export const PAYROLL_CSV_HEADERS = ["従業員番号", "対象年月", "適用日", "給与区分", "給与額", ...DEDUCTION_KINDS.map((k) => DEDUCTION_LABELS[k])];
export const PAYROLL_CSV_TEMPLATE_PATH = "/templates/talmo-payroll-conditions.csv";
export const MAX_PAYROLL_CSV_BYTES = 64 * 1024;
export const MAX_PAYROLL_CSV_CHARS = MAX_PAYROLL_CSV_BYTES;
/** 1回の登録は1トランザクションなので、時間内に終わる行数にする */
export const MAX_PAYROLL_CSV_ROWS = 200;
const MAX_AMOUNT = 10_000_000;

/** UTF-8(BOM有無)を優先し、UTF-8でなければ Shift_JIS(Excel保存)として読む。どちらでもなければ null */
export function decodePayrollCsv(bytes: ArrayBuffer | Uint8Array): string | null {
  for (const encoding of ["utf-8", "shift_jis"]) {
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(bytes);
    } catch {
      // 次の文字コードを試す
    }
  }
  return null;
}

export type CsvDeduction = { kind: DeductionKind; state: "amount" | "confirmed_zero" | "not_applicable"; amount: number };
export type CsvRow = {
  row: number;
  employeeNumber: string;
  /** null=給与条件は変えない */
  rate: { payType: "hourly" | "monthly"; amount: number; effectiveFrom: string } | null;
  /** 空欄の控除は含めない(既存の値を保つ) */
  deductions: CsvDeduction[];
  warnings: string[];
};
export type CsvError = { row: number | null; message: string };

export function parsePayrollCsv(text: string, targetMonth: string): { rows: CsvRow[]; errors: CsvError[] } {
  const fail = (message: string, row: number | null = null) => ({ rows: [], errors: [{ row, message }] });
  const parsed = Papa.parse<string[]>(text.replace(/^\uFEFF/, ""), { delimiter: ",", skipEmptyLines: false });
  if (parsed.errors.length > 0) {
    const at = parsed.errors[0].row;
    return fail("CSVの形式が正しくありません(引用符などを確認してください)", at === undefined ? null : at + 1);
  }
  const [header, ...body] = parsed.data;
  if (!header || header.length !== PAYROLL_CSV_HEADERS.length || PAYROLL_CSV_HEADERS.some((h, i) => header[i].trim() !== h)) {
    return fail("見出し行がテンプレートと一致しません。テンプレートの列名と順番を変えずに入力してください", 1);
  }
  const data = body.map((cells, i) => ({ cells, row: i + 2 })).filter((r) => r.cells.some((c) => c.trim() !== ""));
  if (data.length === 0) return fail("登録する行がありません");
  if (data.length > MAX_PAYROLL_CSV_ROWS) return fail(`一度に登録できるのは${MAX_PAYROLL_CSV_ROWS}行までです`);

  const rows: CsvRow[] = [];
  const errors: CsvError[] = [];
  const seen = new Map<string, number>();
  for (const { cells, row } of data) {
    const before = errors.length;
    const bad = (message: string) => errors.push({ row, message });
    if (cells.length !== PAYROLL_CSV_HEADERS.length) {
      bad(`列の数が違います(${PAYROLL_CSV_HEADERS.length}列にしてください)`);
      continue;
    }
    // 従業員番号は完全一致で照合するので、前後の空白も削らない
    const employeeNumber = cells[0];
    const [month, date, type, wage, ...dedCells] = cells.slice(1).map((c) => c.trim());
    const warnings: string[] = [];
    if (employeeNumber === "") bad("従業員番号が空欄です");
    else if (seen.has(employeeNumber)) bad(`従業員番号が${seen.get(employeeNumber)}行目と重複しています(1人1行にしてください)`);
    else seen.set(employeeNumber, row);
    if (month !== targetMonth) bad(`対象年月は、画面で選んでいる ${targetMonth} をYYYY-MM形式で入力してください`);
    if (date !== "" && (!isValidDate(date) || !date.startsWith(`${targetMonth}-`))) bad(`適用日は ${targetMonth} 内の日付をYYYY-MM-DD形式で入力してください`);

    let rate: CsvRow["rate"] = null;
    if (type === "" && wage === "") {
      if (date !== "") warnings.push("給与区分・給与額が空欄のため、適用日は使いません");
    } else if (type === "" || wage === "") {
      bad("給与を変える場合は、給与区分と給与額の両方を入力してください");
    } else {
      const payType = type === "時給" ? "hourly" : type === "月給" ? "monthly" : null;
      const amount = /^\d+$/.test(wage) ? Number(wage) : NaN;
      if (!payType) bad("給与区分は「時給」か「月給」を入力してください");
      if (!(amount >= 1 && amount <= MAX_AMOUNT)) bad("給与額は1〜10,000,000の整数を、カンマや「円」を付けずに入力してください");
      else if (payType) rate = { payType, amount, effectiveFrom: date || `${targetMonth}-01` };
    }

    const deductions: CsvDeduction[] = [];
    DEDUCTION_KINDS.forEach((kind, i) => {
      const v = dedCells[i];
      if (v === "") return;
      if (v === "適用なし") {
        deductions.push({ kind, state: "not_applicable", amount: 0 });
        return;
      }
      const amount = /^\d+$/.test(v) ? Number(v) : NaN;
      if (!(amount >= 0 && amount <= MAX_AMOUNT)) {
        bad(`${DEDUCTION_LABELS[kind]}は0〜10,000,000の整数か「適用なし」を入力してください(空欄は変更しません)`);
        return;
      }
      deductions.push({ kind, state: amount === 0 ? "confirmed_zero" : "amount", amount });
    });

    if (errors.length === before) rows.push({ row, employeeNumber, rate, deductions, warnings });
  }
  return { rows, errors };
}
