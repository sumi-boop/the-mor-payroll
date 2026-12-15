import { createHash } from "node:crypto";
import JSZip from "jszip";
import { type Actor, type Db, HttpError, auditLog, requireRole } from "../authz";
import { formatDateJp, formatMonth } from "@/lib/format";
import type { PayslipData } from "@/lib/pdf/payslipDocument";
import { payslipFileName, renderPayslipPdf } from "@/lib/pdf/renderPayslip";
import { summarize } from "./payroll";

type LineRow = Awaited<ReturnType<typeof loadFinalized>>["lines"][number];

async function loadFinalized(db: Db, companyId: string, runId: string) {
  const run = await db.payrollRun.findFirst({
    where: { id: runId, companyId },
    include: { lines: { orderBy: [{ employeeNumber: "asc" }, { employeeName: "asc" }] }, company: { select: { name: true } } },
  });
  if (!run) throw new HttpError(404, "給与期間が見つかりません");
  if (run.status !== "finalized") throw new HttpError(409, "確定前の給与期間からは出力できません");
  return run;
}

const yenJp = (n: number) => `${n.toLocaleString("ja-JP")}円`;
const hm = (m: number) => `${Math.floor(m / 60)}時間${String(m % 60).padStart(2, "0")}分`;

export function payslipDataOf(line: LineRow, run: { targetMonth: string; payDate: string; version: number }, companyName: string): PayslipData {
  // 画面・確定版・振込一覧と同じ確定版の値から、割増・固定残業代の内訳を明細へ出す(総支給 = 各行の合計)
  const extraPayments: { label: string; amount: number }[] = [];
  if (line.holidayAllowance > 0) extraPayments.push({ label: "法定休日割増(35%)", amount: line.holidayAllowance });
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
  await db.payrollOutput.create({ data: { runId, kind, lineCount, totalAmount, checksum, createdById: actor.userId } });
  await auditLog(db, actor, `payroll_output_${kind}`, "PayrollRun", runId, `count=${lineCount}`);
}

/** 本人の確定済み明細PDF。他人の明細・未確定の明細は存在も伏せて404 */
export async function myPayslipPdf(db: Db, actor: Actor, lineId: string) {
  requireRole(actor, "employee", "manager");
  const line = await db.payrollRunLine.findFirst({
    where: { id: lineId, employeeId: actor.employeeId ?? "__none__", run: { status: "finalized", companyId: actor.companyId } },
    include: { run: { include: { company: { select: { name: true } } } } },
  });
  if (!line) throw new HttpError(404, "明細が見つかりません");
  const pdf = await renderPayslipPdf([payslipDataOf(line, line.run, line.run.company.name)]);
  return { body: pdf, contentType: "application/pdf", fileName: payslipFileName(formatMonth(line.run.targetMonth), line.employeeName) };
}

export async function payslipPdfByLine(db: Db, actor: Actor, lineId: string) {
  requireRole(actor, "payroll");
  const line = await db.payrollRunLine.findFirst({
    where: { id: lineId, run: { status: "finalized", companyId: actor.companyId } },
    include: { run: { include: { company: { select: { name: true } } } } },
  });
  if (!line) throw new HttpError(404, "明細が見つかりません");
  const pdf = await renderPayslipPdf([payslipDataOf(line, line.run, line.run.company.name)]);
  await recordOutput(db, actor, line.runId, "payslip_pdf", 1, line.netPayment, sha256(pdf));
  return { body: pdf, contentType: "application/pdf", fileName: payslipFileName(formatMonth(line.run.targetMonth), line.employeeName) };
}

/** 確定版から月次ZIP(1人1PDF)。件数と差引支給額合計を返す */
export async function payslipZip(db: Db, actor: Actor, runId: string) {
  requireRole(actor, "payroll");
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
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

export function buildTransferRows(run: { id: string; companyId: string; targetMonth: string; version: number; lines: LineRow[] }) {
  return run.lines
    .filter((l) => l.payableDelta > 0)
    .map((l) => ({
      // 銀行・会計への再取込で二重計上しないための振込管理キー(版×従業員で固定)
      key: `TALMO-${run.targetMonth}-v${run.version}-${l.employeeId}`,
      employeeNumber: l.employeeNumber ?? "",
      employeeName: l.employeeName,
      bankInfo: l.bankInfo ?? "",
      amount: l.payableDelta,
      kind: run.version > 1 ? "訂正差額" : "通常",
    }));
}

export async function transferList(db: Db, actor: Actor, runId: string) {
  requireRole(actor, "payroll");
  const run = await loadFinalized(db, actor.companyId, runId);
  const rows = buildTransferRows(run);
  const overpaid = run.lines.filter((l) => l.paidBefore > l.netPayment).map((l) => ({ employeeName: l.employeeName, amount: l.paidBefore - l.netPayment }));
  return { runId: run.id, targetMonth: run.targetMonth, version: run.version, payDate: run.payDate, rows, count: rows.length, totalAmount: rows.reduce((s, r) => s + r.amount, 0), overpaid, summary: summarize(run.lines) };
}

export async function transferCsv(db: Db, actor: Actor, runId: string) {
  requireRole(actor, "payroll");
  const run = await loadFinalized(db, actor.companyId, runId);
  const rows = buildTransferRows(run);
  const header = ["振込管理キー", "従業員番号", "氏名", "振込先", "振込額", "区分", "支給日"].map(csvCell).join(",");
  const body = rows.map((r) => [r.key, r.employeeNumber, r.employeeName, r.bankInfo, r.amount, r.kind, run.payDate].map(csvCell).join(","));
  const text = "﻿" + [header, ...body].join("\r\n") + "\r\n";
  const total = rows.reduce((s, r) => s + r.amount, 0);
  await recordOutput(db, actor, run.id, "transfer_csv", rows.length, total, sha256(text));
  const suffix = run.version > 1 ? `_訂正第${run.version}版` : "";
  return { body: Buffer.from(text, "utf8"), contentType: "text/csv; charset=utf-8", fileName: `TALMO_振込一覧_${formatMonth(run.targetMonth)}${suffix}.csv`, count: rows.length, totalAmount: total };
}
