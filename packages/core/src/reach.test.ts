import { describe, expect, it } from "vitest";
import { NO_REACH_BPS, reachBps } from "./reach.js";

const RULES = {
  reachBaseImpressions: 100,
  reachBpsPerTenfold: 10_000,
  reachMaxBps: 30_000,
} as const;
const bps = (impressions: bigint | null) => reachBps(impressions, RULES);

describe("reachBps (rubric 1.4.0 numbers)", () => {
  it("gives no bonus without a snapshot and none for zero reach: never a penalty", () => {
    expect(bps(null)).toBe(NO_REACH_BPS);
    expect(bps(0n)).toBe(10_000n);
  });

  it.each([
    [1n, 10_011n],
    [100n, 11_111n],
    [900n, 20_000n],
    [1_250n, 20_388n],
    [5_000n, 24_555n],
    [9_899n, 29_998n],
    [9_900n, 30_000n],
    [10_000_000n, 30_000n],
    [10n ** 18n, 30_000n],
  ])("%s impressions earn %s bps", (impressions, expected) => {
    expect(bps(impressions)).toBe(expected);
  });

  it("is monotone and never above the cap", () => {
    let previous = 0n;
    for (let i = 0n; i <= 20_000n; i += 7n) {
      const b = bps(i);
      expect(b).toBeGreaterThanOrEqual(previous);
      expect(b).toBeLessThanOrEqual(30_000n);
      previous = b;
    }
  });

  it("pays 100 times the reach at most three times as much, never 100 times", () => {
    for (const low of [0n, 1n, 10n, 50n, 100n, 1_000n]) {
      const ratio = Number(bps(low * 100n)) / Number(bps(low));
      expect(ratio).toBeLessThanOrEqual(3);
    }
  });

  it("refuses a negative count", () => {
    expect(() => bps(-1n)).toThrow(RangeError);
  });
});
