import { DAY_MINUTES, toMinutes } from "./staffing";

export type PreferenceHours = { mode: "within" | "fixed"; open: string; close: string };

export function preferenceHoursLabel(hours: PreferenceHours) {
  return `${hours.open}〜${hours.close < hours.open ? "翌" : ""}${hours.close}`;
}

export function preferenceHoursFromStore(store: {
  preferenceHoursMode: string | null;
  preferenceHoursOpen: string | null;
  preferenceHoursClose: string | null;
}): PreferenceHours | null {
  const { preferenceHoursMode: mode, preferenceHoursOpen: open, preferenceHoursClose: close } = store;
  return (mode === "within" || mode === "fixed") && open && close ? { mode, open, close } : null;
}

export function preferenceHoursError(hours: PreferenceHours | null, startTime: string, endTime: string) {
  if (!hours) return null;
  const label = preferenceHoursLabel(hours);
  if (hours.mode === "fixed") {
    return startTime === hours.open && endTime === hours.close ? null : `この店舗の勤務希望は ${label} に固定されています`;
  }

  const open = toMinutes(hours.open);
  const close = toMinutes(hours.close);
  const start = toMinutes(startTime);
  const end = toMinutes(endTime);
  if (start !== end) {
    const endAt = end < start ? end + DAY_MINUTES : end;
    if (close > open) {
      if (start >= open && endAt <= close) return null;
    } else {
      // 日またぎ営業では、前日から続く深夜帯を当日の早朝勤務として選べる。
      if ((start >= open && endAt <= close + DAY_MINUTES) || endAt <= close) return null;
    }
  }
  return `この店舗の勤務希望は営業時間 ${label} の範囲で入力してください`;
}
