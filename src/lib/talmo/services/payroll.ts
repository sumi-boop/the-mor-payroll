import { createHash } from "node:crypto";
import {
  type Actor,
  type Db,
  HttpError,
  atomic,
  scoped,
  auditLog,
  isUniqueViolation,
  requireEmployeeId,
  requirePayrollAccess,
  requireRole,
  serializeOn,
} from "../authz";
import { tenantDb } from "../tenant";
import { withTenant } from "../tenantContext";
import { calcNetPayment, calcTotalDeduction } from "@/lib/payroll/calc";
import {
  DEDUCTION_KINDS,
  DEDUCTION_LABELS,
  calcMonthlyPay,
  requiredDeductionKinds,
  resolveDeductions,
  termAt,
} from "../payCalc";
import {
  type EngineDay,
  type HolidayKind,
  type HolidayRule,
  type PayRules,
  type RoundingMode,
  type RoundingScope,
  ROUNDING_MODES,
  ROUNDING_SCOPES,
  calcFixedOvertime,
  calcHourlyPay,
  calcMonthlyHolidayPay,
  MAX_HOLIDAY_BASIS_CENTS,
  lookbackStart,
  unsetHolidayWeeks,
} from "../payEngine";
import { MONTH_RE, addDays, holidayWork, isValidDate, jstDateOf, monthRange, sumByDate, workBreakdown } from "../time";
import { collectWork, parseBreaks, readWorkEvidence } from "./attendance";
import { calculateCommute, loadApprovedCommutes, lockPayrollInputs, MAX_COMMUTE_ALLOWANCE } from "./commute";
import { type PayPreview, previewWork } from "../payPreview";
import { findEmployeePublishedShifts } from "./shift";
import { maskDigitRuns } from "../privateProfile";
import { type BankStatus, loadBankSources, readBank, resolveBanks, sealBank } from "./bank";
import { notify, userIdsOfEmployees } from "../notify";
import { payslipPublished } from "@/lib/notify/messages";

/** 画面・確定版に出す要確認コード。blocking=true は解消するまで確定できない */
export const FLAG_DEFS: Record<string, { label: string; blocking: boolean }> = {
  pay_term_missing: { label: "給与条件(時給・月給)が未設定です", blocking: true },
  monthly_term_changed: { label: "月の途中で月給が変わっています。確認してください", blocking: true },
  attendance_unclosed: { label: "店長が締めていない打刻があります", blocking: true },
  deduction_unset: { label: "控除が未設定です(金額・確認済み0円・適用なしのいずれかを承認してください)", blocking: true },
  deduction_exceeds_payment: { label: "控除合計が総支給額を超えています", blocking: true },
  // 振込先の原本は本人の暗号化口座だけ(Employee.bankInfo は見ない)。未登録の間は確定できない
  bank_missing: { label: "本人の振込口座が未登録です(本人がスマホの「本人情報」で登録するまで確定できません)", blocking: true },
  bank_unreadable: { label: "本人の振込口座を読み出せません(管理者へお問い合わせください)", blocking: true },
  pay_rule_missing: { label: "給与計算ルール(週の起算日・法定休日)が未設定です。設定してから再計算してください", blocking: true },
  overtime_target_unset: { label: "固定残業代の対象となる、月次の法定時間外の実績額が未承認です", blocking: true },
  legal_holiday_unset: { label: "従業員ごとの法定休日が未指定の週があります。シフト表で法定休日を指定してから再計算してください", blocking: true },
  legal_holiday_break_unknown: { label: "法定休日の境をまたぐ勤務で休憩の時間帯が不明のため、休日割増の対象時間が決まりません。勤怠を修正してください", blocking: true },
  legal_holiday_monthly_basis: { label: "月給者の法定休日の労働です。その勤務日に適用される給与条件に休日労働の時給基準が未設定のため計算できません。給与担当が設定してください", blocking: true },
  break_position_unknown: { label: "休憩の時間帯が不明のため、深夜時間は通常時間帯から先に休憩を差し引いて計算しました", blocking: false },
  no_attendance: { label: "承認済みの勤怠がありません", blocking: false },
  commute_allowance_conflict: { label: "承認済みの申請があります。給与条件の従来の通勤手当を0円にして再計算してください", blocking: true },
  commute_amount_invalid: { label: "通勤手当の合計が大きすぎます。承認済みの運賃・定期代を確認してください", blocking: true },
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
  overtimeOver60Minutes: number;
  holidayMinutes: number;
  hourlyWage: number;
  baseSalary: number;
  overtimeAllowance: number;
  overtimeOver60Allowance: number;
  holidayAllowance: number;
  nightAllowance: number;
  fixedOvertimeAmount: number;
  overtimeTargetAmount: number;
  fixedOvertimeExcess: number;
  fixedOvertimePay: number;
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
  /** 根拠にした本人の暗号化口座の版(EmployeePrivateProfile.version。非機微)。口座が使えない/不要なら null。口座そのものは持たない */
  bankProfileVersion: number | null;
  flags: Flag[];
};

/** 確定前の再計算との照合に使う項目(LineDraft の全項目)。追加漏れは下の型検査で検出する */
const LINE_KEYS = [
  "employeeId", "employeeName", "employeeNumber", "payType", "workDays", "workMinutes", "overtimeMinutes", "nightMinutes",
  "overtimeOver60Minutes", "holidayMinutes", "hourlyWage", "baseSalary", "overtimeAllowance", "overtimeOver60Allowance",
  "holidayAllowance", "nightAllowance", "fixedOvertimeAmount", "overtimeTargetAmount", "fixedOvertimeExcess", "fixedOvertimePay",
  "commuteAllowance", "totalPayment", "healthInsurance", "careInsurance", "pensionInsurance", "employmentInsurance", "incomeTax",
  "residentTax", "otherDeduction", "otherDeductionLabel", "totalDeduction", "netPayment", "bankProfileVersion", "flags",
] as const satisfies readonly (keyof LineDraft)[];
const _lineKeysComplete: Exclude<keyof LineDraft, (typeof LINE_KEYS)[number]> extends never ? true : never = true;
void _lineKeysComplete;

