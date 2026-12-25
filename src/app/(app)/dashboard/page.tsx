import Link from "next/link";
import { ArrowRight, CheckCircle2, CircleAlert, CircleDashed } from "lucide-react";
import { requireLegacyAdminPage } from "@/lib/auth/dal";
import { prisma } from "@/lib/db";
import { calcTotalDeduction, calcNetPayment, evaluateWarnings, hasBlockingErrors } from "@/lib/payroll/calc";
import { formatYen, formatMonth, formatDateJp } from "@/lib/format";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { resolveTargetMonth } from "@/lib/targetMonth.server";
import { TargetMonthForm } from "../target-month-form";

type WorkflowStatus = "not-started" | "needs-attention" | "complete";

type WorkflowStep = {
  title: string;
  description: string;
  status: WorkflowStatus;
  href: string;
  action: string;
};

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ month?: string }>;
}) {
  await requireLegacyAdminPage();
  const sp = await searchParams;
  const targetMonth = await resolveTargetMonth(sp.month);

  const [records, deductions, recentPdfs, activeEmployees] = await Promise.all([
    prisma.payrollRecord.findMany({
      where: { targetMonth },
      include: { employee: true },
    }),
    prisma.monthlyDeduction.findMany({ where: { targetMonth } }),
    prisma.payrollRecord.findMany({
      where: { pdfGeneratedAt: { not: null } },
      include: { employee: true },
      orderBy: { pdfGeneratedAt: "desc" },
      take: 5,
    }),
    prisma.legacyEmployee.findMany({
      where: { status: "active" },
      select: { id: true },
    }),
  ]);

  const deductionMap = new Map(deductions.map((d) => [d.employeeId, d]));

  let totalPayment = 0;
  let totalDeduction = 0;
  let netPayment = 0;
  let errorCount = 0;
  let unsetCount = 0;

  for (const record of records) {
    const deduction = deductionMap.get(record.employeeId);
    const effective = record.isConfirmed
      ? record
      : {
          healthInsurance: deduction?.healthInsurance ?? 0,
          careInsurance: deduction?.careInsurance ?? 0,
          pensionInsurance: deduction?.pensionInsurance ?? 0,
          employmentInsurance: deduction?.employmentInsurance ?? 0,
          incomeTax: deduction?.incomeTax ?? 0,
          residentTax: deduction?.residentTax ?? 0,
          otherDeduction: deduction?.otherDeduction ?? 0,
        };
    const td = calcTotalDeduction(effective);
    const np = calcNetPayment(record.totalPayment, td);
    totalPayment += record.totalPayment;
    totalDeduction += td;
    netPayment += np;

    if (!deduction) unsetCount++;

    const warnings = evaluateWarnings({
      employeeExists: true,
      employeeStatus: record.employee.status,
      socialInsuranceEnrolled: record.employee.socialInsurance,
      employmentInsuranceEnrolled: record.employee.employmentInsurance,
      ...effective,
      residentTaxConfirmed: record.isConfirmed || (deduction?.residentTaxConfirmed ?? false),
      socialInsuranceConfirmed: record.isConfirmed || (deduction?.socialInsuranceConfirmed ?? false),
      incomeTaxConfirmed: record.isConfirmed || (deduction?.incomeTaxConfirmed ?? false),
      totalPayment: record.totalPayment,
      amountMismatch: record.amountMismatch,
      amountMismatchAck: record.amountMismatchAck,
      isDuplicateInCsv: false,
      alreadyExistsForMonth: false,
    });
    if (hasBlockingErrors(warnings)) errorCount++;
  }

  const confirmedCount = records.filter((record) => record.isConfirmed).length;
  const activeEmployeeIds = new Set(activeEmployees.map((employee) => employee.id));
  const activeEmployeesWithPayroll = records.filter((record) => activeEmployeeIds.has(record.employeeId)).length;
  const pdfCount = records.filter((record) => record.isConfirmed && record.pdfGeneratedAt).length;
  const recordsWithConfirmedDeductions = records.filter((record) => {
    if (record.isConfirmed) return true;
    const deduction = deductionMap.get(record.employeeId);
    return Boolean(
      deduction?.residentTaxConfirmed &&
        deduction.socialInsuranceConfirmed &&
        deduction.incomeTaxConfirmed
    );
  }).length;
  const missingBankInfoCount = records.filter(
    (record) => record.isConfirmed && !record.employee.bankInfo?.trim()
  ).length;

  const workflow: WorkflowStep[] = [
    {
      title: "従業員情報を確認",
      description:
        activeEmployees.length === 0
          ? "給与対象の従業員がまだ登録されていません。"
          : `在籍中の従業員は${activeEmployees.length}名です。`,
      status: activeEmployees.length > 0 ? "complete" : "not-started",
      href: "/employees",
      action: activeEmployees.length > 0 ? "従業員マスタを確認" : "従業員を登録",
    },
    {
      title: "勤怠・支給データを入力",
      description:
        records.length === 0
          ? "CSV取込または正社員給与入力が必要です。"
          : `${activeEmployeesWithPayroll}/${activeEmployees.length}名の在籍者を入力済みです。`,
      status:
        records.length === 0
          ? "not-started"
          : activeEmployees.length > 0 && activeEmployeesWithPayroll === activeEmployees.length
            ? "complete"
            : "needs-attention",
      href: `/import?month=${targetMonth}`,
      action: records.length === 0 ? "給与データを入力" : "取込内容を確認",
    },
    {
      title: "月別控除を入力・確認",
      description:
        records.length === 0
          ? "給与データ入力後に控除を設定します。"
          : `${recordsWithConfirmedDeductions}/${records.length}名の控除確認が完了しています。`,
      status:
        records.length === 0
          ? "not-started"
          : recordsWithConfirmedDeductions === records.length
            ? "complete"
            : "needs-attention",
      href: `/deductions?month=${targetMonth}`,
      action: "控除を確認",
    },
    {
      title: "給与明細を確認・確定",
      description:
        records.length === 0
          ? "給与データが入力されると確認できます。"
          : `${confirmedCount}/${records.length}名を確定済みです。`,
      status:
        records.length === 0
          ? "not-started"
          : confirmedCount === records.length
            ? "complete"
            : "needs-attention",
      href: `/payroll?month=${targetMonth}`,
      action: confirmedCount === records.length && records.length > 0 ? "確定内容を確認" : "給与明細を確認",
    },
    {
      title: "PDF作成・振込先確認",
      description:
        confirmedCount === 0
          ? "明細の確定後にPDFと振込先を確認します。"
          : `${pdfCount}/${confirmedCount}名のPDFを作成済み${missingBankInfoCount ? `・振込先未登録${missingBankInfoCount}名` : ""}です。`,
      status:
        confirmedCount === 0
          ? "not-started"
          : pdfCount === confirmedCount && missingBankInfoCount === 0
            ? "complete"
            : "needs-attention",
      href: `/payroll/transfer-list?month=${targetMonth}`,
      action: "PDF・振込先を確認",
    },
  ];

  const nextStep = workflow.find((step) => step.status !== "complete") ?? workflow[4];

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-primary">ダッシュボード</h1>
          <p className="text-sm text-muted-foreground">{formatMonth(targetMonth)}の状況</p>
        </div>
        <TargetMonthForm targetMonth={targetMonth} />
      </div>

      <section aria-labelledby="monthly-workflow-title" className="flex flex-col gap-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 id="monthly-workflow-title" className="text-lg font-bold text-primary">
              今月の給与処理
            </h2>
            <p className="text-sm text-muted-foreground">上から順に進めると給与処理が完了します。</p>
          </div>
          <Link
            href={nextStep.href}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            次にすること: {nextStep.action}
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </Link>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
          {workflow.map((step, index) => (
            <WorkflowCard key={step.title} step={step} index={index + 1} />
          ))}
        </div>
      </section>

      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
        <StatCard label="在籍従業員数" value={`${activeEmployees.length}人`} />
        <StatCard label="給与データ入力済み" value={`${activeEmployeesWithPayroll}人`} />
        <StatCard label="総支給額" value={formatYen(totalPayment)} variant="result" />
        <StatCard label="控除合計" value={formatYen(totalDeduction)} variant="result" />
        <StatCard label="差引支給額合計" value={formatYen(netPayment)} variant="result" />
        <StatCard label="未設定項目がある従業員数" value={`${unsetCount}人`} variant={unsetCount > 0 ? "warn" : undefined} />
        <StatCard label="エラー件数" value={`${errorCount}件`} variant={errorCount > 0 ? "error" : undefined} />
      </div>

      <div className="flex flex-wrap gap-3">
        <Link href={`/import?month=${targetMonth}`} className="text-sm text-primary underline">
          CSV取込へ →
        </Link>
        <Link href={`/payroll?month=${targetMonth}`} className="text-sm text-primary underline">
          給与計算確認画面へ →
        </Link>
        <Link href={`/deductions?month=${targetMonth}`} className="text-sm text-primary underline">
          月別控除設定へ →
        </Link>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>最近作成した給与明細</CardTitle>
        </CardHeader>
        <CardContent>
          {recentPdfs.length === 0 ? (
            <p className="text-sm text-muted-foreground">まだ作成されていません</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {recentPdfs.map((r) => (
                <li key={r.id} className="flex items-center justify-between text-sm">
                  <span>
                    {r.employee.name}({formatMonth(r.targetMonth)})
                  </span>
                  <span className="text-muted-foreground">
                    {r.pdfGeneratedAt ? formatDateJp(r.pdfGeneratedAt) : ""}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function WorkflowCard({ step, index }: { step: WorkflowStep; index: number }) {
  const statusLabel =
    step.status === "complete" ? "完了" : step.status === "needs-attention" ? "要確認" : "未着手";
  const statusClass =
    step.status === "complete"
      ? "border-result-field-border bg-result-field"
      : step.status === "needs-attention"
        ? "border-warn-field-border bg-warn-field"
        : "border-border bg-card";
  const Icon =
    step.status === "complete" ? CheckCircle2 : step.status === "needs-attention" ? CircleAlert : CircleDashed;

  return (
    <Link href={step.href} className={`group flex min-h-44 flex-col rounded-lg border p-4 transition-colors hover:border-primary ${statusClass}`}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-muted-foreground">STEP {index}</span>
        <span className="inline-flex items-center gap-1 text-xs font-semibold text-primary">
          <Icon className="h-4 w-4" aria-hidden="true" />
          {statusLabel}
        </span>
      </div>
      <h3 className="mt-3 font-semibold text-primary">{step.title}</h3>
      <p className="mt-2 flex-1 text-xs leading-5 text-muted-foreground">{step.description}</p>
      <span className="mt-3 inline-flex items-center gap-1 text-xs font-semibold text-primary group-hover:underline">
        {step.action}
        <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
      </span>
    </Link>
  );
}

function StatCard({
  label,
  value,
  variant,
}: {
  label: string;
  value: string;
  variant?: "result" | "warn" | "error";
}) {
  const cls =
    variant === "result"
      ? "border-result-field-border bg-result-field"
      : variant === "warn"
      ? "border-warn-field-border bg-warn-field"
      : variant === "error"
      ? "border-error-field-border bg-error-field"
      : "border-border bg-card";
  return (
    <div className={`rounded-lg border p-4 ${cls}`}>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-xl font-bold tabular-nums text-primary">{value}</p>
    </div>
  );
}
