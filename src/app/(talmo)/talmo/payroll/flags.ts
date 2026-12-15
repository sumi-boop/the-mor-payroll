/** 画面表示用の要確認ラベル(サーバーの FLAG_DEFS と対応) */
export const FLAG_LABELS: Record<string, string> = {
  pay_term_missing: "給与条件が未設定",
  monthly_term_changed: "月の途中で月給が変更",
  attendance_unclosed: "店長未締めの打刻あり",
  deduction_unset: "控除が未設定",
  deduction_exceeds_payment: "控除が総支給額を超過",
  bank_missing: "振込先が未登録",
  no_attendance: "承認済み勤怠なし(0円)",
};
