import { createHash } from "node:crypto";
import {
  type Actor,
  type Db,
  HttpError,
  auditLog,
  isUniqueViolation,
  requireRole,
} from "../authz";
import { calcNetPayment, calcTotalDeduction } from "@/lib/payroll/calc";
import {
  DEDUCTION_KINDS,
  DEDUCTION_LABELS,
  calcHourlyPay,
  calcMonthlyPay,
  requiredDeductionKinds,
  resolveDeductions,
  termAt,
  type HourlyDay,
} from "../payCalc";
import { MONTH_RE, isValidDate, monthRange, summarizeDays, workBreakdown } from "../time";

/** 画面・確定版に出す要確認コード。blocking=true は解消するまで確定できない */
export const FLAG_DEFS: Record<string, { label: string; blocking: boolean }> = {
  pay_term_missing: { label: "給与条件(時給・月給)が未設定です", blocking: true },
  monthly_term_changed: { label: "月の途中で月給が変わっています。確認してください", blocking: true },
  attendance_unclosed: { label: "店長が締めていない打刻があります", blocking: true },
  deduction_unset: { label: "控除が未設定です(金額・確認済み0円・適用なしのいずれかを承認してください)", blocking: true },
  deduction_exceeds_payment: { label: "控除合計が総支給額を超えています", blocking: true },
  bank_missing: { label: "振込先が未登録です", blocking: true },
  no_attendance: { label: "承認済みの勤怠がありません(0円)", blocking: false },
};

export type Flag = { code: string; kinds?: string[] };

export type LineDraft = {
  employeeId: string;
  employeeName: string;
  employeeNumber: string | null;
  payType: string;
  workDays: number;
  workMinutes: number;
  overtimeMinutes: number;
  nightMinutes: number;
  hourlyWage: number;
  baseSalary: number;
  overtimeAllowance: number;
  nightAllowance: number;
  commuteAllowance: number;
  totalPayment: number;
  healthInsurance: number;
  careInsurance: number;
  pensionInsurance: number;
  employmentInsurance: number;
  incomeTax: number;
  residentTax: number;
  otherDeduction: number;
  otherDeductionLabel: string | null;
  totalDeduction: number;
  netPayment: number;
  bankInfo: string | null;
  flags: Flag[];
};

export function isBlocking(flags: Flag[]): boolean {
  return flags.some((f) => FLAG_DEFS[f.code]?.blocking);
}

// ---------------- 入力(給与担当) ----------------

async function companyEmployee(db: Db, actor: Actor, employeeId: string) {
  const emp = await db.employee.findFirst({ where: { id: employeeId, companyId: actor.companyId } });
  if (!emp) throw new HttpError(404, "従業員が見つかりません");
  return emp;
}

export async function setPayTerm(
  db: Db,
  actor: Actor,
  input: { employeeId: string; effectiveFrom: string; payType: string; hourlyWage?: number | null; monthlyAmount?: number | null; commuteAllowance?: number }
) {
  requireRole(actor, "payroll");
  await companyEmployee(db, actor, input.employeeId);
  if (!isValidDate(input.effectiveFrom)) throw new HttpError(400, "適用日が正しくありません");
  const commute = input.commuteAllowance ?? 0;
  const okInt = (n: unknown) => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 10_000_000;
  if (input.payType === "hourly") {
    if (!okInt(input.hourlyWage) || !input.hourlyWage) throw new HttpError(400, "時給を入力してください");
  } else if (input.payType === "monthly") {
    if (!okInt(input.monthlyAmount) || !input.monthlyAmount) throw new HttpError(400, "月給を入力してください");
  } else throw new HttpError(400, "給与区分が正しくありません");
  if (!okInt(commute)) throw new HttpError(400, "通勤手当が正しくありません");
  const data = {
    payType: input.payType,
    hourlyWage: input.payType === "hourly" ? input.hourlyWage! : null,
    monthlyAmount: input.payType === "monthly" ? input.monthlyAmount! : null,
    commuteAllowance: commute,
  };
  const row = await db.payTerm.upsert({
    where: { employeeId_effectiveFrom: { employeeId: input.employeeId, effectiveFrom: input.effectiveFrom } },
    create: { employeeId: input.employeeId, effectiveFrom: input.effectiveFrom, ...data },
    update: data,
  });
  await auditLog(db, actor, "pay_term_set", "PayTerm", row.id);
  return { id: row.id };
}