export function isBlocking(flags: Flag[]): boolean {
  return flags.some((f) => FLAG_DEFS[f.code]?.blocking);
}

// ---------------- 入力(給与担当) ----------------

async function companyEmployee(db: Db, actor: Actor, employeeId: string) {
  const emp = await tenantDb(db, actor).employees.get(employeeId);
  if (!emp) throw new HttpError(404, "従業員が見つかりません");
  return emp;
}

async function setPayTermImpl(
  db: Db,
  actor: Actor,
  input: { employeeId: string; effectiveFrom: string; payType: string; hourlyWage?: number | null; monthlyAmount?: number | null; commuteAllowance?: number; fixedOvertimeAmount?: number; holidayBasisCents?: number | null; previewPaymentMethod?: "transfer" | "cash" | null }
) {
  requirePayrollAccess(actor);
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
  const fixedOvertime = input.fixedOvertimeAmount ?? 0;
  if (!okInt(fixedOvertime)) throw new HttpError(400, "固定残業代が正しくありません");
  if (input.payType !== "monthly" && fixedOvertime > 0) throw new HttpError(400, "固定残業代は月給者のみ設定できます");
  // 休日労働の時給基準(1/100円の整数)。月給者だけ。省略=既存の値を保つ / null=消す。月給から推定しない
  const basis = input.holidayBasisCents;
  if (basis != null && (input.payType !== "monthly" || !Number.isSafeInteger(basis) || basis < 1 || basis > MAX_HOLIDAY_BASIS_CENTS)) {
    throw new HttpError(400, "休日労働の時給基準が正しくありません(月給者のみ。円の小数第2位までで、上限は100万円)");
  }
  await lockPayrollInputs(db, actor.companyId);
  const data = {
    payType: input.payType,
    ...(input.payType === "hourly" ? { holidayBasisCents: null } : basis === undefined ? {} : { holidayBasisCents: basis }),
    hourlyWage: input.payType === "hourly" ? input.hourlyWage! : null,
    monthlyAmount: input.payType === "monthly" ? input.monthlyAmount! : null,
    commuteAllowance: commute,
    fixedOvertimeAmount: fixedOvertime,
    ...(input.previewPaymentMethod === undefined ? {} : { previewPaymentMethod: input.previewPaymentMethod }),
  };
  const row = await db.payTerm.upsert({
    where: { employeeId_effectiveFrom: { employeeId: input.employeeId, effectiveFrom: input.effectiveFrom } },
    create: { companyId: actor.companyId, employeeId: input.employeeId, effectiveFrom: input.effectiveFrom, ...data, holidayBasisCents: basis ?? null },
    update: data,
  });
  await auditLog(db, actor, "pay_term_set", "PayTerm", row.id);
  return { id: row.id };
}

// ---------------- 給与計算ルール・休日・月次の時間外対象額(給与担当) ----------------

const RULE_MISSING_LABEL: Record<string, string> = { week_start: "週の起算日", holiday_rule: "法定休日の決め方" };
export { RULE_MISSING_LABEL };

export type RuleSet = {
  /** 計算に使えるルール。未設定項目があれば null(推定して計算しない) */
  rules: PayRules | null;
  /** 未設定の項目 */
  missing: string[];
  /** 確定版に記録するルールの写し */
  snapshot: Record<string, unknown>;
};

/** 法人の計算ルール。ルート接続で呼ばれても、この法人の検証済みコンテキストの中で読む */
export async function loadRuleSet(rootDb: Db, companyId: string): Promise<RuleSet> {
  return withTenant(rootDb, { companyId }, (db) => loadRuleSetIn(db, companyId));
}

async function loadRuleSetIn(db: Db, companyId: string): Promise<RuleSet> {
  const row = await db.payRule.findUnique({ where: { companyId } });
  const holidayRows = await db.holidayDate.findMany({ where: { companyId }, orderBy: { date: "asc" } });
  const missing: string[] = [];
  if (!row || row.weekStartDay == null || row.weekStartDay < 0 || row.weekStartDay > 6) missing.push("week_start");
  const hr = row?.holidayRule;
  const holidayOk = hr === "dates" || hr === "employee" || (hr === "weekday" && row?.legalHolidayWeekday != null && row.legalHolidayWeekday >= 0 && row.legalHolidayWeekday <= 6);
  if (!holidayOk) missing.push("holiday_rule");
  const roundingMode = row?.roundingMode as RoundingMode | undefined;
  const roundingScope = row?.roundingScope as RoundingScope | undefined;
  if (!roundingMode || !ROUNDING_MODES.includes(roundingMode) || !roundingScope || !ROUNDING_SCOPES.includes(roundingScope)) missing.push("rounding");
  // 従業員ごとの指定では共通の休日日付は使わない
  const holidays = new Map<string, HolidayKind>(holidayRows.filter((h) => hr !== "employee" && (h.kind === "legal" || h.kind === "scheduled")).map((h) => [h.date, h.kind as HolidayKind]));
  const snapshot = {
    weekStartDay: row?.weekStartDay ?? null,
    holidayRule: row?.holidayRule ?? null,
    legalHolidayWeekday: hr === "employee" ? null : row?.legalHolidayWeekday ?? null, // 従業員ごとの指定では使わない(保持している曜日は計算に影響しない)
    roundingMode: row?.roundingMode ?? null,
    roundingScope: row?.roundingScope ?? null,
    holidays: Object.fromEntries(holidays),
  };
  if (missing.length > 0) return { rules: null, missing, snapshot };
  return {
    rules: {
      weekStartDay: row!.weekStartDay!,
      holidayRule: hr as HolidayRule,
      legalHolidayWeekday: hr === "weekday" ? row!.legalHolidayWeekday : null,
      holidays,
      roundingMode: roundingMode!,
      roundingScope: roundingScope!,
    },
    missing,
    snapshot,
  };
}

