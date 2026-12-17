import { readFileSync } from "node:fs";
import {
  DAILY_POST_PROMPT_VERSION,
  EFFORT_CRITERIA_V1,
  promptTemplateHash,
  REWARD_PROMPT_VERSION,
  RubricSchema,
} from "@hyphae/core";
import { describe, expect, it } from "vitest";
import {
  buildRewardConfigPayload,
  configDigest,
  currentPromptPin,
  DEFAULT_REWARD_POLICY,
  earliestActivationEpoch,
  nextWindow,
  parseActivationTime,
  RewardConfigPayload,
} from "./config.js";

const rubric = RubricSchema.parse({
  version: "1.2.0",
  community: "MYCEL",
  guidelines: "Add something real to the conversation. No price promises.",
  criteria: [{ key: "context_fit", label: "Specific", weight: 1, description: "Reacts." }],
  timing: { fullUntil: 360, zeroAt: 2880 },
  stakeWeight: "none",
  minHoldUnits: "100000000000",
  proposalAcceptThreshold: 70,
});

describe("earliestActivationEpoch", () => {
  it("accepted in E11 with last activation E11 → E13", () => {
    expect(earliestActivationEpoch(11, 11)).toBe(13);
  });
  it("accepted in E12 with last activation E11 → E13", () => {
    expect(earliestActivationEpoch(12, 11)).toBe(13);
  });
  it("accepted in E13 after activation at E13 → E15", () => {
    expect(earliestActivationEpoch(13, 13)).toBe(15);
  });
  it("accepted long after the last activation → next epoch", () => {
    expect(earliestActivationEpoch(20, 11)).toBe(21);
  });
  it("accepted before epoch 1 opens (k = 0) after bootstrap → E3", () => {
    expect(earliestActivationEpoch(0, 1)).toBe(3);
  });
});

describe("nextWindow", () => {
  it("opens at the previous close and closes after the new duration", () => {
    const closesAt = new Date("2026-10-05T00:00:00.000Z");
    expect(nextWindow({ closesAt }, 14 * 86_400)).toEqual({
      opensAt: closesAt,
      closesAt: new Date("2026-10-19T00:00:00.000Z"),
    });
  });
});

describe("buildRewardConfigPayload", () => {
  it("pins the rubric, prompt, default policy and millisecond timing", () => {
    const payload = buildRewardConfigPayload(rubric);
    expect(payload).toEqual({
      version: 2,
      rubric,
      scoring: {
        promptVersion: REWARD_PROMPT_VERSION,
        promptTemplateHash: promptTemplateHash(REWARD_PROMPT_VERSION),
      },
      epoch: { durationSeconds: 604_800 },
      timing: { fullCreditUntilMs: 21_600_000, zeroCreditAtMs: 172_800_000 },
      credit: {
        floor: 60,
        aiCapMild: 79,
        aiCapStrong: 40,
        hardZeroFlags: ["guideline_breach", "spam", "off_topic"],
      },
      effort: {
        multiplierBps: 30_000,
        slotLimit: 1,
        candidatesPerSlot: 3,
        retrievalRounds: 3,
        criteria: EFFORT_CRITERIA_V1,
      },
      points: {
        unitsPerPoint: "100000000",
        rounding: "half_up_after_aggregation",
        maxWholePoints: "18446744073709551615",
      },
    });
    expect(DEFAULT_REWARD_POLICY.epoch.durationSeconds).toBe(604_800);
  });

  it("applies policy overrides", () => {
    const payload = buildRewardConfigPayload(rubric, { epoch: { durationSeconds: 14 * 86_400 } });
    expect(payload.epoch.durationSeconds).toBe(14 * 86_400);
    expect(payload.effort.multiplierBps).toBe(30_000);
  });
});

describe("RewardConfigPayload validation", () => {
  const valid = buildRewardConfigPayload(rubric);
  const reject = (patch: (p: RewardConfigPayload) => void, message: RegExp) => {
    const p = structuredClone(valid);
    patch(p);
    const result = RewardConfigPayload.safeParse(p);
    expect(result.success).toBe(false);
    if (!result.success)
      expect(result.error.issues.map((i) => i.message).join("\n")).toMatch(message);
  };

  it("accepts the built payload", () => {
    expect(RewardConfigPayload.parse(valid)).toEqual(valid);
  });
  it("rejects a credit floor other than 60", () => {
    reject((p) => {
      (p.credit as { floor: number }).floor = 50;
    }, /60/);
  });
  it("rejects a multiplier under 10000 bps", () => {
    reject((p) => {
      p.effort.multiplierBps = 9_999;
    }, /10000/);
  });
  it("rejects a zero duration", () => {
    reject((p) => {
      p.epoch.durationSeconds = 0;
    }, />0|positive/);
  });
  it("rejects a fractional duration", () => {
    reject((p) => {
      p.epoch.durationSeconds = 0.5;
    }, /int/);
  });
  it("rejects timing milliseconds that disagree with the rubric minutes", () => {
    reject((p) => {
      p.timing.fullCreditUntilMs = 21_600_001;
    }, /rubric\.timing/);
  });
  it("rejects payload version 1", () => {
    reject((p) => {
      (p as { version: number }).version = 1;
    }, /2/);
  });
  it("rejects a prompt template hash that is not a sha256 hex digest", () => {
    reject((p) => {
      p.scoring.promptTemplateHash = "abc";
    }, /promptTemplateHash|string/);
  });
  it("rejects more than three candidates per slot or retrieval rounds", () => {
    reject((p) => {
      p.effort.candidatesPerSlot = 4;
    }, /3/);
    reject((p) => {
      p.effort.retrievalRounds = 4;
    }, /3/);
  });
  it("rejects zero credit at or before full credit", () => {
    reject((p) => {
      p.rubric.timing.zeroAt = 360;
      p.timing.zeroCreditAtMs = 21_600_000;
    }, /zeroCreditAtMs/);
  });
});