export async function setDeduction(
  db: Db,
  actor: Actor,
  input: { employeeId: string; targetMonth: string; kind: string; state: string; amount?: number; label?: string }
) {
  requireRole(actor, "payroll");
  await companyEmployee(db, actor, input.employeeId);
  if (!MONTH_RE.test(input.targetMonth)) throw new HttpError(400, "対象年月が正しくありません");
  if (!(DEDUCTION_KINDS as readonly string[]).includes(input.kind)) throw new HttpError(400, "控除の区分が正しくありません");
  if (!["amount", "confirmed_zero", "not_applicable"].includes(input.state)) throw new HttpError(400, "控除の状態が正しくありません");
  let amount = 0;
  if (input.state === "amount") {
    amount = input.amount ?? NaN;
    if (!Number.isInteger(amount) || amount <= 0 || amount > 10_000_000) {
      throw new HttpError(400, "金額は1円以上の整数で入力してください(0円の場合は「確認済み0円」を選択)");
    }
  }
  const data = { state: input.state, amount, label: input.kind === "other" ? (input.label?.slice(0, 30) ?? null) : null, decidedById: actor.userId, decidedAt: new Date() };
  const row = await db.deductionDecision.upsert({
    where: { employeeId_targetMonth_kind: { employeeId: input.employeeId, targetMonth: input.targetMonth, kind: input.kind } },
    create: { employeeId: input.employeeId, targetMonth: input.targetMonth, kind: input.kind, ...data },
    update: data,
  });
  await auditLog(db, actor, "deduction_decide", "DeductionDecision", row.id, `kind=${input.kind} state=${input.state}`);
  return { id: row.id };
}

export async function listDeductionSetup(db: Db, actor: Actor, targetMonth: string) {
  requireRole(actor, "payroll");
  if (!MONTH_RE.test(targetMonth)) throw new HttpError(400, "対象年月が正しくありません");
  const employees = await db.employee.findMany({
    where: { companyId: actor.companyId, status: "active" },
    orderBy: { employeeNumber: "asc" },
    include: { payTerms: { orderBy: { effectiveFrom: "asc" } }, deductionDecisions: { where: { targetMonth } } },
  });
  return employees.map((e) => {
    const r = resolveDeductions(e, e.deductionDecisions);
    return {
      employeeId: e.id,
      name: e.name,
      employeeNumber: e.employeeNumber,
      required: requiredDeductionKinds(e),
      payTerms: e.payTerms.map((t) => ({ effectiveFrom: t.effectiveFrom, payType: t.payType, hourlyWage: t.hourlyWage, monthlyAmount: t.monthlyAmount, commuteAllowance: t.commuteAllowance })),
      deductions: DEDUCTION_KINDS.map((k) => ({ kind: k, label: DEDUCTION_LABELS[k], status: r.status[k], amount: r.values[k] })),
    };
  });
}

// ---------------- 計算 ----------------