async function getPayRulesImpl(db: Db, actor: Actor, targetMonth: string) {
  requirePayrollAccess(actor);
  if (!MONTH_RE.test(targetMonth)) throw new HttpError(400, "対象年月が正しくありません");
  const { first, last } = monthRange(targetMonth);
  const set = await loadRuleSet(db, actor.companyId);
  const row = await db.payRule.findUnique({ where: { companyId: actor.companyId } });
  const holidays = await db.holidayDate.findMany({ where: { companyId: actor.companyId, date: { gte: first, lte: last } }, orderBy: { date: "asc" } });
  return {
    configured: set.rules != null,
    missing: set.missing,
    rule: row
      ? { weekStartDay: row.weekStartDay, holidayRule: row.holidayRule, legalHolidayWeekday: row.legalHolidayWeekday, roundingMode: row.roundingMode, roundingScope: row.roundingScope }
      : null,
    holidays: holidays.map((h) => ({ date: h.date, kind: h.kind })),
  };
}

async function setPayRuleImpl(
  db: Db,
  actor: Actor,
  input: { weekStartDay: number; holidayRule: string; legalHolidayWeekday?: number | null; roundingMode: string; roundingScope: string }
) {
  requirePayrollAccess(actor);
  const dayOk = (n: unknown) => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 6;
  if (!dayOk(input.weekStartDay)) throw new HttpError(400, "週の起算日が正しくありません");
  if (input.holidayRule !== "weekday" && input.holidayRule !== "dates" && input.holidayRule !== "employee") throw new HttpError(400, "法定休日の決め方が正しくありません");
  if (input.holidayRule === "weekday" && !dayOk(input.legalHolidayWeekday)) throw new HttpError(400, "法定休日の曜日を選んでください");
  if (!ROUNDING_MODES.includes(input.roundingMode as RoundingMode)) throw new HttpError(400, "丸めの方式が正しくありません");
  if (!ROUNDING_SCOPES.includes(input.roundingScope as RoundingScope)) throw new HttpError(400, "丸めの単位が正しくありません");
  await lockPayrollInputs(db, actor.companyId);
  const data = {
    weekStartDay: input.weekStartDay,
    holidayRule: input.holidayRule,
    roundingMode: input.roundingMode,
    roundingScope: input.roundingScope,
    updatedById: actor.userId,
  };
  // 従業員ごとの指定では曜日を使わないが、従来の設定(曜日・共通の休日日付)は消さず、元に戻したときに使えるよう保つ
  const weekday = input.holidayRule === "weekday" ? (input.legalHolidayWeekday as number) : null;
  const row = await db.payRule.upsert({
    where: { companyId: actor.companyId },
    create: { companyId: actor.companyId, ...data, legalHolidayWeekday: weekday },
    update: input.holidayRule === "employee" ? data : { ...data, legalHolidayWeekday: weekday },
  });
  await auditLog(db, actor, "pay_rule_set", "PayRule", row.id, `week=${data.weekStartDay} holiday=${data.holidayRule}/${row.legalHolidayWeekday} rounding=${data.roundingMode}/${data.roundingScope}`);
  return { id: row.id };
}

/** 日付ごとの休日区分。none は指定の取り消し(曜日ルールへ戻る) */
async function setHolidayImpl(db: Db, actor: Actor, input: { date: string; kind: string }) {
  requirePayrollAccess(actor);
  if (!isValidDate(input.date)) throw new HttpError(400, "日付が正しくありません");
  if (!["legal", "scheduled", "none"].includes(input.kind)) throw new HttpError(400, "休日の区分が正しくありません");
  if (input.kind === "none") {
    await db.holidayDate.deleteMany({ where: { companyId: actor.companyId, date: input.date } });
    await auditLog(db, actor, "holiday_clear", "HolidayDate", input.date);
    return { date: input.date, kind: null };
  }
  const row = await db.holidayDate.upsert({
    where: { companyId_date: { companyId: actor.companyId, date: input.date } },
    create: { companyId: actor.companyId, date: input.date, kind: input.kind, createdById: actor.userId },
    update: { kind: input.kind, createdById: actor.userId },
  });
  await auditLog(db, actor, "holiday_set", "HolidayDate", row.id, `date=${input.date} kind=${input.kind}`);
  return { date: row.date, kind: row.kind };
}

/** 月給者の月次入力: 承認済みの、法定時間外のみ対象の実績額。0円は「承認済みの0円」として未入力と区別する */
async function setOvertimeInputImpl(db: Db, actor: Actor, input: { employeeId: string; targetMonth: string; amount: number }) {
  requirePayrollAccess(actor);
  const emp = await companyEmployee(db, actor, input.employeeId);
  if (!MONTH_RE.test(input.targetMonth)) throw new HttpError(400, "対象年月が正しくありません");
  if (!Number.isInteger(input.amount) || input.amount < 0 || input.amount > 10_000_000) throw new HttpError(400, "金額は0円以上の整数で入力してください");
  const terms = await db.payTerm.findMany({ where: { employeeId: emp.id } });
  const t = termAt(terms, monthRange(input.targetMonth).last);
  if (!t || t.payType !== "monthly") throw new HttpError(400, "月給者のみ入力できます");
  const data = { amount: input.amount, decidedById: actor.userId, decidedAt: new Date() };
  const row = await db.monthlyOvertimeInput.upsert({
    where: { employeeId_targetMonth: { employeeId: emp.id, targetMonth: input.targetMonth } },
    create: { companyId: actor.companyId, employeeId: emp.id, targetMonth: input.targetMonth, ...data },
    update: data,
  });
  await auditLog(db, actor, "overtime_input_decide", "MonthlyOvertimeInput", row.id, `amount=${input.amount}`);
  return { id: row.id };
}

async function setDeductionImpl(
  db: Db,
  actor: Actor,
  input: { employeeId: string; targetMonth: string; kind: string; state: string; amount?: number; label?: string }
) {
  requirePayrollAccess(actor);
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
  // 給与確定・CSV一括登録と同じロック(確定の再計算と書き込みの間に控除が変わらないようにする)
  await lockPayrollInputs(db, actor.companyId);
  const data = { state: input.state, amount, label: input.kind === "other" ? (input.label?.slice(0, 30) ?? null) : null, decidedById: actor.userId, decidedAt: new Date() };
  const row = await db.deductionDecision.upsert({
    where: { employeeId_targetMonth_kind: { employeeId: input.employeeId, targetMonth: input.targetMonth, kind: input.kind } },
    create: { companyId: actor.companyId, employeeId: input.employeeId, targetMonth: input.targetMonth, kind: input.kind, ...data },
    update: data,
  });
  await auditLog(db, actor, "deduction_decide", "DeductionDecision", row.id, `kind=${input.kind} state=${input.state}`);
  return { id: row.id };
}

