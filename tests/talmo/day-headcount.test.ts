import { describe, it, expect } from "vitest";
import { dayHeadcount } from "@/lib/talmo/shiftVisibility";

const D = "2026-12-20";
const stores = [
  { id: "A", visibility: "counts_only" as const },
  { id: "B", visibility: "team_names" as const },
  { id: "C", visibility: "own_only" as const },
];
const data = {
  mine: [
    { date: D, storeId: "A" },
    { date: D, storeId: "B" },
    { date: D, storeId: "B" }, // 同店・同日の複数枠でも本人は1人
    { date: D, storeId: "C" },
  ],
  counts: [{ date: D, storeId: "A", count: 3 }],
  team: [
    { date: D, storeId: "B" },
    { date: D, storeId: "B" },
  ],
};

describe("dayHeadcount(日セルの出勤人数)", () => {
  it("counts_only+team_names の混在は店舗ごとに合計する(own_onlyは含めない)", () => {
    expect(dayHeadcount(D, stores, data)).toBe(3 + (2 + 1));
  });
  it("店舗絞り込みでもその店舗だけで正しい", () => {
    expect(dayHeadcount(D, stores, data, "A")).toBe(3);
    expect(dayHeadcount(D, stores, data, "B")).toBe(3);
    expect(dayHeadcount(D, stores, data, "C")).toBe(0);
  });
  it("他の日・データなしは0。team_namesで他人がいなくても自分は1人", () => {
    expect(dayHeadcount("2026-12-21", stores, data)).toBe(0);
    expect(dayHeadcount(D, [stores[1]], { mine: data.mine, counts: [], team: [] })).toBe(1);
  });
});
