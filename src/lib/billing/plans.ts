/** 契約プラン。Price ID との対応は環境変数(config.ts)で固定し、利用者の入力・Stripeのmetadataからは決めない */
export const PLANS = ["STANDARD", "PRO"] as const;
export type Plan = (typeof PLANS)[number];

export const PLAN_LABEL: Record<Plan, string> = { STANDARD: "スタンダード", PRO: "プロ" };

/** Price ID からプランを引く。対応表に無いPrice IDは null(権限なし) */
export function planForPrice(priceId: string | null | undefined, prices: Readonly<Record<Plan, string | null>>): Plan | null {
  if (!priceId) return null;
  for (const p of PLANS) if (prices[p] !== null && prices[p] === priceId) return p;
  return null;
}