describe("daily-post configurations", () => {
  const daily = RubricSchema.parse(
    JSON.parse(
      readFileSync(new URL("../../../../docs/rubrics/mycel-1.4.0.json", import.meta.url), "utf8"),
    ),
  );
  const payload = buildRewardConfigPayload(daily, { copy: true });
  const issues = (p: unknown) => {
    const result = RewardConfigPayload.safeParse(p);
    return result.success ? "" : result.error.issues.map((i) => i.message).join("\n");
  };

  it("pins the daily-post prompt for a rubric with daily-post rules, and the current one otherwise", () => {
    expect(currentPromptPin(daily)).toEqual({
      promptVersion: DAILY_POST_PROMPT_VERSION,
      promptTemplateHash: promptTemplateHash(DAILY_POST_PROMPT_VERSION),
    });
    expect(currentPromptPin(rubric).promptVersion).toBe(REWARD_PROMPT_VERSION);
    expect(payload.scoring.promptVersion).toBe("reward-eval/4");
    expect(payload.rubric.memberCapBps).toBe(1000);
  });

  it("leaves an earlier rubric's payload byte for byte as it was", () => {
    const before = buildRewardConfigPayload(rubric, { copy: true });
    expect(before.scoring.promptVersion).toBe("reward-eval/2");
    expect(JSON.stringify(before)).not.toMatch(/dailyPost|memberCapBps|ticker/);
  });

  it("refuses daily-post rules judged by a prompt that does not know them", () => {
    for (const version of ["reward-eval/2", "reward-eval/3", "reward-jev/1"]) {
      expect(
        issues({ ...payload, scoring: { ...payload.scoring, promptVersion: version } }),
      ).toMatch(/needs a daily-post prompt/);
    }
  });

  it("refuses the daily-post prompt under a rubric without daily-post rules", () => {
    const plain = buildRewardConfigPayload(rubric, { copy: true });
    expect(issues({ ...plain, scoring: payload.scoring })).toMatch(
      /needs a rubric with daily-post/,
    );
  });

  it("refuses daily-post rules without a ticker or without the copy rule", () => {
    const { ticker: _ticker, ...noTicker } = payload.rubric;
    expect(issues({ ...payload, rubric: noTicker })).toMatch(/ticker/);
    const { copy: _copy, ...noCopy } = payload;
    expect(issues(noCopy)).toMatch(/copy rule/);
    expect(() => buildRewardConfigPayload(daily)).toThrow(/copy rule/);
  });
});

describe("configDigest", () => {
  it("is stable across key order and differs when the payload differs", () => {
    const a = buildRewardConfigPayload(rubric);
    const reordered = JSON.parse(JSON.stringify({ ...a, rubric: { ...a.rubric } }));
    expect(configDigest(reordered)).toBe(configDigest(a));
    expect(configDigest(a)).toMatch(/^[0-9a-f]{64}$/);
    const b = buildRewardConfigPayload(rubric, { effort: { multiplierBps: 20_000 } });
    expect(configDigest(b)).not.toBe(configDigest(a));
  });
});

describe("parseActivationTime", () => {
  it("accepts a UTC instant", () => {
    expect(parseActivationTime("2026-10-01T00:00:00Z")).toEqual(
      new Date("2026-10-01T00:00:00.000Z"),
    );
  });
  it("accepts an explicit offset and normalizes it to the instant", () => {
    expect(parseActivationTime("2026-10-01T02:00:00+02:00")).toEqual(
      new Date("2026-10-01T00:00:00.000Z"),
    );
  });
  it("rejects a timestamp without a zone, which the host would read in local time", () => {
    expect(() => parseActivationTime("2026-10-01T00:00:00")).toThrow(/Z or an explicit UTC offset/);
  });
  it("rejects a date without a time", () => {
    expect(() => parseActivationTime("2026-10-01")).toThrow(/Z or an explicit UTC offset/);
  });
  it("rejects a zoned value that is not a real instant", () => {
    expect(() => parseActivationTime("2026-10-01T25:00:00Z")).toThrow(/not a valid instant/);
  });
});