async function listDeductionSetupImpl(db: Db, actor: Actor, targetMonth: string) {
  requirePayrollAccess(actor);
  if (!MONTH_RE.test(targetMonth)) throw new HttpError(400, "対象年月が正しくありません");
  const employees = await tenantDb(db, actor).employees.activeForPay(targetMonth);
  const { last } = monthRange(targetMonth);
  return employees.map((e) => {
    const r = resolveDeductions(e, e.deductionDecisions);
    const atEnd = termAt(e.payTerms, last);
    return {
      employeeId: e.id,
      name: e.name,
      employeeNumber: e.employeeNumber,
      required: requiredDeductionKinds(e),
      payTerms: e.payTerms.map((t) => ({
        effectiveFrom: t.effectiveFrom, payType: t.payType, hourlyWage: t.hourlyWage, monthlyAmount: t.monthlyAmount,
        commuteAllowance: t.commuteAllowance, fixedOvertimeAmount: t.fixedOvertimeAmount, holidayBasisCents: t.holidayBasisCents, previewPaymentMethod: t.previewPaymentMethod,
      })),
      /** 月末時点で月給者(月次の時間外対象額の入力対象) */
      monthly: atEnd?.payType === "monthly",
      fixedOvertimeAmount: atEnd?.payType === "monthly" ? atEnd.fixedOvertimeAmount : 0,
      /** 承認済みの時間外対象額。null=未承認(0円の承認とは区別する) */
      overtimeInput: e.overtimeInputs[0]?.amount ?? null,
      deductions: DEDUCTION_KINDS.map((k) => ({ kind: k, label: DEDUCTION_LABELS[k], status: r.status[k], amount: r.values[k] })),
    };
  });
}

// ---------------- 計算 ----------------

/**
 * 給与計算。承認済み勤怠(店長が締めた AttendanceRecord)だけを読む。
 * 時給者は原本T01〜T06の規則(payEngine)で計算し、設定が足りなければ0円で確定せず「要確認」で止める。
 */
export async function buildLines(rootDb: Db, companyId: string, targetMonth: string, ruleSet?: RuleSet): Promise<LineDraft[]> {
  return withTenant(rootDb, { companyId }, (db) => buildLinesIn(db, companyId, targetMonth, ruleSet));
}