/** 給与計算。承認済み勤怠(店長が締めた AttendanceRecord)だけを読む。 */
export async function buildLines(db: Db, companyId: string, targetMonth: string): Promise<LineDraft[]> {
  const { first, last } = monthRange(targetMonth);
  const employees = await db.employee.findMany({
    where: { companyId, status: "active" },
    include: { payTerms: { orderBy: { effectiveFrom: "asc" } }, deductionDecisions: { where: { targetMonth } } },
    orderBy: [{ employeeNumber: "asc" }, { name: "asc" }],
  });
  const ids = employees.map((e) => e.id);
  const [records, events] = await Promise.all([
    db.attendanceRecord.findMany({ where: { employeeId: { in: ids }, workDate: { gte: first, lte: last }, store: { companyId } } }),
    db.timeEvent.findMany({ where: { employeeId: { in: ids }, workDate: { gte: first, lte: last }, store: { companyId } }, select: { employeeId: true, storeId: true, workDate: true } }),
  ]);

  const lines: LineDraft[] = [];
  for (const e of employees) {
    const flags: Flag[] = [];
    const mine = records.filter((r) => r.employeeId === e.id);

    // 打刻はあるのに店長が締めていない日 → 要確認(給与へは採用しない)
    const unclosed = events.some(
      (ev) => ev.employeeId === e.id && !mine.some((r) => r.storeId === ev.storeId && r.workDate === ev.workDate)
    );
    if (unclosed) flags.push({ code: "attendance_unclosed" });

    const terms = e.payTerms;
    const termEnd = termAt(terms, last);
    let payType = termEnd?.payType ?? "hourly";
    let workDays = 0, workMinutes = 0, overtimeMinutes = 0, nightMinutes = 0;
    let hourlyWage = 0, baseSalary = 0, overtimeAllowance = 0, nightAllowance = 0, commuteAllowance = 0;

    const days = summarizeDays(
      mine.map((r) => {
        const w = workBreakdown({ startAt: r.startAt, endAt: r.endAt, breakMinutes: r.breakMinutes });
        return { workDate: r.workDate, workMinutes: w.workMinutes, nightMinutes: w.nightMinutes };
      })
    );
    workDays = days.filter((d) => d.workMinutes > 0).length;

    if (!termEnd) {
      flags.push({ code: "pay_term_missing" });
    } else if (termEnd.payType === "monthly") {
      const m = calcMonthlyPay(terms, first, last);
      if (m) {
        baseSalary = m.amount;
        commuteAllowance = m.commuteAllowance;
        workMinutes = days.reduce((s, d) => s + d.workMinutes, 0);
        nightMinutes = days.reduce((s, d) => s + d.nightMinutes, 0);
        if (m.midMonthChange) flags.push({ code: "monthly_term_changed" });
      }
    } else {
      const hourlyDays: HourlyDay[] = [];
      let missingTerm = false;
      for (const d of days) {
        const t = termAt(terms, d.workDate);
        if (!t || t.payType !== "hourly" || !t.hourlyWage) { missingTerm = true; continue; }
        hourlyDays.push({ ...d, wage: t.hourlyWage });
      }
      if (missingTerm) flags.push({ code: "pay_term_missing" });
      const p = calcHourlyPay(hourlyDays);
      workDays = p.workDays; workMinutes = p.workMinutes; overtimeMinutes = p.overtimeMinutes; nightMinutes = p.nightMinutes;
      baseSalary = p.baseSalary; overtimeAllowance = p.overtimeAllowance; nightAllowance = p.nightAllowance;
      hourlyWage = termEnd.hourlyWage ?? 0;
      if (workDays > 0) commuteAllowance = termEnd.commuteAllowance;
      payType = "hourly";
    }
    if (mine.length === 0 && payType === "hourly") flags.push({ code: "no_attendance" });

    const totalPayment = baseSalary + overtimeAllowance + nightAllowance + commuteAllowance;
    const ded = resolveDeductions(e, e.deductionDecisions);
    if (ded.unset.length > 0) flags.push({ code: "deduction_unset", kinds: ded.unset });
    const d = {
      healthInsurance: ded.values.health,
      careInsurance: ded.values.care,
      pensionInsurance: ded.values.pension,
      employmentInsurance: ded.values.employment,
      incomeTax: ded.values.incomeTax,
      residentTax: ded.values.residentTax,
      otherDeduction: ded.values.other,
    };
    const totalDeduction = calcTotalDeduction(d);
    if (totalDeduction > totalPayment) flags.push({ code: "deduction_exceeds_payment" });
    if (!e.bankInfo && totalPayment > 0) flags.push({ code: "bank_missing" });

    lines.push({
      employeeId: e.id,
      employeeName: e.name,
      employeeNumber: e.employeeNumber,
      payType,
      workDays, workMinutes, overtimeMinutes, nightMinutes, hourlyWage,
      baseSalary, overtimeAllowance, nightAllowance, commuteAllowance,
      totalPayment,
      ...d,
      otherDeductionLabel: ded.otherLabel,
      totalDeduction,
      netPayment: calcNetPayment(totalPayment, totalDeduction),
      bankInfo: e.bankInfo,
      flags,
    });
  }
  return lines;
}

function fingerprint(lines: LineDraft[]): string {
  return createHash("sha256").update(JSON.stringify(lines)).digest("hex");
}

function lineToCreate(runId: string, l: LineDraft, extra: { paidBefore: number; payableDelta: number }) {
  const { flags, ...rest } = l;
  return { runId, ...rest, flagsJson: JSON.stringify(flags), ...extra };
}

async function latestFinalized(db: Db, companyId: string, targetMonth: string) {
  return db.payrollRun.findFirst({
    where: { companyId, targetMonth, status: "finalized" },
    orderBy: { version: "desc" },
    include: { lines: true },
  });
}

