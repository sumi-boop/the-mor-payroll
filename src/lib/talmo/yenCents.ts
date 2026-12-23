/**
 * 円の小数(例 "1234.56")と、1/100円の整数(123456)の相互変換。浮動小数を通さず文字列で行うので、
 * 1234.57 のような値も誤差なく保存できる。上限は payEngine.MAX_HOLIDAY_BASIS_CENTS(100万円)。
 */
const YEN_DECIMAL = /^(\d{1,7})(?:\.(\d{1,2}))?$/;

/** 空文字は null(未設定)。形式が不正・0・上限超えは undefined(入力エラー) */
export function parseYenToCents(text: string, maxCents = 100_000_000): number | null | undefined {
  const t = text.trim();
  if (t === "") return null;
  const m = YEN_DECIMAL.exec(t);
  if (!m) return undefined;
  const cents = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
  return cents >= 1 && cents <= maxCents ? cents : undefined;
}

/** 1/100円の整数を、画面に出す円の小数にする。端数がなければ整数の円 */
export function centsToYenText(cents: number | null | undefined): string {
  if (cents == null) return "";
  const whole = Math.trunc(cents / 100);
  const frac = String(cents % 100).padStart(2, "0");
  return frac === "00" ? String(whole) : `${whole}.${frac}`;
}