async function buildLinesIn(db: Db, companyId: string, targetMonth: string, ruleSet?: RuleSet): Promise<LineDraft[]> {
  const { first, last } = monthRange(targetMonth);
  const rs = ruleSet ?? (await loadRuleSetIn(db, companyId));
  // 週40時間の累計には、月初を含む週の前月分の勤務も使う(週の起算日は設定値)
  const from = rs.rules ? lookbackStart(first, rs.rules.weekStartDay) : first;
  const employees = await tenantDb(db, { companyId }).employees.activeForPay(targetMonth);
  const ids = employees.map((e) => e.id);
  // 1接続(=法人コンテキストのトランザクション)内なので、問い合わせは直列に実行する
  const records = await db.attendanceRecord.findMany({ where: { companyId, employeeId: { in: ids }, workDate: { gte: from, lte: last } } });
  const events = await db.timeEvent.findMany({
    where: { companyId, employeeId: { in: ids }, workDate: { gte: first, lte: last } },
    select: { employeeId: true, storeId: true, workDate: true },
  });
  // 振込先の原本は本人の暗号化口座(暗号文は給与担当の接続でだけ読める)。復号は支払いのある人だけ、下で行う
  const bankSources = await loadBankSources(db, companyId, ids);
  const approvedCommutes = await loadApprovedCommutes(db, companyId, ids, last);
  // 従業員ごとの法定休日。月初を含む週・月末を含む週・月末の日またぎ勤務が届く範囲まで読む
  const perEmployee = rs.rules?.holidayRule === "employee";
  const holidayRows = perEmployee
    ? await db.employeeLegalHoliday.findMany({ where: { companyId, employeeId: { in: ids }, date: { gte: from, lte: addDays(last, 7) } }, select: { employeeId: true, date: true } })
    : [];

  const lines: LineDraft[] = [];
  for (const e of employees) {
    const flags: Flag[] = [];
    const all = records.filter((r) => r.employeeId === e.id);
    const mine = all.filter((r) => r.workDate >= first);

    // 打刻はあるのに店長が締めていない日 → 要確認(給与へは採用しない)
    const unclosed = events.some(
      (ev) => ev.employeeId === e.id && !mine.some((r) => r.storeId === ev.storeId && r.workDate === ev.workDate)
    );
    if (unclosed) flags.push({ code: "attendance_unclosed" });

    const terms = e.payTerms;
    const termEnd = termAt(terms, last);
    let payType = termEnd?.payType ?? "hourly";
    let workDays = 0, workMinutes = 0, overtimeMinutes = 0, nightMinutes = 0, overtimeOver60Minutes = 0, holidayMinutes = 0;
    let hourlyWage = 0, baseSalary = 0, overtimeAllowance = 0, overtimeOver60Allowance = 0, holidayAllowance = 0, nightAllowance = 0, commuteAllowance = 0;
    let fixedOvertimeAmount = 0, overtimeTargetAmount = 0, fixedOvertimeExcess = 0, fixedOvertimePay = 0;

    const myHolidays = new Set(holidayRows.filter((h) => h.employeeId === e.id).map((h) => h.date));
    const shifts = all.map((r) => {
      const seg = { startAt: r.startAt, endAt: r.endAt, breakMinutes: r.breakMinutes, breaks: parseBreaks(r.breaksJson), offDuty: parseBreaks(r.offDutyJson) ?? [] };
      const w = workBreakdown(seg);
      const h = holidayWork(seg, myHolidays);
      return {
        storeId: r.storeId, workDate: r.workDate, workMinutes: w.workMinutes, nightMinutes: w.nightMinutes, assumed: w.breakPositionAssumed,
        legalHolidayMinutes: Math.min(h.minutes, w.workMinutes), legalHolidayNightMinutes: Math.min(h.nightMinutes, h.minutes, w.workMinutes),
        // 月給者の休日労働は深夜25%の重なりまで正確に決める必要がある(時給者は休日の分だけ)
        legalHolidayAmbiguous: h.ambiguous || (h.nightAmbiguous && termAt(terms, r.workDate)?.payType === "monthly"),
      };
    });
    if (shifts.some((x) => x.assumed && x.workDate >= first)) flags.push({ code: "break_position_unknown" });
    // 休日の境をまたぐ勤務の休憩位置が不明なら、休日割増(週の通常労働にも影響)が決まらないので確定させない。前月の勤務も週の累計に使うため対象
    if (shifts.some((x) => x.legalHolidayAmbiguous)) flags.push({ code: "legal_holiday_break_unknown" });
    if (rs.rules && perEmployee) {
      const unset = unsetHolidayWeeks(shifts.filter((x) => x.workDate >= first && x.workMinutes > 0).map((x) => x.workDate), myHolidays, rs.rules.weekStartDay);
      if (unset.length > 0) flags.push({ code: "legal_holiday_unset", kinds: unset });
    }
    const legalHolidayByDate = new Map<string, number>();
    for (const x of shifts) legalHolidayByDate.set(x.workDate, (legalHolidayByDate.get(x.workDate) ?? 0) + x.legalHolidayMinutes);
    const monthDays = sumByDate(shifts.filter((x) => x.workDate >= first));
    workDays = monthDays.filter((d) => d.workMinutes > 0).length;

    if (!termEnd) {
      flags.push({ code: "pay_term_missing" });
    } else if (termEnd.payType === "monthly") {
      const m = calcMonthlyPay(terms, first, last);
      if (m) {
        baseSalary = m.amount;
        commuteAllowance = m.commuteAllowance;
        workMinutes = monthDays.reduce((s, d) => s + d.workMinutes, 0);
        nightMinutes = monthDays.reduce((s, d) => s + d.nightMinutes, 0);
        if (m.midMonthChange) flags.push({ code: "monthly_term_changed" });
        // 従業員ごとの法定休日の労働: 勤務日の適用条件にある休日労働の時給基準(月給から推定しない)×135% + 深夜の重なり25%。未設定は確定させない
        if (perEmployee && rs.rules) {
          const byDay = new Map<string, { holidayMinutes: number; holidayNightMinutes: number }>();
          for (const x of shifts) {
            if (x.workDate < first || x.legalHolidayMinutes <= 0) continue;
            const cur = byDay.get(x.workDate) ?? { holidayMinutes: 0, holidayNightMinutes: 0 };
            cur.holidayMinutes += x.legalHolidayMinutes;
            cur.holidayNightMinutes += x.legalHolidayNightMinutes;
            byDay.set(x.workDate, cur);
          }
          const hp = calcMonthlyHolidayPay([...byDay].map(([workDate, v]) => {
            const t = termAt(terms, workDate);
            return { workDate, ...v, basisCents: t?.payType === "monthly" ? t.holidayBasisCents ?? null : null };
          }), rs.rules);
          if (hp.missingBasis) flags.push({ code: "legal_holiday_monthly_basis" });
          holidayAllowance = hp.holidayAllowance;
          nightAllowance = hp.nightAllowance;
          holidayMinutes = hp.holidayMinutes;
        }
        // 固定残業代(法定時間外のみ対象)。実績額は承認済みの月次入力。未承認は0円で確定せず止める
        const input = e.overtimeInputs[0] ?? null;
        if (m.fixedOvertimeAmount > 0 && !input) flags.push({ code: "overtime_target_unset" });
        const fo = calcFixedOvertime(m.fixedOvertimeAmount, input?.amount ?? 0);
        fixedOvertimeAmount = fo.fixedAmount;
        overtimeTargetAmount = fo.targetAmount;
        fixedOvertimeExcess = fo.excess;
        fixedOvertimePay = fo.pay;
      }
    } else {
      const engineDays: EngineDay[] = [];
      let missingTerm = false;
      for (const d of sumByDate(shifts)) {
        const holidayMinutes = perEmployee ? legalHolidayByDate.get(d.workDate) ?? 0 : undefined;
        if (d.workDate < first) {
          engineDays.push({ ...d, wage: 0, lookback: true, holidayMinutes });
          continue;
        }
        const t = termAt(terms, d.workDate);
        if (!t || t.payType !== "hourly" || !t.hourlyWage) { missingTerm = true; continue; }
        engineDays.push({ ...d, wage: t.hourlyWage, holidayMinutes });
      }
      if (missingTerm) flags.push({ code: "pay_term_missing" });
      if (!rs.rules) {
        // 週の起算日・法定休日が未設定のまま割増を推定して0円で確定させない
        if (mine.length > 0) flags.push({ code: "pay_rule_missing", kinds: rs.missing });
        workMinutes = monthDays.reduce((s, d) => s + d.workMinutes, 0);
        nightMinutes = monthDays.reduce((s, d) => s + d.nightMinutes, 0);
      } else {
        const p = calcHourlyPay(engineDays, rs.rules);
        workDays = p.workDays; workMinutes = p.workMinutes; overtimeMinutes = p.overtimeMinutes; nightMinutes = p.nightMinutes;
        overtimeOver60Minutes = p.overtimeOver60Minutes; holidayMinutes = p.holidayMinutes;
        baseSalary = p.baseSalary; overtimeAllowance = p.overtimeAllowance; overtimeOver60Allowance = p.overtimeOver60Allowance;
        holidayAllowance = p.holidayAllowance; nightAllowance = p.nightAllowance;
      }
      hourlyWage = termEnd.hourlyWage ?? 0;
      if (workDays > 0) commuteAllowance = termEnd.commuteAllowance;
      payType = "hourly";
    }
    if (mine.length === 0 && payType === "hourly") flags.push({ code: "no_attendance" });
    const routes = approvedCommutes.get(e.id);
    if (termEnd && routes?.length) {
      if (termEnd.commuteAllowance > 0) flags.push({ code: "commute_allowance_conflict" });
      const total = calculateCommute(routes, shifts, first, last);
      if (total > MAX_COMMUTE_ALLOWANCE) flags.push({ code: "commute_amount_invalid" });
      commuteAllowance = total <= MAX_COMMUTE_ALLOWANCE ? total : 0;
    }

    const totalPayment = baseSalary + overtimeAllowance + holidayAllowance + nightAllowance + fixedOvertimePay + commuteAllowance;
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
    let bankProfileVersion: number | null = null;
    if (totalPayment > 0) {
      // 同法人・本人の暗号化口座を復号して、振込先としてそろっているか検証する(鍵の不備は例外で止まる)
      const bank: BankStatus = readBank(bankSources.get(e.id));
      if (bank.state === "ok") bankProfileVersion = bank.profileVersion;
      else flags.push({ code: bank.state === "missing" ? "bank_missing" : "bank_unreadable" });
    }

    lines.push({
      employeeId: e.id,
      employeeName: e.name,
      employeeNumber: e.employeeNumber,
      payType,
      workDays, workMinutes, overtimeMinutes, nightMinutes, overtimeOver60Minutes, holidayMinutes, hourlyWage,
      baseSalary, overtimeAllowance, overtimeOver60Allowance, holidayAllowance, nightAllowance,
      fixedOvertimeAmount, overtimeTargetAmount, fixedOvertimeExcess, fixedOvertimePay,
      commuteAllowance,
      totalPayment,
      ...d,
      otherDeductionLabel: ded.otherLabel,
      totalDeduction,
      netPayment: calcNetPayment(totalPayment, totalDeduction),
      bankProfileVersion,
      flags,
    });
  }
  return lines;
}

