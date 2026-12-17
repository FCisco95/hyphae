import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { namesTicker, RubricSchema } from "./rubric.js";

const load = (file: string) =>
  RubricSchema.parse(
    JSON.parse(readFileSync(new URL(`../../../docs/rubrics/${file}`, import.meta.url), "utf8")),
  );

describe("rubric", () => {
  it("every published or candidate MYCEL rubric parses", () => {
    for (const v of ["1.0.0", "1.1.0", "1.2.0", "1.3.0", "1.4.0"]) {
      const rubric = load(`mycel-${v}.json`);
      expect(rubric.version).toBe(v);
      expect(rubric.timing).toEqual({ fullUntil: 360, zeroAt: 2880 });
      expect(rubric.criteria.map((c) => c.key)).toEqual([
        "context_fit",
        "own_voice",
        "value_angle",
      ]);
      expect(rubric.criteria.reduce((s, c) => s + c.weight, 0)).toBeCloseTo(1);
    }
  });

  it("1.1.0 scopes the never list to a specific coin and allows general market talk", () => {
    const g = load("mycel-1.1.0.json").guidelines;
    expect(g).toMatch(/about MYCEL or any specific coin/);
    expect(g).toMatch(/General market talk is opinion, not a breach/);
  });

  it("1.2.0 opens context fit to on-theme takes", () => {
    const r = load("mycel-1.2.0.json");
    expect(r.criteria.find((c) => c.key === "context_fit")?.description).toMatch(/theme/);
    expect(r.guidelines).toMatch(/A real take on the post/);
  });

  it("only 1.4.0 takes daily posts, with Cisco's numbers, the ticker and the 10% cap", () => {
    for (const v of ["1.0.0", "1.1.0", "1.2.0", "1.3.0"]) {
      const r = load(`mycel-${v}.json`);
      expect(r.dailyPost).toBeUndefined();
      expect(r.memberCapBps).toBeUndefined();
      expect(r.ticker).toBeUndefined();
    }
    const r = load("mycel-1.4.0.json");
    expect(r.ticker).toBe("MYCEL");
    expect(r.memberCapBps).toBe(1_000);
    expect(r.dailyPost).toEqual({
      reachBaseImpressions: 100,
      reachBpsPerTenfold: 10_000,
      reachMaxBps: 30_000,
      scoreAfterMinutes: 1_440,
      closeMarginMinutes: 120,
    });
  });

  it("1.4.0 states each daily-post rule in its public text", () => {
    const r = load("mycel-1.4.0.json");
    const g = r.guidelines;
    // Real work, original words, the ticker.
    expect(g).toMatch(/what you did or tested for it this week, why you joined/);
    expect(g).toMatch(/a copy of another post or of your own earlier one; AI spam/);
    expect(g).toMatch(
      /Name the coin's ticker as a cashtag \(\$MYCEL\); a daily post without it earns zero/,
    );
    // Price hype is zero, even reasoned.
    expect(g).toMatch(
      /any price hype or push to buy, whatever else the post says \("100x", "moon"/,
    );
    expect(g).toMatch(
      /In a daily post, any price target or push to buy is never credited, even with reasoning/,
    );
    // Sentiment-neutral, said in public.
    expect(g).toMatch(
      /good or bad, is equally welcome: honest, specific criticism scores the same as praise/,
    );
    // Reach: diminishing, capped, never a penalty, never seen by the grader.
    expect(g).toMatch(/never seen by the grader/);
    expect(g).toMatch(/100 times the views is never 100 times the pay/);
    expect(g).toMatch(/No view count means no bonus, never a penalty/);
    // The cap and the shared pot.
    expect(g).toMatch(
      /No member takes more than 10% of a week's contributor pay; anything above that stays in the pot/,
    );
    // No disclosure tag, no strikes (never built), and an AI draft is capped, not zeroed.
    expect(g).toMatch(/No disclosure tag is required or checked/);
    // The inherited transparency rule asks for a disclosure in replies and quotes only.
    expect(g).toMatch(
      /In replies and quotes, a reward relationship must be disclosed clearly where applicable \(a daily post needs no disclosure tag\)/,
    );
    expect(g).not.toMatch(/\. A reward relationship must be disclosed/);
    // AI spam is a zero and is told apart from an AI-assisted draft of real work, which is capped.
    expect(g).toMatch(/AI spam \(generic machine-written text with nothing of your own/);
    expect(g).not.toMatch(/Strikes/);
    expect(g).toMatch(/capped at 79, or at 40 when obvious/);
    // Replies keep 1.3.0's price rule; the criteria keep their keys and weights.
    expect(g).toMatch(/In replies and quotes, price discussion is allowed/);
    expect(r.criteria.find((c) => c.key === "context_fit")?.label).toBe(
      "Specific to the post or the coin",
    );
  });

  it("refuses a rubric that bends the daily-post numbers or the cap", () => {
    const r = load("mycel-1.4.0.json");
    const bent = (over: object) => RubricSchema.safeParse({ ...r, ...over }).success;
    expect(bent({})).toBe(true);
    expect(bent({ memberCapBps: 2_500 })).toBe(false);
    expect(bent({ dailyPost: { ...r.dailyPost, reachMaxBps: 1_000_000 } })).toBe(false);
    expect(bent({ dailyPost: { ...r.dailyPost, extra: 1 } })).toBe(false);
    expect(bent({ ticker: "$MYCEL" })).toBe(false);
    expect(bent({ ticker: "mycel" })).toBe(false);
  });

  it("finds the ticker only as a whole cashtag, any case", () => {
    for (const text of ["$MYCEL is shipping", "gm ($mycel)", "built on $Mycel.", "x\n$MYCEL"])
      expect(namesTicker(text, "MYCEL"), text).toBe(true);
    for (const text of [
      "MYCEL is shipping",
      "$MYCELX",
      "$MYCEL_2",
      "a$MYCEL",
      "$ MYCEL",
      "$$MYCEL",
    ])
      expect(namesTicker(text, "MYCEL"), text).toBe(false);
  });

  it("rejects a malformed rubric", () => {
    expect(RubricSchema.safeParse({ version: "1" }).success).toBe(false);
  });
});
