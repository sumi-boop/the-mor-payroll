/**
 * 期間を意識させない運用(shiftBuckets.ts)の純粋な規則: 日付からの期間の決め方・暦月の切り詰め・旧データの重なり。DBは使わない。
 */
import { describe, expect, it } from "vitest";
import { bucketRange, isShiftDate, monthEnd, monthStart, overlaps, pickPeriod, periodsContaining } from "@/lib/talmo/shiftBuckets";
import { canMoveBlock, monthAnchor, publishedOn, PREF_MAX_DATE, PREF_MIN_DATE } from "@/lib/talmo/preferenceDraft";

const p = (id: string, startDate: string, endDate: string) => ({ id, startDate, endDate });

describe("暦月の範囲", () => {
  it("月初・月末(うるう年・年末を含む)", () => {
    expect([monthStart("2027-02-17"), monthEnd("2027-02-17")]).toEqual(["2027-02-01", "2027-02-28"]);
    expect(monthEnd("2028-02-01")).toBe("2028-02-29");
    expect(monthEnd("2026-12-31")).toBe("2026-12-31");
  });

  it("受け付ける日付は 0100-01-01〜9998-12-31(技術上の範囲)の実在する日だけ", () => {
    for (const ok of ["0100-01-01", "1999-12-31", "2026-12-24", "2100-01-01", "9998-12-31", "2027-02-28"]) expect(isShiftDate(ok), ok).toBe(true);
    for (const bad of ["0099-12-31", "9999-01-01", "2027-02-29", "2027-13-01", "2027-1-1", ""]) expect(isShiftDate(bad), bad).toBe(false);
  });
});

describe("日付に使う期間(含む期間がある場合)", () => {
  it("含む期間があれば、その範囲をそのまま使う(新しい範囲は作らない)", () => {
    expect(bucketRange("2026-12-20", [p("a", "2026-12-16", "2027-01-15")])).toEqual({ startDate: "2026-12-16", endDate: "2027-01-15" });
  });

  it("旧データで重なる日は、開始日が新しい期間を使う。その人の希望が既にある期間があればそれを優先する", () => {
    const periods = [p("old", "2026-12-01", "2026-12-20"), p("new", "2026-12-10", "2026-12-31"), p("same", "2026-12-10", "2026-12-25")];
    expect(periodsContaining(periods, "2026-12-15").map((x) => x.id)).toEqual(["new", "same", "old"]); // 開始日が新しい順、同じならID順
    expect(pickPeriod(periods, "2026-12-15")?.id).toBe("new");
    expect(pickPeriod(periods, "2026-12-15", new Set(["old"]))?.id).toBe("old");
    expect(pickPeriod(periods, "2026-12-05")?.id).toBe("old");
    expect(pickPeriod(periods, "2027-01-05")).toBeUndefined();
  });
});

describe("含む期間が無い日の新しい範囲: 暦月を、既存の期間と重ならない最大の隙間に切り詰める", () => {
  it("期間が1つも無ければ暦月そのまま", () => {
    expect(bucketRange("2027-02-10", [])).toEqual({ startDate: "2027-02-01", endDate: "2027-02-28" });
  });

  it("旧データの期間が月の途中から始まる(後ろが埋まっている)なら、その前日まで", () => {
    expect(bucketRange("2027-05-05", [p("legacy", "2027-05-10", "2027-06-08")])).toEqual({ startDate: "2027-05-01", endDate: "2027-05-09" });
  });

  it("旧データの期間が月の途中で終わる(前が埋まっている)なら、その翌日から", () => {
    expect(bucketRange("2027-06-20", [p("legacy", "2027-05-10", "2027-06-08")])).toEqual({ startDate: "2027-06-09", endDate: "2027-06-30" });
  });

  it("前後の期間に挟まれた隙間(月をまたぐ旧データを含む)", () => {
    expect(bucketRange("2027-08-10", [p("a", "2027-08-01", "2027-08-05"), p("b", "2027-08-20", "2027-08-31")])).toEqual({ startDate: "2027-08-06", endDate: "2027-08-19" });
    expect(bucketRange("2027-01-05", [p("dec", "2026-12-16", "2027-01-02"), p("late", "2027-01-20", "2027-02-10")])).toEqual({ startDate: "2027-01-03", endDate: "2027-01-19" });
  });

  it("作られる範囲は、既存のどの期間とも重ならず、日付を含み、開始日が既存の期間と重複しない", () => {
    const existing = [p("a", "2027-03-03", "2027-03-09"), p("b", "2027-03-15", "2027-04-04"), p("c", "2027-02-20", "2027-03-01")];
    for (const date of ["2027-03-02", "2027-03-10", "2027-03-14", "2027-04-05", "2027-04-30", "2027-02-10"]) {
      const range = bucketRange(date, existing);
      expect(range.startDate <= date && date <= range.endDate, date).toBe(true);
      for (const e of existing) expect(overlaps(range, e), `${date} と ${e.id}`).toBe(false);
      expect(existing.some((e) => e.startDate === range.startDate)).toBe(false);
      expect(range.startDate.slice(0, 7) === range.endDate.slice(0, 7)).toBe(true); // 暦月を超えない(31日以内)
    }
  });
});

describe("提出画面の日付の範囲", () => {
  it("月の直接指定は範囲内の YYYY-MM だけ受け付け、前後の移動は範囲の端でだけ止まる", () => {
    expect(monthAnchor("2027-02")).toBe("2027-02-01");
    for (const bad of ["0099-12", "9999-01", "2027-13", "2027-2", "", "abc"]) expect(monthAnchor(bad), bad).toBeNull();
    expect(canMoveBlock({ start: "2026-12-01", end: "2026-12-31" }, -1)).toBe(true); // 過去へも、未来へも動ける
    expect(canMoveBlock({ start: "2026-12-01", end: "2026-12-31" }, 1)).toBe(true);
    expect(canMoveBlock({ start: PREF_MIN_DATE, end: "0100-01-31" }, -1)).toBe(false);
    expect(canMoveBlock({ start: "9998-12-01", end: PREF_MAX_DATE }, 1)).toBe(false);
  });

  it("公開済みの案内: その日を含む期間のうち開始日が新しいものが公開済みのときだけ", () => {
    const cover = [
      { storeId: "s1", startDate: "2026-12-01", endDate: "2026-12-31", status: "published" },
      { storeId: "s1", startDate: "2026-12-10", endDate: "2026-12-20", status: "draft" },
      { storeId: "s2", startDate: "2026-12-01", endDate: "2026-12-31", status: "draft" },
    ];
    expect(publishedOn(cover, "s1", "2026-12-05")).toBe(true);
    expect(publishedOn(cover, "s1", "2026-12-15")).toBe(false); // 開始日が新しい期間は下書き
    expect(publishedOn(cover, "s2", "2026-12-05")).toBe(false);
    expect(publishedOn(cover, "s1", "2027-01-05")).toBe(false); // 期間が無い日は公開済みではない
  });
});