/** 前の確定版までに振込対象にした額(従業員別) */
function paidThrough(prev: { lines: { employeeId: string; paidBefore: number; payableDelta: number }[] } | null): Map<string, number> {
  const m = new Map<string, number>();
  for (const l of prev?.lines ?? []) m.set(l.employeeId, l.paidBefore + l.payableDelta);
  return m;
}

/** 下書きを作る/作り直す。確定済み版は変更せず、確定後の再計算は次の版(訂正版)になる */
export async function computeDraft(db: Db, actor: Actor, input: { targetMonth: string; payDate: string }) {
  requireRole(actor, "payroll");
  if (!MONTH_RE.test(input.targetMonth)) throw new HttpError(400, "対象年月が正しくありません");
  if (!isValidDate(input.payDate)) throw new HttpError(400, "支給日が正しくありません");
  const prev = await latestFinalized(db, actor.companyId, input.targetMonth);
  const version = (prev?.version ?? 0) + 1;
  const lines = await buildLines(db, actor.companyId, input.targetMonth);
  const paid = paidThrough(prev);
  // 前の版で払った人が今回の計算対象から外れた場合も、差額が分かるよう行を残す
  const prevOnly = (prev?.lines ?? []).filter((p) => !lines.some((l) => l.employeeId === p.employeeId));

  try {
    const runId = await db.$transaction(async (tx) => {
      const t = tx as unknown as Db;
      let run = await t.payrollRun.findUnique({ where: { companyId_targetMonth_version: { companyId: actor.companyId, targetMonth: input.targetMonth, version } } });
      if (run && run.status === "finalized") throw new HttpError(409, "この版は既に確定されています");
      if (!run) run = await t.payrollRun.create({ data: { companyId: actor.companyId, targetMonth: input.targetMonth, version, payDate: input.payDate } });
      else await t.payrollRun.update({ where: { id: run.id }, data: { payDate: input.payDate } });
      await t.payrollRunLine.deleteMany({ where: { runId: run.id } });
      for (const l of lines) {
        const paidBefore = paid.get(l.employeeId) ?? 0;
        await t.payrollRunLine.create({ data: lineToCreate(run.id, l, { paidBefore, payableDelta: Math.max(0, l.netPayment - paidBefore) }) });
      }
      for (const p of prevOnly) {
        const paidBefore = paid.get(p.employeeId) ?? 0;
        await t.payrollRunLine.create({
          data: lineToCreate(run.id, { ...(p as unknown as LineDraft), netPayment: 0, totalPayment: 0, flags: [] }, { paidBefore, payableDelta: 0 }),
        });
      }
      return run.id;
    });
    return getRun(db, actor, runId);
  } catch (e) {
    if (isUniqueViolation(e)) throw new HttpError(409, "他の操作で下書きが更新されました。もう一度お試しください");
    throw e;
  }
}

export type RunView = Awaited<ReturnType<typeof getRun>>;

export async function getRun(db: Db, actor: Actor, runId: string) {
  requireRole(actor, "payroll");
  const run = await db.payrollRun.findFirst({
    where: { id: runId, companyId: actor.companyId },
    include: { lines: { orderBy: [{ employeeNumber: "asc" }, { employeeName: "asc" }] } },
  });
  if (!run) throw new HttpError(404, "給与期間が見つかりません");
  const lines = run.lines.map((l) => ({ ...l, flags: JSON.parse(l.flagsJson) as Flag[] }));
  const flagged = lines.filter((l) => isBlocking(l.flags));
  return {
    id: run.id,
    targetMonth: run.targetMonth,
    version: run.version,
    status: run.status,
    payDate: run.payDate,
    finalizedAt: run.finalizedAt?.toISOString() ?? null,
    lines,
    summary: summarize(lines),
    blockingCount: flagged.length,
  };
}

export function summarize(lines: { totalPayment: number; totalDeduction: number; netPayment: number; payableDelta: number }[]) {
  return {
    count: lines.length,
    totalPayment: lines.reduce((s, l) => s + l.totalPayment, 0),
    totalDeduction: lines.reduce((s, l) => s + l.totalDeduction, 0),
    netPayment: lines.reduce((s, l) => s + l.netPayment, 0),
    transferCount: lines.filter((l) => l.payableDelta > 0).length,
    transferAmount: lines.reduce((s, l) => s + l.payableDelta, 0),
  };
}

