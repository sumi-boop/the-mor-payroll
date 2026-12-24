import { describe, expect, it } from "vitest";
import { moveItem, orderByStaffIds } from "./staffOrder";

const order = (items: string[], saved: unknown) => orderByStaffIds(items, saved, (id) => id);

describe("スタッフの表示順", () => {
  it("未設定は元の順、保存順を適用し、追加は末尾、外れたID・不正な値は読み飛ばす", () => {
    expect(order(["a", "b", "c"], [])).toEqual(["a", "b", "c"]);
    expect(order(["a", "b", "c"], null)).toEqual(["a", "b", "c"]);
    expect(order(["a", "b", "c", "d"], ["c", "gone", 1, "a", "c"])).toEqual(["c", "a", "b", "d"]);
  });

  it("行を前後へ動かせる。範囲外は変えない", () => {
    expect(moveItem(["a", "b", "c"], 0, 2)).toEqual(["b", "c", "a"]);
    expect(moveItem(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
    expect(moveItem(["a", "b", "c"], 0, -1)).toEqual(["a", "b", "c"]);
    expect(moveItem(["a", "b", "c"], 2, 3)).toEqual(["a", "b", "c"]);
  });
});