function fingerprint(lines: LineDraft[]): string {
  return createHash("sha256").update(JSON.stringify(lines)).digest("hex");
}

function lineToCreate(companyId: string, runId: string, l: LineDraft, extra: { paidBefore: number; payableDelta: number }) {
  // 前の版の行をそのまま写す場合に、旧の id / runId / companyId を持ち込まないよう、この版の値を最後に置く
  const { flags, ...rest } = l as LineDraft & { id?: string; runId?: string; companyId?: string };
  delete rest.id;
  // 新方式の版は平文の振込先(bankInfo)を持たない(前の版の行を写す場合も NULL にする。DBも拒否する)
  return { ...rest, bankInfo: null, companyId, runId, flagsJson: JSON.stringify(flags), ...extra };
}

async function latestFinalized(db: Db, companyId: string, targetMonth: string) {
  return tenantDb(db, { companyId }).payrollRuns.latestFinalized(targetMonth);
}

/** 前の確定版までに振込対象にした額(従業員別) */
function paidThrough(prev: { lines: { employeeId: string; paidBefore: number; payableDelta: number }[] } | null): Map<string, number> {
  const m = new Map<string, number>();
  for (const l of prev?.lines ?? []) m.set(l.employeeId, l.paidBefore + l.payableDelta);
  return m;
}

