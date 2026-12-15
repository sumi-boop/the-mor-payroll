import { describe, expect, it } from "vitest";
import { isValidTargetMonth } from "./targetMonth";

describe("isValidTargetMonth", () => {
  it.each(["2026-01", "2026-12", "1999-07"])("正しい対象年月 %s を受け付ける", (value) => {
    expect(isValidTargetMonth(value)).toBe(true);
  });

  it.each([undefined, null, "", "2026-00", "2026-13", "2026-1", "invalid", "2026-12-01"])(
    "不正な対象年月 %s を拒否する",
    (value) => {
      expect(isValidTargetMonth(value)).toBe(false);
    }
  );
});
