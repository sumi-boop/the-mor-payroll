import { createHash } from "node:crypto";
import JSZip from "jszip";
import { type Actor, type Db, HttpError, auditLog, requirePayrollAccess, requireRole, scoped } from "../authz";
import { formatDateJp, formatMonth } from "@/lib/format";
import type { PayslipData } from "@/lib/pdf/payslipDocument";
import { payslipFileName, renderPayslipPdf } from "@/lib/pdf/renderPayslip";
import { summarize } from "./payroll";
import { tenantDb } from "../tenant";
import { type BankDetails, accountTypeLabel, maskDigitRuns, maskedBankLabel } from "../privateProfile";
import { openBank } from "./bank";

type LineRow = Awaited<ReturnType<typeof loadFinalized>>["lines"][number];

async function loadFinalized(db: Db, companyId: string, runId: string) {
  const run = await tenantDb(db, { companyId }).payrollRuns.getForOutput(runId);
  if (!run) throw new HttpError(404, "給与期間が見つかりません");
  if (run.status !== "finalized") throw new HttpError(409, "確定前の給与期間からは出力できません");
  return run;
}

const yenJp = (n: number) => `${n.toLocaleString("ja-JP")}円`;
const hm = (m: number) => `${Math.floor(m / 60)}時間${String(m % 60).padStart(2, "0")}分`;

export function payslipDataOf(line: LineRow, run: { targetMonth: string; payDate: string; version: number }, companyName: string): PayslipData {
  // 画面・確定版・振込一覧と同じ確定版の値から、割増・固定残業代の内訳を明細へ出す(総支給 = 各行の合計)
  const extraPayments: { label: string; amount: number }[] = [];
  // 月給者は月給が通常の勤務日の分なので、休日の労働は賃金100%+割増35%の135%全額を手当として出す(時給者は基本賃金に100%が入っているため割増35%のみ)
  if (line.holidayAllowance > 0) extraPayments.push({ label: line.payType === "monthly" ? "法定休日手当(135%)" : "法定休日割増(35%)", amount: line.holidayAllowance });
  if (line.fixedOvertimeAmount > 0) extraPayments.push({ label: "固定残業代(固定分)", amount: line.fixedOvertimeAmount });
  if (line.fixedOvertimeExcess > 0) extraPayments.push({ label: line.fixedOvertimeAmount > 0 ? "固定残業代 超過分" : "時間外手当(承認済み実績額)", amount: line.fixedOvertimeExcess });
  const notes: string[] = [];
  if (run.version > 1) notes.push(`訂正版(第${run.version}版)`);
  if (line.holidayMinutes > 0) notes.push(`法定休日労働 ${hm(line.holidayMinutes)}`);
  if (line.overtimeOver60Minutes > 0) notes.push(`月60時間超の時間外 ${hm(line.overtimeOver60Minutes)}(割増50%・${yenJp(line.overtimeOver60Allowance)})`);
  if (line.fixedOvertimeAmount > 0 || line.fixedOvertimeExcess > 0) {
    notes.push(`時間外の実績額 ${yenJp(line.overtimeTargetAmount)}(固定残業代 ${yenJp(line.fixedOvertimeAmount)}、超過 ${yenJp(line.fixedOvertimeExcess)})`);
  }
  if (line.payType === "hourly") notes.push("基本給=時給×実働時間。時間外・深夜・休日の各手当は割増分のみ");
  return {
    companyName,
    targetMonthLabel: formatMonth(run.targetMonth),
    payDateLabel: formatDateJp(new Date(`${run.payDate}T00:00:00`)),
    employeeNumber: line.employeeNumber,
    employeeName: line.employeeName,
    workDays: line.workDays,
    workMinutes: line.workMinutes,
    overtimeMinutes: line.overtimeMinutes,
    nightMinutes: line.nightMinutes,
    baseSalary: line.baseSalary,
    overtimeAllowance: line.overtimeAllowance,
    nightAllowance: line.nightAllowance,
    commuteAllowance: line.commuteAllowance,
    otherAllowance: 0,
    extraPayments,
    totalPayment: line.totalPayment,
    healthInsurance: line.healthInsurance,
    careInsurance: line.careInsurance,
    pensionInsurance: line.pensionInsurance,
    employmentInsurance: line.employmentInsurance,
    incomeTax: line.incomeTax,
    residentTax: line.residentTax,
    otherDeduction: line.otherDeduction,
    otherDeductionLabel: line.otherDeductionLabel,
    totalDeduction: line.totalDeduction,
    netPayment: line.netPayment,
    remarks: notes.length > 0 ? notes.join(" / ") : null,
  };
}

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

