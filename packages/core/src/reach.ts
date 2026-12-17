import type { DailyPostRules } from "./rubric.js";

// The reach bonus of a daily post (Cisco, 2026-12-17): reach counts with diminishing returns,
// 100 times the reach is a few times the pay and never 100 times, and no snapshot is no bonus,
// never a penalty. Exact integers, so every auditor gets the same basis points.
//
// x = 1 + impressions / base. Each tenfold step of x adds bpsPerTenfold, linear inside the step,
// and the result never exceeds maxBps. With the 1.4.0 numbers: 0 impressions 10000 (x1.00),
// 100 11111, 900 20000, 1,250 20388, 9,900 and more 30000 (x3.00).
export const NO_REACH_BPS = 10_000n;

export function reachBps(
  impressions: bigint | null,
  rules: Pick<DailyPostRules, "reachBaseImpressions" | "reachBpsPerTenfold" | "reachMaxBps">,
): bigint {
  if (impressions === null) return NO_REACH_BPS;
  if (typeof impressions !== "bigint" || impressions < 0n) {
    throw new RangeError("reach: impressions must be a non-negative bigint");
  }
  const base = BigInt(rules.reachBaseImpressions);
  const step = BigInt(rules.reachBpsPerTenfold);
  const max = BigInt(rules.reachMaxBps);
  const x = base + impressions;
  let floor = base;
  let tenfolds = 0n;
  let bonus = 0n;
  while (x >= floor * 10n) {
    floor *= 10n;
    tenfolds += 1n;
    bonus = step * tenfolds;
    // Past the cap no further step matters; this also bounds the loop.
    if (NO_REACH_BPS + bonus >= max) return max;
  }
  bonus += (step * (x - floor)) / (9n * floor);
  const total = NO_REACH_BPS + bonus;
  return total < max ? total : max;
}
