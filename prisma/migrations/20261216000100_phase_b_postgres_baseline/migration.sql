-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "legacy";

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateTable
CREATE TABLE "companies" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "companies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "users" (
    "id" TEXT NOT NULL,
    "loginId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'employee',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "companyId" TEXT NOT NULL,
    "employeeId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "employees" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nameNormalized" TEXT NOT NULL,
    "kana" TEXT,
    "employeeNumber" TEXT,
    "postalCode" TEXT,
    "address" TEXT,
    "birthDate" TIMESTAMP(3),
    "hireDate" TIMESTAMP(3),
    "resignDate" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'active',
    "payType" TEXT NOT NULL DEFAULT 'hourly',
    "socialInsurance" BOOLEAN NOT NULL DEFAULT false,
    "careInsurance" BOOLEAN NOT NULL DEFAULT false,
    "employmentInsurance" BOOLEAN NOT NULL DEFAULT false,
    "standardMonthlyRemuneration" INTEGER,
    "dependentFormSubmitted" BOOLEAN NOT NULL DEFAULT false,
    "dependentCount" INTEGER NOT NULL DEFAULT 0,
    "taxWithholdingType" TEXT NOT NULL DEFAULT 'kou',
    "employmentType" TEXT NOT NULL DEFAULT 'part_time',
    "standardBaseSalary" INTEGER,
    "standardCommuteAllowance" INTEGER,
    "standardIncentive" INTEGER,
    "bankInfo" TEXT,
    "remarks" TEXT,
    "companyId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "employees_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stores" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "requiredHeadcount" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stores_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "store_managers" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,

    CONSTRAINT "store_managers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "employee_stores" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'primary',

    CONSTRAINT "employee_stores_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fixed_shifts" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "weekday" INTEGER NOT NULL,
    "startTime" TEXT NOT NULL,
    "endTime" TEXT NOT NULL,

    CONSTRAINT "fixed_shifts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shift_periods" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "startDate" TEXT NOT NULL,
    "endDate" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "publishedVersion" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shift_periods_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shift_preferences" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "periodId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "startTime" TEXT,
    "endTime" TEXT,
    "note" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shift_preferences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shift_assignments" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "periodId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "startAt" TIMESTAMP(3) NOT NULL,
    "endAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shift_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shift_publications" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "periodId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "snapshotJson" TEXT NOT NULL,
    "publishedById" TEXT NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shift_publications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shift_change_logs" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "periodId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "employeeId" TEXT,
    "date" TEXT,
    "beforeJson" TEXT,
    "afterJson" TEXT,
    "version" INTEGER NOT NULL DEFAULT 0,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shift_change_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "time_events" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "workDate" TEXT NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "requestKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "time_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "attendance_corrections" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "workDate" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "proposedClockIn" TIMESTAMP(3),
    "proposedClockOut" TIMESTAMP(3),
    "proposedBreakMinutes" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_corrections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "attendance_closes" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "periodStart" TEXT NOT NULL,
    "periodEnd" TEXT NOT NULL,
    "closedById" TEXT NOT NULL,
    "closedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_closes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "attendance_records" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "closeId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "workDate" TEXT NOT NULL,
    "startAt" TIMESTAMP(3) NOT NULL,
    "endAt" TIMESTAMP(3) NOT NULL,
    "breakMinutes" INTEGER NOT NULL DEFAULT 0,
    "breaksJson" TEXT,
    "source" TEXT NOT NULL DEFAULT 'punch',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pay_terms" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "effectiveFrom" TEXT NOT NULL,
    "payType" TEXT NOT NULL,
    "hourlyWage" INTEGER,
    "monthlyAmount" INTEGER,
    "commuteAllowance" INTEGER NOT NULL DEFAULT 0,
    "fixedOvertimeAmount" INTEGER NOT NULL DEFAULT 0,
    "note" TEXT,

    CONSTRAINT "pay_terms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pay_rules" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "weekStartDay" INTEGER,
    "holidayRule" TEXT,
    "legalHolidayWeekday" INTEGER,
    "roundingMode" TEXT NOT NULL DEFAULT 'round',
    "roundingScope" TEXT NOT NULL DEFAULT 'month_item',
    "updatedById" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pay_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "holiday_dates" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "holiday_dates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "monthly_overtime_inputs" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "targetMonth" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "decidedById" TEXT NOT NULL,
    "decidedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "monthly_overtime_inputs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "deduction_decisions" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "targetMonth" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "amount" INTEGER NOT NULL DEFAULT 0,
    "label" TEXT,
    "decidedById" TEXT NOT NULL,
    "decidedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "deduction_decisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payroll_runs" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "targetMonth" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "payDate" TEXT NOT NULL,
    "finalizedAt" TIMESTAMP(3),
    "finalizedById" TEXT,
    "rulesJson" TEXT NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payroll_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payroll_run_lines" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "employeeName" TEXT NOT NULL,
    "employeeNumber" TEXT,
    "payType" TEXT NOT NULL,
    "workDays" INTEGER NOT NULL DEFAULT 0,
    "workMinutes" INTEGER NOT NULL DEFAULT 0,
    "overtimeMinutes" INTEGER NOT NULL DEFAULT 0,
    "nightMinutes" INTEGER NOT NULL DEFAULT 0,
    "overtimeOver60Minutes" INTEGER NOT NULL DEFAULT 0,
    "holidayMinutes" INTEGER NOT NULL DEFAULT 0,
    "hourlyWage" INTEGER NOT NULL DEFAULT 0,
    "baseSalary" INTEGER NOT NULL DEFAULT 0,
    "overtimeAllowance" INTEGER NOT NULL DEFAULT 0,
    "overtimeOver60Allowance" INTEGER NOT NULL DEFAULT 0,
    "holidayAllowance" INTEGER NOT NULL DEFAULT 0,
    "nightAllowance" INTEGER NOT NULL DEFAULT 0,
    "fixedOvertimeAmount" INTEGER NOT NULL DEFAULT 0,
    "overtimeTargetAmount" INTEGER NOT NULL DEFAULT 0,
    "fixedOvertimeExcess" INTEGER NOT NULL DEFAULT 0,
    "fixedOvertimePay" INTEGER NOT NULL DEFAULT 0,
    "commuteAllowance" INTEGER NOT NULL DEFAULT 0,
    "totalPayment" INTEGER NOT NULL DEFAULT 0,
    "healthInsurance" INTEGER NOT NULL DEFAULT 0,
    "careInsurance" INTEGER NOT NULL DEFAULT 0,
    "pensionInsurance" INTEGER NOT NULL DEFAULT 0,
    "employmentInsurance" INTEGER NOT NULL DEFAULT 0,
    "incomeTax" INTEGER NOT NULL DEFAULT 0,
    "residentTax" INTEGER NOT NULL DEFAULT 0,
    "otherDeduction" INTEGER NOT NULL DEFAULT 0,
    "otherDeductionLabel" TEXT,
    "totalDeduction" INTEGER NOT NULL DEFAULT 0,
    "netPayment" INTEGER NOT NULL DEFAULT 0,
    "bankInfo" TEXT,
    "flagsJson" TEXT NOT NULL DEFAULT '[]',
    "paidBefore" INTEGER NOT NULL DEFAULT 0,
    "payableDelta" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "payroll_run_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payroll_outputs" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "lineCount" INTEGER NOT NULL,
    "totalAmount" INTEGER NOT NULL,
    "checksum" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payroll_outputs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "userId" TEXT,
    "action" TEXT NOT NULL,
    "targetType" TEXT,
    "targetId" TEXT,
    "detail" TEXT,
    "ipAddress" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "legacy"."users" (
    "id" TEXT NOT NULL,
    "loginId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'admin',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "legacy"."employees" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nameNormalized" TEXT NOT NULL,
    "kana" TEXT,
    "employeeNumber" TEXT,
    "postalCode" TEXT,
    "address" TEXT,
    "birthDate" TIMESTAMP(3),
    "hireDate" TIMESTAMP(3),
    "resignDate" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'active',
    "payType" TEXT NOT NULL DEFAULT 'hourly',
    "socialInsurance" BOOLEAN NOT NULL DEFAULT false,
    "careInsurance" BOOLEAN NOT NULL DEFAULT false,
    "employmentInsurance" BOOLEAN NOT NULL DEFAULT false,
    "standardMonthlyRemuneration" INTEGER,
    "dependentFormSubmitted" BOOLEAN NOT NULL DEFAULT false,
    "dependentCount" INTEGER NOT NULL DEFAULT 0,
    "taxWithholdingType" TEXT NOT NULL DEFAULT 'kou',
    "employmentType" TEXT NOT NULL DEFAULT 'part_time',
    "standardBaseSalary" INTEGER,
    "standardCommuteAllowance" INTEGER,
    "standardIncentive" INTEGER,
    "bankInfo" TEXT,
    "remarks" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "employees_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "legacy"."employee_monthly_deductions" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "targetMonth" TEXT NOT NULL,
    "healthInsurance" INTEGER NOT NULL DEFAULT 0,
    "careInsurance" INTEGER NOT NULL DEFAULT 0,
    "pensionInsurance" INTEGER NOT NULL DEFAULT 0,
    "employmentInsurance" INTEGER NOT NULL DEFAULT 0,
    "incomeTax" INTEGER NOT NULL DEFAULT 0,
    "residentTax" INTEGER NOT NULL DEFAULT 0,
    "otherDeduction" INTEGER NOT NULL DEFAULT 0,
    "otherDeductionLabel" TEXT,
    "remarks" TEXT,
    "residentTaxConfirmed" BOOLEAN NOT NULL DEFAULT false,
    "socialInsuranceConfirmed" BOOLEAN NOT NULL DEFAULT false,
    "incomeTaxConfirmed" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "employee_monthly_deductions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "legacy"."payroll_imports" (
    "id" TEXT NOT NULL,
    "targetMonth" TEXT NOT NULL,
    "payDate" TIMESTAMP(3) NOT NULL,
    "fileName" TEXT NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "encoding" TEXT NOT NULL,
    "rowCount" INTEGER NOT NULL,
    "importedById" TEXT NOT NULL,
    "rawCsvJson" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'completed',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payroll_imports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "legacy"."payroll_records" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "importId" TEXT,
    "targetMonth" TEXT NOT NULL,
    "payDate" TIMESTAMP(3) NOT NULL,
    "workDays" INTEGER NOT NULL,
    "workMinutes" INTEGER NOT NULL,
    "overtimeMinutes" INTEGER NOT NULL,
    "nightMinutes" INTEGER NOT NULL,
    "hourlyWage" INTEGER NOT NULL,
    "baseSalary" INTEGER NOT NULL,
    "overtimeAllowance" INTEGER NOT NULL,
    "nightAllowance" INTEGER NOT NULL,
    "commuteAllowance" INTEGER NOT NULL,
    "otherAllowance" INTEGER NOT NULL,
    "totalAllowanceCsv" INTEGER NOT NULL,
    "totalPayment" INTEGER NOT NULL,
    "amountMismatch" BOOLEAN NOT NULL DEFAULT false,
    "amountMismatchAck" BOOLEAN NOT NULL DEFAULT false,
    "amountMismatchDiff" INTEGER NOT NULL DEFAULT 0,
    "healthInsurance" INTEGER NOT NULL DEFAULT 0,
    "careInsurance" INTEGER NOT NULL DEFAULT 0,
    "pensionInsurance" INTEGER NOT NULL DEFAULT 0,
    "employmentInsurance" INTEGER NOT NULL DEFAULT 0,
    "incomeTax" INTEGER NOT NULL DEFAULT 0,
    "residentTax" INTEGER NOT NULL DEFAULT 0,
    "otherDeduction" INTEGER NOT NULL DEFAULT 0,
    "otherDeductionLabel" TEXT,
    "totalDeduction" INTEGER NOT NULL DEFAULT 0,
    "netPayment" INTEGER NOT NULL DEFAULT 0,
    "remarks" TEXT,
    "isConfirmed" BOOLEAN NOT NULL DEFAULT false,
    "confirmedAt" TIMESTAMP(3),
    "confirmedById" TEXT,
    "pdfGeneratedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payroll_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "legacy"."payroll_snapshots" (
    "id" TEXT NOT NULL,
    "payrollRecordId" TEXT NOT NULL,
    "targetMonth" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "snapshotJson" TEXT NOT NULL,
    "reason" TEXT NOT NULL DEFAULT 'confirm',
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payroll_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "legacy"."audit_logs" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "action" TEXT NOT NULL,
    "targetType" TEXT,
    "targetId" TEXT,
    "detail" TEXT,
    "ipAddress" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_loginId_key" ON "users"("loginId");

-- CreateIndex
CREATE UNIQUE INDEX "users_employeeId_key" ON "users"("employeeId");

-- CreateIndex
CREATE INDEX "users_companyId_role_idx" ON "users"("companyId", "role");

-- CreateIndex
CREATE UNIQUE INDEX "users_id_companyId_key" ON "users"("id", "companyId");

-- CreateIndex
CREATE UNIQUE INDEX "users_employeeId_companyId_key" ON "users"("employeeId", "companyId");

-- CreateIndex
CREATE INDEX "employees_companyId_status_idx" ON "employees"("companyId", "status");

-- CreateIndex
CREATE INDEX "employees_companyId_nameNormalized_idx" ON "employees"("companyId", "nameNormalized");

-- CreateIndex
CREATE UNIQUE INDEX "employees_id_companyId_key" ON "employees"("id", "companyId");

-- CreateIndex
CREATE UNIQUE INDEX "employees_companyId_employeeNumber_key" ON "employees"("companyId", "employeeNumber");

-- CreateIndex
CREATE INDEX "stores_companyId_name_idx" ON "stores"("companyId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "stores_id_companyId_key" ON "stores"("id", "companyId");

-- CreateIndex
CREATE INDEX "store_managers_companyId_userId_idx" ON "store_managers"("companyId", "userId");

-- CreateIndex
CREATE INDEX "store_managers_companyId_storeId_idx" ON "store_managers"("companyId", "storeId");

-- CreateIndex
CREATE UNIQUE INDEX "store_managers_userId_storeId_key" ON "store_managers"("userId", "storeId");

-- CreateIndex
CREATE INDEX "employee_stores_companyId_storeId_idx" ON "employee_stores"("companyId", "storeId");

-- CreateIndex
CREATE INDEX "employee_stores_companyId_employeeId_idx" ON "employee_stores"("companyId", "employeeId");

-- CreateIndex
CREATE UNIQUE INDEX "employee_stores_employeeId_storeId_key" ON "employee_stores"("employeeId", "storeId");

-- CreateIndex
CREATE INDEX "fixed_shifts_companyId_storeId_weekday_idx" ON "fixed_shifts"("companyId", "storeId", "weekday");

-- CreateIndex
CREATE UNIQUE INDEX "fixed_shifts_employeeId_storeId_weekday_key" ON "fixed_shifts"("employeeId", "storeId", "weekday");

-- CreateIndex
CREATE INDEX "shift_periods_companyId_startDate_idx" ON "shift_periods"("companyId", "startDate");

-- CreateIndex
CREATE UNIQUE INDEX "shift_periods_id_companyId_key" ON "shift_periods"("id", "companyId");

-- CreateIndex
CREATE UNIQUE INDEX "shift_periods_storeId_startDate_key" ON "shift_periods"("storeId", "startDate");

-- CreateIndex
CREATE INDEX "shift_preferences_companyId_periodId_idx" ON "shift_preferences"("companyId", "periodId");

-- CreateIndex
CREATE INDEX "shift_preferences_companyId_employeeId_date_idx" ON "shift_preferences"("companyId", "employeeId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "shift_preferences_periodId_employeeId_date_key" ON "shift_preferences"("periodId", "employeeId", "date");

-- CreateIndex
CREATE INDEX "shift_assignments_companyId_periodId_idx" ON "shift_assignments"("companyId", "periodId");

-- CreateIndex
CREATE INDEX "shift_assignments_companyId_employeeId_date_idx" ON "shift_assignments"("companyId", "employeeId", "date");

-- CreateIndex
CREATE INDEX "shift_assignments_companyId_storeId_date_idx" ON "shift_assignments"("companyId", "storeId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "shift_assignments_periodId_employeeId_date_key" ON "shift_assignments"("periodId", "employeeId", "date");

-- CreateIndex
CREATE INDEX "shift_publications_companyId_periodId_idx" ON "shift_publications"("companyId", "periodId");

-- CreateIndex
CREATE UNIQUE INDEX "shift_publications_periodId_version_key" ON "shift_publications"("periodId", "version");

-- CreateIndex
CREATE INDEX "shift_change_logs_companyId_periodId_createdAt_idx" ON "shift_change_logs"("companyId", "periodId", "createdAt");

-- CreateIndex
CREATE INDEX "time_events_companyId_employeeId_workDate_idx" ON "time_events"("companyId", "employeeId", "workDate");

-- CreateIndex
CREATE INDEX "time_events_companyId_storeId_workDate_idx" ON "time_events"("companyId", "storeId", "workDate");

-- CreateIndex
CREATE UNIQUE INDEX "time_events_employeeId_requestKey_key" ON "time_events"("employeeId", "requestKey");

-- CreateIndex
CREATE INDEX "attendance_corrections_companyId_storeId_status_idx" ON "attendance_corrections"("companyId", "storeId", "status");

-- CreateIndex
CREATE INDEX "attendance_corrections_companyId_employeeId_workDate_idx" ON "attendance_corrections"("companyId", "employeeId", "workDate");

-- CreateIndex
CREATE INDEX "attendance_closes_companyId_storeId_periodStart_idx" ON "attendance_closes"("companyId", "storeId", "periodStart");

-- CreateIndex
CREATE UNIQUE INDEX "attendance_closes_id_companyId_key" ON "attendance_closes"("id", "companyId");

-- CreateIndex
CREATE UNIQUE INDEX "attendance_closes_storeId_periodStart_periodEnd_key" ON "attendance_closes"("storeId", "periodStart", "periodEnd");

-- CreateIndex
CREATE INDEX "attendance_records_companyId_employeeId_workDate_idx" ON "attendance_records"("companyId", "employeeId", "workDate");

-- CreateIndex
CREATE INDEX "attendance_records_companyId_storeId_workDate_idx" ON "attendance_records"("companyId", "storeId", "workDate");

-- CreateIndex
CREATE INDEX "attendance_records_companyId_closeId_idx" ON "attendance_records"("companyId", "closeId");

-- CreateIndex
CREATE UNIQUE INDEX "attendance_records_employeeId_storeId_workDate_key" ON "attendance_records"("employeeId", "storeId", "workDate");

-- CreateIndex
CREATE INDEX "pay_terms_companyId_employeeId_effectiveFrom_idx" ON "pay_terms"("companyId", "employeeId", "effectiveFrom");

-- CreateIndex
CREATE UNIQUE INDEX "pay_terms_employeeId_effectiveFrom_key" ON "pay_terms"("employeeId", "effectiveFrom");

-- CreateIndex
CREATE UNIQUE INDEX "pay_rules_companyId_key" ON "pay_rules"("companyId");

-- CreateIndex
CREATE UNIQUE INDEX "holiday_dates_companyId_date_key" ON "holiday_dates"("companyId", "date");

-- CreateIndex
CREATE INDEX "monthly_overtime_inputs_companyId_targetMonth_idx" ON "monthly_overtime_inputs"("companyId", "targetMonth");

-- CreateIndex
CREATE UNIQUE INDEX "monthly_overtime_inputs_employeeId_targetMonth_key" ON "monthly_overtime_inputs"("employeeId", "targetMonth");

-- CreateIndex
CREATE INDEX "deduction_decisions_companyId_targetMonth_idx" ON "deduction_decisions"("companyId", "targetMonth");

-- CreateIndex
CREATE UNIQUE INDEX "deduction_decisions_employeeId_targetMonth_kind_key" ON "deduction_decisions"("employeeId", "targetMonth", "kind");

-- CreateIndex
CREATE INDEX "payroll_runs_companyId_status_idx" ON "payroll_runs"("companyId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "payroll_runs_id_companyId_key" ON "payroll_runs"("id", "companyId");

-- CreateIndex
CREATE UNIQUE INDEX "payroll_runs_companyId_targetMonth_version_key" ON "payroll_runs"("companyId", "targetMonth", "version");

-- CreateIndex
CREATE INDEX "payroll_run_lines_companyId_runId_idx" ON "payroll_run_lines"("companyId", "runId");

-- CreateIndex
CREATE INDEX "payroll_run_lines_companyId_employeeId_idx" ON "payroll_run_lines"("companyId", "employeeId");

-- CreateIndex
CREATE UNIQUE INDEX "payroll_run_lines_runId_employeeId_key" ON "payroll_run_lines"("runId", "employeeId");

-- CreateIndex
CREATE INDEX "payroll_outputs_companyId_runId_createdAt_idx" ON "payroll_outputs"("companyId", "runId", "createdAt");

-- CreateIndex
CREATE INDEX "audit_logs_companyId_createdAt_idx" ON "audit_logs"("companyId", "createdAt");

-- CreateIndex
CREATE INDEX "audit_logs_companyId_action_idx" ON "audit_logs"("companyId", "action");

-- CreateIndex
CREATE UNIQUE INDEX "users_loginId_key" ON "legacy"."users"("loginId");

-- CreateIndex
CREATE UNIQUE INDEX "employees_employeeNumber_key" ON "legacy"."employees"("employeeNumber");

-- CreateIndex
CREATE INDEX "employees_nameNormalized_idx" ON "legacy"."employees"("nameNormalized");

-- CreateIndex
CREATE INDEX "employee_monthly_deductions_targetMonth_idx" ON "legacy"."employee_monthly_deductions"("targetMonth");

-- CreateIndex
CREATE UNIQUE INDEX "employee_monthly_deductions_employeeId_targetMonth_key" ON "legacy"."employee_monthly_deductions"("employeeId", "targetMonth");

-- CreateIndex
CREATE INDEX "payroll_imports_targetMonth_idx" ON "legacy"."payroll_imports"("targetMonth");

-- CreateIndex
CREATE INDEX "payroll_records_targetMonth_idx" ON "legacy"."payroll_records"("targetMonth");

-- CreateIndex
CREATE UNIQUE INDEX "payroll_records_employeeId_targetMonth_key" ON "legacy"."payroll_records"("employeeId", "targetMonth");

-- CreateIndex
CREATE INDEX "payroll_snapshots_payrollRecordId_idx" ON "legacy"."payroll_snapshots"("payrollRecordId");

-- CreateIndex
CREATE INDEX "payroll_snapshots_targetMonth_idx" ON "legacy"."payroll_snapshots"("targetMonth");

-- CreateIndex
CREATE INDEX "audit_logs_action_idx" ON "legacy"."audit_logs"("action");

-- CreateIndex
CREATE INDEX "audit_logs_createdAt_idx" ON "legacy"."audit_logs"("createdAt");

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_employeeId_companyId_fkey" FOREIGN KEY ("employeeId", "companyId") REFERENCES "employees"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "employees" ADD CONSTRAINT "employees_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stores" ADD CONSTRAINT "stores_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "store_managers" ADD CONSTRAINT "store_managers_userId_companyId_fkey" FOREIGN KEY ("userId", "companyId") REFERENCES "users"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "store_managers" ADD CONSTRAINT "store_managers_storeId_companyId_fkey" FOREIGN KEY ("storeId", "companyId") REFERENCES "stores"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "employee_stores" ADD CONSTRAINT "employee_stores_employeeId_companyId_fkey" FOREIGN KEY ("employeeId", "companyId") REFERENCES "employees"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "employee_stores" ADD CONSTRAINT "employee_stores_storeId_companyId_fkey" FOREIGN KEY ("storeId", "companyId") REFERENCES "stores"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "fixed_shifts" ADD CONSTRAINT "fixed_shifts_employeeId_companyId_fkey" FOREIGN KEY ("employeeId", "companyId") REFERENCES "employees"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "fixed_shifts" ADD CONSTRAINT "fixed_shifts_storeId_companyId_fkey" FOREIGN KEY ("storeId", "companyId") REFERENCES "stores"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "shift_periods" ADD CONSTRAINT "shift_periods_storeId_companyId_fkey" FOREIGN KEY ("storeId", "companyId") REFERENCES "stores"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "shift_preferences" ADD CONSTRAINT "shift_preferences_periodId_companyId_fkey" FOREIGN KEY ("periodId", "companyId") REFERENCES "shift_periods"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "shift_preferences" ADD CONSTRAINT "shift_preferences_employeeId_companyId_fkey" FOREIGN KEY ("employeeId", "companyId") REFERENCES "employees"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "shift_assignments" ADD CONSTRAINT "shift_assignments_periodId_companyId_fkey" FOREIGN KEY ("periodId", "companyId") REFERENCES "shift_periods"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "shift_assignments" ADD CONSTRAINT "shift_assignments_storeId_companyId_fkey" FOREIGN KEY ("storeId", "companyId") REFERENCES "stores"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "shift_assignments" ADD CONSTRAINT "shift_assignments_employeeId_companyId_fkey" FOREIGN KEY ("employeeId", "companyId") REFERENCES "employees"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "shift_publications" ADD CONSTRAINT "shift_publications_periodId_companyId_fkey" FOREIGN KEY ("periodId", "companyId") REFERENCES "shift_periods"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "shift_change_logs" ADD CONSTRAINT "shift_change_logs_periodId_companyId_fkey" FOREIGN KEY ("periodId", "companyId") REFERENCES "shift_periods"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "time_events" ADD CONSTRAINT "time_events_employeeId_companyId_fkey" FOREIGN KEY ("employeeId", "companyId") REFERENCES "employees"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "time_events" ADD CONSTRAINT "time_events_storeId_companyId_fkey" FOREIGN KEY ("storeId", "companyId") REFERENCES "stores"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "attendance_corrections" ADD CONSTRAINT "attendance_corrections_employeeId_companyId_fkey" FOREIGN KEY ("employeeId", "companyId") REFERENCES "employees"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "attendance_corrections" ADD CONSTRAINT "attendance_corrections_storeId_companyId_fkey" FOREIGN KEY ("storeId", "companyId") REFERENCES "stores"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "attendance_closes" ADD CONSTRAINT "attendance_closes_storeId_companyId_fkey" FOREIGN KEY ("storeId", "companyId") REFERENCES "stores"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "attendance_records" ADD CONSTRAINT "attendance_records_closeId_companyId_fkey" FOREIGN KEY ("closeId", "companyId") REFERENCES "attendance_closes"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "attendance_records" ADD CONSTRAINT "attendance_records_employeeId_companyId_fkey" FOREIGN KEY ("employeeId", "companyId") REFERENCES "employees"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "attendance_records" ADD CONSTRAINT "attendance_records_storeId_companyId_fkey" FOREIGN KEY ("storeId", "companyId") REFERENCES "stores"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "pay_terms" ADD CONSTRAINT "pay_terms_employeeId_companyId_fkey" FOREIGN KEY ("employeeId", "companyId") REFERENCES "employees"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "pay_rules" ADD CONSTRAINT "pay_rules_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "holiday_dates" ADD CONSTRAINT "holiday_dates_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "monthly_overtime_inputs" ADD CONSTRAINT "monthly_overtime_inputs_employeeId_companyId_fkey" FOREIGN KEY ("employeeId", "companyId") REFERENCES "employees"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "deduction_decisions" ADD CONSTRAINT "deduction_decisions_employeeId_companyId_fkey" FOREIGN KEY ("employeeId", "companyId") REFERENCES "employees"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "payroll_runs" ADD CONSTRAINT "payroll_runs_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payroll_run_lines" ADD CONSTRAINT "payroll_run_lines_runId_companyId_fkey" FOREIGN KEY ("runId", "companyId") REFERENCES "payroll_runs"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "payroll_outputs" ADD CONSTRAINT "payroll_outputs_runId_companyId_fkey" FOREIGN KEY ("runId", "companyId") REFERENCES "payroll_runs"("id", "companyId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "legacy"."employee_monthly_deductions" ADD CONSTRAINT "employee_monthly_deductions_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "legacy"."employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "legacy"."payroll_imports" ADD CONSTRAINT "payroll_imports_importedById_fkey" FOREIGN KEY ("importedById") REFERENCES "legacy"."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "legacy"."payroll_records" ADD CONSTRAINT "payroll_records_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "legacy"."employees"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "legacy"."payroll_records" ADD CONSTRAINT "payroll_records_importId_fkey" FOREIGN KEY ("importId") REFERENCES "legacy"."payroll_imports"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "legacy"."payroll_records" ADD CONSTRAINT "payroll_records_confirmedById_fkey" FOREIGN KEY ("confirmedById") REFERENCES "legacy"."users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "legacy"."payroll_snapshots" ADD CONSTRAINT "payroll_snapshots_payrollRecordId_fkey" FOREIGN KEY ("payrollRecordId") REFERENCES "legacy"."payroll_records"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "legacy"."payroll_snapshots" ADD CONSTRAINT "payroll_snapshots_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "legacy"."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "legacy"."audit_logs" ADD CONSTRAINT "audit_logs_userId_fkey" FOREIGN KEY ("userId") REFERENCES "legacy"."users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