/** 下書きを作る/作り直す。確定済み版は変更せず、確定後の再計算は次の版(訂正版)になる */
async function computeDraftImpl(db: Db, actor: Actor, input: { targetMonth: string; payDate: string }) {
  requirePayrollAccess(actor);
  if (!MONTH_RE.test(input.targetMonth)) throw new HttpError(400, "対象年月が正しくありません");
  if (!isValidDate(input.payDate)) throw new HttpError(400, "支給日が正しくありません");
  const prev = await latestFinalized(db, actor.companyId, input.targetMonth);
  const version = (prev?.version ?? 0) + 1;
  const ruleSet = await loadRuleSet(db, actor.companyId);
  const rulesJson = JSON.stringify(ruleSet.snapshot);
  const lines = await buildLines(db, actor.companyId, input.targetMonth, ruleSet);
  const paid = paidThrough(prev);
  // 前の版で払った人が今回の計算対象から外れた場合も、差額が分かるよう行を残す
  const prevOnly = (prev?.lines ?? []).filter((p) => !lines.some((l) => l.employeeId === p.employeeId));

  try {
    const runId = await atomic(db, async (t) => {
      let run = await t.payrollRun.findUnique({ where: { companyId_targetMonth_version: { companyId: actor.companyId, targetMonth: input.targetMonth, version } } });
      if (run && run.status === "finalized") throw new HttpError(409, "この版は既に確定されています");
      // 旧方式の下書き(平文の振込先の写しを持つ)は、明細を消してから新方式(bankSnapshotVersion=1)へ切り替える。新規の版は常に新方式
      if (run) await t.payrollRunLine.deleteMany({ where: { runId: run.id } });
      if (!run) run = await t.payrollRun.create({ data: { companyId: actor.companyId, targetMonth: input.targetMonth, version, payDate: input.payDate, rulesJson, bankSnapshotVersion: 1 } });
      else await t.payrollRun.update({ where: { id: run.id }, data: { payDate: input.payDate, rulesJson, bankSnapshotVersion: 1 } });
      for (const l of lines) {
        const paidBefore = paid.get(l.employeeId) ?? 0;
        await t.payrollRunLine.create({ data: lineToCreate(actor.companyId, run.id, l, { paidBefore, payableDelta: Math.max(0, l.netPayment - paidBefore) }) });
      }
      for (const p of prevOnly) {
        const paidBefore = paid.get(p.employeeId) ?? 0;
        await t.payrollRunLine.create({
          data: lineToCreate(actor.companyId, run.id, { ...(p as unknown as LineDraft), netPayment: 0, totalPayment: 0, bankProfileVersion: null, flags: [] }, { paidBefore, payableDelta: 0 }),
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

async function getRunImpl(db: Db, actor: Actor, runId: string) {
  requirePayrollAccess(actor);
  const run = await tenantDb(db, actor).payrollRuns.getWithLines(runId);
  if (!run) throw new HttpError(404, "給与期間が見つかりません");
  // 旧方式(確定済みの既存の版)の振込先の写しは、画面・API応答では数字列をマスクする(新方式の版は常にNULL)
  const lines = run.lines.map((l) => ({ ...l, bankInfo: l.bankInfo === null ? null : maskDigitRuns(l.bankInfo), flags: JSON.parse(l.flagsJson) as Flag[] }));
  const flagged = lines.filter((l) => isBlocking(l.flags));
  return {
    id: run.id,
    targetMonth: run.targetMonth,
    version: run.version,
    status: run.status,
    payDate: run.payDate,
    finalizedAt: run.finalizedAt?.toISOString() ?? null,
    rules: JSON.parse(run.rulesJson || "{}") as Record<string, unknown>,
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

async function listRunsImpl(db: Db, actor: Actor, targetMonth: string) {
  requirePayrollAccess(actor);
  if (!MONTH_RE.test(targetMonth)) throw new HttpError(400, "対象年月が正しくありません");
  const runs = await tenantDb(db, actor).payrollRuns.list(targetMonth);
  return runs.map((r) => ({ id: r.id, version: r.version, status: r.status, payDate: r.payDate, finalizedAt: r.finalizedAt?.toISOString() ?? null, summary: summarize(r.lines) }));
}

/**
 * 給与期間の確定。要確認が残る/計算後にデータが変わった場合は確定しない。
 * 同じ版を何度確定しても、確定版は1つのまま(並行実行でも勝つのは1件)。
 *
 * 振込先: 確定の時点で、同法人・本人の暗号化口座を復号して検証し、明細ごとに暗号化スナップショットとして保存する。
 * 以後に本人が口座を変えても確定版は変わらない。口座が未登録・読み出せない・鍵が無い場合は確定しない(fail closed)。
 * 下書きの計算後に本人が口座を変えた場合も(口座の版が変わるため)確定せず、再計算を求める。
 */
async function finalizeRunImpl(db: Db, actor: Actor, input: { runId: string }) {
  requirePayrollAccess(actor);
  await lockPayrollInputs(db, actor.companyId);
  // 同じ版の同時確定を直列化する(トランザクション終了までのロック)。ロック取得後に読み直すので、負けた側は「確定済み」を見て終わる
  await serializeOn(db, `payroll-finalize:${actor.companyId}:${input.runId}`);
  const run = await tenantDb(db, actor).payrollRuns.getWithLines(input.runId);
  if (!run) throw new HttpError(404, "給与期間が見つかりません");
  if (run.status === "finalized") return { ...(await getRun(db, actor, run.id)), alreadyFinalized: true };
  // 旧方式(平文の振込先の写し)の下書きは確定させない。再計算すると新方式へ切り替わる
  if (run.bankSnapshotVersion < 1) throw new HttpError(409, "この下書きは旧方式で作られています。再計算してから確定してください");

  const lines = run.lines.map((l) => ({ ...l, flags: JSON.parse(l.flagsJson) as Flag[] }));
  if (lines.some((l) => isBlocking(l.flags))) throw new HttpError(409, "要確認の従業員がいます。解消して再計算してから確定してください");

  // 画面に出した計算結果と、いま計算し直した結果が同じことを確認する(本人の口座の版も含む)
  const fresh = await buildLines(db, actor.companyId, run.targetMonth); // 規則は最新の設定を読み直す
  const stored = lines.filter((l) => fresh.some((f) => f.employeeId === l.employeeId));
  const strip = (l: LineDraft | (typeof lines)[number]): LineDraft => Object.fromEntries(LINE_KEYS.map((k) => [k, l[k]])) as unknown as LineDraft;
  const byId = (a: LineDraft, b: LineDraft) => a.employeeId.localeCompare(b.employeeId);
  if (fingerprint(stored.map(strip).sort(byId)) !== fingerprint(fresh.map(strip).sort(byId))) {
    throw new HttpError(409, "計算後にデータが更新されました。再計算してから確定してください");
  }

  // 振込先を、確定の時点の本人の暗号化口座から明細ごとに暗号化する(すべて用意できてから書き込む)
  const payable = lines.filter((l) => l.bankProfileVersion !== null);
  const banks = await resolveBanks(db, actor.companyId, payable.map((l) => l.employeeId));
  const sealed = payable.map((l) => {
    const b = banks.get(l.employeeId);
    if (!b || b.state !== "ok" || b.profileVersion !== l.bankProfileVersion) throw new HttpError(409, "計算後に本人の振込口座が更新されました。再計算してから確定してください");
    return { line: l, profileVersion: b.profileVersion, ...sealBank(b.bank, { companyId: actor.companyId, employeeId: l.employeeId, runLineId: l.id }) };
  });

  const won = await atomic(db, async (t) => {
    for (const x of sealed) {
      await t.payrollLineBankSnapshot.create({
        data: {
          companyId: actor.companyId, runId: run.id, runLineId: x.line.id, employeeId: x.line.employeeId,
          encryptedPayload: x.encryptedPayload, keyVersion: x.keyVersion, sourceProfileVersion: x.profileVersion,
        },
      });
    }
    return t.payrollRun.updateMany({
      where: { id: run.id, status: "draft" },
      data: { status: "finalized", finalizedAt: new Date(), finalizedById: actor.userId },
    });
  });
  // 監査ログには件数だけ(口座・氏名は入れない)
  if (won.count === 1) {
    await auditLog(db, actor, "payroll_finalize", "PayrollRun", run.id, `month=${run.targetMonth} version=${run.version} bankSnapshots=${sealed.length}`);
    // 給与明細の公開通知。従業員ごとに本人にだけ送る(金額・他人の情報は書かない)。確定と同じトランザクション・一意キー = 給与期間
    await notify(db, payslipPublished({ targetMonth: run.targetMonth, version: run.version }), `payslip_published:${run.id}`, await userIdsOfEmployees(db, actor.companyId, lines.map((l) => l.employeeId)));
  }
  return { ...(await getRun(db, actor, run.id)), alreadyFinalized: won.count !== 1 };
}

// ---------------- 従業員本人の明細 ----------------

async function listMyPayslipsImpl(db: Db, actor: Actor) {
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

/** 確定版と同じ時給計算を使う読み取り専用の試算。口座・台帳・給与ランには書き込まない。 */
async function employeePayPreview(db: Db, companyId: string, employeeId: string, month: string, now: Date): Promise<PayPreview> {
  const unavailable = (reason: string) => ({ status: "unavailable" as const, month, reason });
  const repo = tenantDb(db, { companyId });
  const finalized = await repo.payrollRunLines.latestFinalizedForEmployee(employeeId, month);
  if (finalized) return { status: "finalized", month, net: finalized.netPayment, payable: finalized.payableDelta, ...finalized.run };

  const employee = await repo.employees.forPayPreview(employeeId, month);
  if (!employee) return unavailable("対象の給与情報がありません。");
  const { first, last } = monthRange(month);
  const lastTerm = termAt(employee.payTerms, last);
  if (!lastTerm) return unavailable("給与条件を確認中です。");
  if (lastTerm.payType !== "hourly") return unavailable("月給の支給額は給与の確定後に表示します。");
  const { rules } = await loadRuleSetIn(db, companyId);
  if (!rules) return unavailable("週の起算日や法定休日の設定を確認中です。");

  const from = lookbackStart(first, rules.weekStartDay);
  const evidence = collectWork(await readWorkEvidence(db, companyId, [employeeId], from, last));
  if (evidence.excludedDays.size > 0) return unavailable("打刻漏れや勤怠の確認待ちがあります。");
  const shifts = await findEmployeePublishedShifts(db, companyId, employeeId, { from, to: last });
  const perEmployee = rules.holidayRule === "employee";
  const designated = new Set(perEmployee
    ? (await db.employeeLegalHoliday.findMany({ where: { companyId, employeeId, date: { gte: from, lte: addDays(last, 7) } }, select: { date: true } })).map((h) => h.date)
    : []);
  const projected = previewWork(evidence.work, shifts, now, designated);
  if (!projected.ok) return unavailable(projected.reason);
  if (perEmployee && unsetHolidayWeeks(projected.work.filter((s) => s.workDate >= first && s.workMinutes > 0).map((s) => s.workDate), designated, rules.weekStartDay).length > 0) {
    return unavailable("法定休日の指定を確認中です。");
  }
  const actualMinutes = projected.work.filter((s) => !s.scheduled && s.workDate >= first).reduce((sum, s) => sum + s.workMinutes, 0);
  const futureMinutes = projected.work.filter((s) => s.scheduled && s.workDate >= first).reduce((sum, s) => sum + s.workMinutes, 0);
  if (actualMinutes + futureMinutes === 0) return unavailable("当月の実績または確定シフトが集まると表示します。");

  const days: EngineDay[] = [];
  for (const day of sumByDate(projected.work)) {
    const holidayMinutes = perEmployee ? projected.work.filter((s) => s.workDate === day.workDate).reduce((sum, s) => sum + s.holidayMinutes, 0) : undefined;
    if (day.workDate < first) {
      days.push({ ...day, wage: 0, lookback: true, holidayMinutes });
      continue;
    }
    const term = termAt(employee.payTerms, day.workDate);
    if (!term || term.payType !== "hourly" || !term.hourlyWage) return unavailable("一部の勤務日の時給を確認中です。");
    days.push({ ...day, wage: term.hourlyWage, holidayMinutes });
  }
  const calculated = calcHourlyPay(days, rules);
  const routes = (await loadApprovedCommutes(db, companyId, [employeeId], last)).get(employeeId);
  if (routes?.length && lastTerm.commuteAllowance > 0) return unavailable("通勤手当の設定を給与担当が確認中です。");
  const commute = routes?.length ? calculateCommute(routes, evidence.work.filter((s) => s.confirmed).map((s) => ({
    storeId: s.storeId, workDate: s.workDate, workMinutes: workBreakdown(s).workMinutes,
  })), first, last) : lastTerm.commuteAllowance;
  if (commute > MAX_COMMUTE_ALLOWANCE) return unavailable("通勤手当の金額を給与担当が確認中です。");
  const gross = calculated.baseSalary + calculated.overtimeAllowance + calculated.holidayAllowance + calculated.nightAllowance + commute;
  const deductions = resolveDeductions(employee, employee.deductionDecisions);
  const deduction = Object.values(deductions.values).reduce((sum, amount) => sum + amount, 0);
  const net = deductions.unset.length === 0 && deduction <= gross ? calcNetPayment(gross, deduction) : null;
  const method = lastTerm.previewPaymentMethod;
  return { status: "estimate", month, gross, net, method: method === "transfer" || method === "cash" ? method : null, actualMinutes, futureMinutes };
}

async function getMyPayPreviewImpl(db: Db, actor: Actor) {
  const employeeId = requireEmployeeId(actor);
  const now = new Date();
  return employeePayPreview(db, actor.companyId, employeeId, jstDateOf(now).slice(0, 7), now);
}

async function getPayrollPayPreviewImpl(db: Db, actor: Actor, input: { employeeId: string; month: string }) {
  requirePayrollAccess(actor);
  if (!MONTH_RE.test(input.month)) throw new HttpError(400, "対象年月が正しくありません");
  await companyEmployee(db, actor, input.employeeId);
  return employeePayPreview(db, actor.companyId, input.employeeId, input.month, new Date());
}

// 公開入口: 呼び出し元の接続(ルート接続でもトランザクションでも)を、Actorの検証済み法人コンテキストで実行する
export const setPayTerm = scoped(setPayTermImpl);
export const getPayRules = scoped(getPayRulesImpl);
export const setPayRule = scoped(setPayRuleImpl);
export const setHoliday = scoped(setHolidayImpl);
export const setOvertimeInput = scoped(setOvertimeInputImpl);
export const setDeduction = scoped(setDeductionImpl);
export const listDeductionSetup = scoped(listDeductionSetupImpl);
export const computeDraft = scoped(computeDraftImpl);
export const getRun = scoped(getRunImpl);
export const listRuns = scoped(listRunsImpl);
export const finalizeRun = scoped(finalizeRunImpl);
export const listMyPayslips = scoped(listMyPayslipsImpl);
export const getMyPayPreview = scoped(getMyPayPreviewImpl);
export const getPayrollPayPreview = scoped(getPayrollPayPreviewImpl);
