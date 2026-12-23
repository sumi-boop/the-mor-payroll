/** 画面表示用の要確認ラベル(サーバーの FLAG_DEFS と対応) */
export const FLAG_LABELS: Record<string, string> = {
  pay_term_missing: "給与条件が未設定",
  monthly_term_changed: "月の途中で月給が変更",
  attendance_unclosed: "店長未締めの打刻あり",
  deduction_unset: "控除が未設定",
  deduction_exceeds_payment: "控除が総支給額を超過",
  bank_missing: "本人の振込口座が未登録(本人情報で登録が必要)",
  bank_unreadable: "本人の振込口座を読み出せません",
  no_attendance: "承認済み勤怠なし",
  commute_allowance_conflict: "給与条件の従来の通勤手当を0円にして再計算",
  commute_amount_invalid: "通勤手当の合計額を確認",
  pay_rule_missing: "給与計算ルールが未設定",
  overtime_target_unset: "固定残業代の時間外実績額が未承認",
  legal_holiday_unset: "法定休日が未指定の週あり(シフト表で指定)",
  legal_holiday_break_unknown: "法定休日をまたぐ勤務の休憩位置が不明(勤怠を修正)",
  legal_holiday_monthly_basis: "月給者の法定休日労働(給与条件に休日労働の時給基準が未設定)",
  break_position_unknown: "休憩の時間帯が不明(通常時間帯から控除)",
};
