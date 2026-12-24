// @vitest-environment jsdom
/** 料金画面の申込み・契約管理の表示(状態APIは差し替え) */
import { describe, it, expect, afterEach, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { PlanActions } from "@/app/(public)/pricing/plan-actions";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function show(status: { status: string; complimentary: boolean }) {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ plan: null, currentPeriodEnd: null, cancelAtPeriodEnd: false, inGrace: false, ...status })));
  render(createElement(PlanActions, { accepting: true }));
  await screen.findByText(status.complimentary ? "無償利用" : /契約の状態/);
  return screen.queryAllByRole("button").map((b) => b.textContent);
}

describe("PlanActions", () => {
  it("無償利用: 申込みも契約管理も出さない", async () => {
    expect(await show({ status: "none", complimentary: true })).toEqual([]);
    expect(screen.queryByText(/契約の状態|未契約/)).toBeNull();
  });

  it("無償利用でも有料契約が残っていれば、状態と解約の導線を出す(申込みは出さない)", async () => {
    expect(await show({ status: "active", complimentary: true })).toEqual(["契約の管理(変更・解約・お支払い方法)"]);
    expect(screen.getByText(/有料契約が残っています/)).toBeTruthy();
    expect(screen.getByText("ご契約中")).toBeTruthy();
  });

  it("通常の未契約は従来どおり申込みを出す", async () => {
    expect(await show({ status: "none", complimentary: false })).toHaveLength(2);
  });
});
