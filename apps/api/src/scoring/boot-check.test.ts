import { describe, expect, it } from "vitest";
import { assertScoringConfig } from "./boot-check.js";

// The API checks the scorer configuration at boot as the worker does (jobs/reward-jobs.ts builds
// the same deps at load), so a bad configuration stops both processes, not only the worker.
describe("assertScoringConfig", () => {
  it("stops a boot with Jev on and no TypeSafe key", () => {
    expect(() => assertScoringConfig({ JEV_SCORING: "on" })).toThrow(/TYPESAFE_API_KEY/);
  });
  it("passes with Jev off, or on with its key", () => {
    expect(() => assertScoringConfig({ JEV_SCORING: "off" })).not.toThrow();
    expect(() =>
      assertScoringConfig({ JEV_SCORING: "on", TYPESAFE_API_KEY: "fixture-key" }),
    ).not.toThrow();
    expect(() => assertScoringConfig({ ANTHROPIC_API_KEY: "fixture-key" })).not.toThrow();
  });
});