export async function listRuns(db: Db, actor: Actor, targetMonth: string) {
  requireRole(actor, "payroll");
  if (!MONTH_RE.test(targetMonth)) throw new HttpError(400, "対象年月が正しくありません");
  const runs = await db.payrollRun.findMany({
    where: { companyId: actor.companyId, targetMonth },
    orderBy: { version: "asc" },
    include: { lines: true },
  });
  return runs.map((r) => ({ id: r.id, version: r.version, status: r.status, payDate: r.payDate, finalizedAt: r.finalizedAt?.toISOString() ?? null, summary: summarize(r.lines) }));
}

/**
 * 給与期間の確定。要確認が残る/計算後にデータが変わった場合は確定しない。
 * 同じ版を何度確定しても、確定版は1つのまま(並行実行でも勝つのは1件)。
 */
export async function finalizeRun(db: Db, actor: Actor, input: { runId: string }) {
  requireRole(actor, "payroll");
  const run = await db.payrollRun.findFirst({ where: { id: input.runId, companyId: actor.companyId }, include: { lines: true } });
  if (!run) throw new HttpError(404, "給与期間が見つかりません");
  if (run.status === "finalized") return { ...(await getRun(db, actor, run.id)), alreadyFinalized: true };

  const lines = run.lines.map((l) => ({ ...l, flags: JSON.parse(l.flagsJson) as Flag[] }));
  if (lines.some((l) => isBlocking(l.flags))) throw new HttpError(409, "要確認の従業員がいます。解消して再計算してから確定してください");

  // 画面に出した計算結果と、いま計算し直した結果が同じことを確認する
  const fresh = await buildLines(db, actor.companyId, run.targetMonth);
  const stored = lines.filter((l) => fresh.some((f) => f.employeeId === l.employeeId));
  const strip = (l: LineDraft | (typeof lines)[number]): LineDraft => ({
    employeeId: l.employeeId, employeeName: l.employeeName, employeeNumber: l.employeeNumber, payType: l.payType,
    workDays: l.workDays, workMinutes: l.workMinutes, overtimeMinutes: l.overtimeMinutes, nightMinutes: l.nightMinutes,
    hourlyWage: l.hourlyWage, baseSalary: l.baseSalary, overtimeAllowance: l.overtimeAllowance, nightAllowance: l.nightAllowance,
    commuteAllowance: l.commuteAllowance, totalPayment: l.totalPayment, healthInsurance: l.healthInsurance, careInsurance: l.careInsurance,
    pensionInsurance: l.pensionInsurance, employmentInsurance: l.employmentInsurance, incomeTax: l.incomeTax, residentTax: l.residentTax,
    otherDeduction: l.otherDeduction, otherDeductionLabel: l.otherDeductionLabel, totalDeduction: l.totalDeduction, netPayment: l.netPayment,
    bankInfo: l.bankInfo, flags: l.flags,
  });
  const byId = (a: LineDraft, b: LineDraft) => a.employeeId.localeCompare(b.employeeId);
  if (fingerprint(stored.map(strip).sort(byId)) !== fingerprint(fresh.map(strip).sort(byId))) {
    throw new HttpError(409, "計算後にデータが更新されました。再計算してから確定してください");
  }

  const won = await db.payrollRun.updateMany({
    where: { id: run.id, status: "draft" },
    data: { status: "finalized", finalizedAt: new Date(), finalizedById: actor.userId },
  });
  if (won.count === 1) await auditLog(db, actor, "payroll_finalize", "PayrollRun", run.id, `month=${run.targetMonth} version=${run.version}`);
  return { ...(await getRun(db, actor, run.id)), alreadyFinalized: won.count !== 1 };
}

// ---------------- 従業員本人の明細 ----------------

export async function listMyPayslips(db: Db, actor: Actor) {
  requireRole(actor, "employee", "manager");
  if (!actor.employeeId) throw new HttpError(403, "従業員情報が紐付いていません");
  const lines = await db.payrollRunLine.findMany({
    where: { employeeId: actor.employeeId, run: { status: "finalized", companyId: actor.companyId } },
    include: { run: { select: { targetMonth: true, version: true, payDate: true } } },
    orderBy: [{ run: { targetMonth: "desc" } }, { run: { version: "desc" } }],
  });
  return lines.map((l) => ({
    id: l.id,
    targetMonth: l.run.targetMonth,
    version: l.run.version,
    payDate: l.run.payDate,
    totalPayment: l.totalPayment,
    totalDeduction: l.totalDeduction,
    netPayment: l.netPayment,
  }));
}

