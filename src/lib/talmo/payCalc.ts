/**
 * 給与の純粋計算(DB非依存)のうち、適用日・月給・控除。
 * - 時給者の賃金・割増の計算は payEngine.ts(原本T01〜T06)
 * - 月給者: 月給固定。月の途中で月給が変わる場合は自動計算せず要確認。固定残業代は payEngine.calcFixedOvertime
 * - 控除: 未設定 / 確認済み0円 / 適用なし を区別する
 */
export type PayTermLike = {
  effectiveFrom: string;
  payType: string;
  hourlyWage: number | null;
  monthlyAmount: number | null;
  commuteAllowance: number;
  /** 月給者の固定残業代(法定時間外のみ対象)。0=設定なし */
  fixedOvertimeAmount?: number;
};

/** date時点で適用される条件(effectiveFrom <= date のうち最新) */
export function termAt<T extends { effectiveFrom: string }>(terms: T[], date: string): T | null {
  let best: T | null = null;
  for (const t of terms) {
    if (t.effectiveFrom <= date && (!best || t.effectiveFrom > best.effectiveFrom)) best = t;
  }
  return best;
}

export type MonthlyPay = { amount: number; commuteAllowance: number; fixedOvertimeAmount: number; midMonthChange: boolean } | null;

/** 月給者の月額。月の末日時点の条件を採用し、月内に適用条件が複数あれば midMonthChange を立てる */
export function calcMonthlyPay(terms: PayTermLike[], first: string, last: string): MonthlyPay {
  const atEnd = termAt(terms, last);
  if (!atEnd || atEnd.payType !== "monthly" || atEnd.monthlyAmount == null) return null;
  const atStart = termAt(terms, first);
  const changed = terms.some((t) => t.effectiveFrom > first && t.effectiveFrom <= last);
  return {
    amount: atEnd.monthlyAmount,
    commuteAllowance: atEnd.commuteAllowance,
    fixedOvertimeAmount: atEnd.fixedOvertimeAmount ?? 0,
    midMonthChange: changed || (atStart != null && atStart.effectiveFrom !== atEnd.effectiveFrom),
  };
}

// ---------------- 控除 ----------------

export const DEDUCTION_KINDS = [
  "health",
  "care",
  "pension",
  "employment",
  "incomeTax",
  "residentTax",
  "other",
] as const;
export type DeductionKind = (typeof DEDUCTION_KINDS)[number];

export const DEDUCTION_LABELS: Record<DeductionKind, string> = {
  health: "健康保険料",
  care: "介護保険料",
  pension: "厚生年金保険料",
  employment: "雇用保険料",
  incomeTax: "所得税",
  residentTax: "住民税",
  other: "その他控除",
};

export type DeductionState = "amount" | "confirmed_zero" | "not_applicable";
export type DeductionStatus = DeductionState | "unset" | "not_required";

export type EnrollmentLike = {
  socialInsurance: boolean;
  careInsurance: boolean;
  employmentInsurance: boolean;
};

/** 加入状況から、承認(金額/確認済み0円/適用なし)が必須の控除区分を求める */
export function requiredDeductionKinds(e: EnrollmentLike): DeductionKind[] {
  const kinds: DeductionKind[] = [];
  if (e.socialInsurance) kinds.push("health", "pension");
  if (e.socialInsurance && e.careInsurance) kinds.push("care");
  if (e.employmentInsurance) kinds.push("employment");
  kinds.push("incomeTax", "residentTax");
  return kinds;
}

export type DeductionDecisionLike = { kind: string; state: string; amount: number; label?: string | null };

export type ResolvedDeductions = {
  values: Record<DeductionKind, number>;
  status: Record<DeductionKind, DeductionStatus>;
  unset: DeductionKind[];
  otherLabel: string | null;
};

export function resolveDeductions(e: EnrollmentLike, decisions: DeductionDecisionLike[]): ResolvedDeductions {
  const required = new Set(requiredDeductionKinds(e));
  const values = {} as Record<DeductionKind, number>;
  const status = {} as Record<DeductionKind, DeductionStatus>;
  const unset: DeductionKind[] = [];
  let otherLabel: string | null = null;
  for (const kind of DEDUCTION_KINDS) {
    const d = decisions.find((x) => x.kind === kind);
    if (!d) {
      values[kind] = 0;
      if (required.has(kind)) {
        status[kind] = "unset";
        unset.push(kind);
      } else {
        status[kind] = "not_required";
      }
      continue;
    }
    if (d.state === "amount") {
      values[kind] = d.amount;
      status[kind] = "amount";
      if (kind === "other") otherLabel = d.label ?? null;
    } else if (d.state === "confirmed_zero" || d.state === "not_applicable") {
      values[kind] = 0;
      status[kind] = d.state;
    } else {
      values[kind] = 0;
      status[kind] = "unset";
      unset.push(kind);
    }
  }
  return { values, status, unset, otherLabel };
}