async function recordOutput(db: Db, actor: Actor, runId: string, kind: string, lineCount: number, totalAmount: number, checksum: string) {
  await db.payrollOutput.create({ data: { companyId: actor.companyId, runId, kind, lineCount, totalAmount, checksum, createdById: actor.userId } });
  await auditLog(db, actor, `payroll_output_${kind}`, "PayrollRun", runId, `count=${lineCount}`);
}

/** 本人の確定済み明細PDF。他人の明細・未確定の明細は存在も伏せて404 */
async function myPayslipPdfImpl(db: Db, actor: Actor, lineId: string) {
  requireRole(actor, "employee", "manager");
  const line = await tenantDb(db, actor).payrollRunLines.getFinalized(lineId, { employeeId: actor.employeeId ?? "__none__" });
  if (!line) throw new HttpError(404, "明細が見つかりません");
  const pdf = await renderPayslipPdf([payslipDataOf(line, line.run, line.run.company.name)]);
  return { body: pdf, contentType: "application/pdf", fileName: payslipFileName(formatMonth(line.run.targetMonth), line.employeeName) };
}

async function payslipPdfByLineImpl(db: Db, actor: Actor, lineId: string) {
  requirePayrollAccess(actor);
  const line = await tenantDb(db, actor).payrollRunLines.getFinalized(lineId);
  if (!line) throw new HttpError(404, "明細が見つかりません");
  const pdf = await renderPayslipPdf([payslipDataOf(line, line.run, line.run.company.name)]);
  await recordOutput(db, actor, line.runId, "payslip_pdf", 1, line.netPayment, sha256(pdf));
  return { body: pdf, contentType: "application/pdf", fileName: payslipFileName(formatMonth(line.run.targetMonth), line.employeeName) };
}

/** 確定版から月次ZIP(1人1PDF)。件数と差引支給額合計を返す */
async function payslipZipImpl(db: Db, actor: Actor, runId: string) {
  requirePayrollAccess(actor);
  const run = await loadFinalized(db, actor.companyId, runId);
  const zip = new JSZip();
  const used = new Map<string, number>();
  for (const line of run.lines) {
    const pdf = await renderPayslipPdf([payslipDataOf(line, run, run.company.name)]);
    let name = payslipFileName(formatMonth(run.targetMonth), line.employeeName);
    const n = used.get(name) ?? 0;
    if (n > 0) name = name.replace(/\.pdf$/, `_${n + 1}.pdf`);
    used.set(name, n + 1);
    zip.file(name, pdf);
  }
  const body = await zip.generateAsync({ type: "nodebuffer" });
  const totalAmount = run.lines.reduce((s, l) => s + l.netPayment, 0);
  await recordOutput(db, actor, run.id, "payslip_zip", run.lines.length, totalAmount, sha256(body));
  const suffix = run.version > 1 ? `_訂正第${run.version}版` : "";
  return { body, contentType: "application/zip", fileName: `TALMO_給与明細_${formatMonth(run.targetMonth)}${suffix}.zip`, count: run.lines.length, totalAmount };
}

