type SubmissionWindow = {
  submitOpensAt: Date | string | null;
  submitDeadline: Date | string | null;
};

/** 開始を指定した期間は、開始時刻を含み、締切時刻からは受付を終了する。 */
export function submissionState(window: SubmissionWindow, now: number) {
  if (!window.submitOpensAt || !window.submitDeadline) return "open";
  const opensAt = new Date(window.submitOpensAt).getTime();
  const deadline = new Date(window.submitDeadline).getTime();
  if (now < opensAt) return "upcoming";
  return now < deadline ? "open" : "ended";
}

export function submissionTimeLabel(iso: string) {
  return new Date(iso).toLocaleString("ja-JP", {
    timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  });
}
