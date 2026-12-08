import { describe, expect, it } from "vitest";
import { assertScoringConfig } from "./boot-check.js";

// The API checks the scorer configuration at boot as the worker does (jobs/reward-jobs.ts builds
// the same deps at load), so a bad configuration stops both processes, not only the worker.
describe("assertScoringConfig", () => {
  it("stops a boot with Jev on and no TypeSafe key", () => {
    expect(() =>
      assertScoringConfig({
        SCORING_MODEL: "anthropic:claude-haiku-5-5",
        ANTHROPIC_API_KEY: "fixture-key",
        JEV_SCORING: "on",
      }),
    ).toThrow(/TYPESAFE_API_KEY/);
  });
  it("stops a boot with an unknown scoring model, or without the selected provider's key", () => {
    expect(() =>
      assertScoringConfig({ SCORING_MODEL: "anthropic:no-such-model", ANTHROPIC_API_KEY: "k" }),
    ).toThrow(/unknown model/);
    expect(() => assertScoringConfig({ SCORING_MODEL: "anthropic:claude-haiku-5-5" })).toThrow(
      /ANTHROPIC_API_KEY/,
    );
  });
  it("passes with Jev off, or on with its key", () => {
    const model = { SCORING_MODEL: "anthropic:claude-haiku-5-5", ANTHROPIC_API_KEY: "fixture-key" };
    expect(() => assertScoringConfig({ ...model, JEV_SCORING: "off" })).not.toThrow();
    expect(() =>
      assertScoringConfig({ ...model, JEV_SCORING: "on", TYPESAFE_API_KEY: "fixture-key" }),
    ).not.toThrow();
  });
});