/** CSVセルの無害化(数式として解釈される先頭文字を無効化)と引用 */
export function csvCell(v: string | number): string {
  let s = String(v);
  if (/^[=+\-@\t\r\n]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

type RunForTransfer = { id: string; companyId: string; targetMonth: string; version: number; bankSnapshotVersion: number; lines: LineRow[] };
/** 振込の1件。口座は完全な形(bank)か、旧方式の自由記述(legacyText)のどちらか。呼び出し側(CSV)だけが使い、画面へは出さない */
type TransferRow = {
  key: string;
  employeeNumber: string;
  employeeName: string;
  amount: number;
  kind: string;
  bank: BankDetails | null;
  legacyText: string;
};

/**
 * 振込の行を作る。新方式(bankSnapshotVersion>=1)の版は、確定時の暗号化スナップショットだけが振込先の原本
 * (明細の bankInfo も、本人の現在の口座も見ない)。スナップショットが無い・復号できない・鍵が無い場合は例外(fail closed)。
 * 旧方式の確定版だけ、明細の bankInfo(ダミー口座)を読み取り互換として使う。
 */
async function transferRows(db: Db, actor: Actor, run: RunForTransfer): Promise<TransferRow[]> {
  const targets = run.lines.filter((l) => l.payableDelta > 0);
  const snapshots =
    run.bankSnapshotVersion >= 1 && targets.length > 0
      ? new Map((await tenantDb(db, actor).payrollBankSnapshots.forRun(run.id)).map((x) => [x.runLineId, x]))
      : new Map<string, never>();
  return targets.map((l) => {
    let bank: BankDetails | null = null;
    if (run.bankSnapshotVersion >= 1) {
      const snap = snapshots.get(l.id);
      if (!snap || snap.employeeId !== l.employeeId || snap.companyId !== run.companyId) {
        throw new HttpError(500, "振込先が確定されていないため、出力できません。管理者へお問い合わせください");
      }
      bank = openBank(snap);
    }
    return {
      // 銀行・会計への再取込で二重計上しないための振込管理キー(版×従業員で固定)
      key: `TALMO-${run.targetMonth}-v${run.version}-${l.employeeId}`,
      employeeNumber: l.employeeNumber ?? "",
      employeeName: l.employeeName,
      amount: l.payableDelta,
      kind: run.version > 1 ? "訂正差額" : "通常",
      bank,
      legacyText: bank ? "" : (l.bankInfo ?? ""),
    };
  });
}

async function transferListImpl(db: Db, actor: Actor, runId: string) {
  requirePayrollAccess(actor);
  const run = await loadFinalized(db, actor.companyId, runId);
  const full = await transferRows(db, actor, run);
  // 画面へは、口座番号をマスクした表示だけを返す(完全な口座番号・名義・コードは返さない)
  const rows = full.map(({ bank, legacyText, ...r }) => ({
    ...r,
    bankInfo: bank ? maskedBankLabel(bank) : maskDigitRuns(legacyText),
    bankSource: bank ? ("snapshot" as const) : ("legacy" as const),
  }));
  const overpaid = run.lines.filter((l) => l.paidBefore > l.netPayment).map((l) => ({ employeeName: l.employeeName, amount: l.paidBefore - l.netPayment }));
  // 口座を復号して表示した操作は、件数だけを監査ログに残す
  if (run.bankSnapshotVersion >= 1) await auditLog(db, actor, "payroll_transfer_list_view", "PayrollRun", run.id, `count=${rows.length}`);
  return { runId: run.id, targetMonth: run.targetMonth, version: run.version, payDate: run.payDate, rows, count: rows.length, totalAmount: rows.reduce((s, r) => s + r.amount, 0), overpaid, summary: summarize(run.lines) };
}

/**
 * 振込一覧CSV(給与担当のみ)。新方式の版は、確定時のスナップショットから完全な口座番号を含める(唯一の経路)。
 * 全セルをCSV数式注入対策つきで引用する。出力記録と監査ログは件数・合計・ハッシュだけ(口座は入れない)。
 */
async function transferCsvImpl(db: Db, actor: Actor, runId: string) {
  requirePayrollAccess(actor);
  const run = await loadFinalized(db, actor.companyId, runId);
  const rows = await transferRows(db, actor, run);
  const snapshot = run.bankSnapshotVersion >= 1;
  const header = (snapshot
    ? ["振込管理キー", "従業員番号", "氏名", "金融機関コード", "金融機関名", "支店コード", "支店名", "口座種別", "口座番号", "口座名義カナ", "振込額", "区分", "支給日"]
    : ["振込管理キー", "従業員番号", "氏名", "振込先", "振込額", "区分", "支給日"]
  ).map(csvCell).join(",");
  const body = rows.map((r) =>
    (r.bank
      ? [r.key, r.employeeNumber, r.employeeName, r.bank.bankCode, r.bank.bankName, r.bank.branchCode, r.bank.branchName, accountTypeLabel(r.bank.accountType), r.bank.accountNumber, r.bank.accountHolderKana, r.amount, r.kind, run.payDate]
      : [r.key, r.employeeNumber, r.employeeName, r.legacyText, r.amount, r.kind, run.payDate]
    ).map(csvCell).join(",")
  );
  const text = "\uFEFF" + [header, ...body].join("\r\n") + "\r\n";
  const total = rows.reduce((s, r) => s + r.amount, 0);
  await recordOutput(db, actor, run.id, "transfer_csv", rows.length, total, sha256(text));
  const suffix = run.version > 1 ? `_訂正第${run.version}版` : "";
  return { body: Buffer.from(text, "utf8"), contentType: "text/csv; charset=utf-8", fileName: `TALMO_振込一覧_${formatMonth(run.targetMonth)}${suffix}.csv`, count: rows.length, totalAmount: total };
}

// 公開入口: 呼び出し元の接続(ルート接続でもトランザクションでも)を、Actorの検証済み法人コンテキストで実行する
export const myPayslipPdf = scoped(myPayslipPdfImpl);
export const payslipPdfByLine = scoped(payslipPdfByLineImpl);
export const payslipZip = scoped(payslipZipImpl);
export const transferList = scoped(transferListImpl);
export const transferCsv = scoped(transferCsvImpl);
