import { afterEach, describe, expect, it, vi } from "vitest";
import { readRulesTestState, submitRulesTestAttempt } from "./rules-test-session.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// The browser waits for its own proxy longer than the proxy waits for the api (12 s for an
// attempt), so a recorded pass is never shown as unavailable because the page gave up first.
function hang() {
  const seen: { signal?: AbortSignal } = {};
  vi.stubGlobal("fetch", async (_input: unknown, init: RequestInit) => {
    seen.signal = init.signal ?? undefined;
    return new Promise<Response>((_, reject) =>
      seen.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
    );
  });
  return seen;
}

describe("the rules test page's calls", () => {
  it("waits past the proxy's 12 seconds for a graded attempt", async () => {
    vi.useFakeTimers();
    const seen = hang();
    const test = { id: "fixture-1", questions: [{ text: "Q?", options: ["a", "b"] }] };
    const result = submitRulesTestAttempt(
      "MintA",
      { test_id: "fixture-1", answers: [0] },
      test,
      new AbortController().signal,
    );
    await vi.advanceTimersByTimeAsync(15_000);
    expect(seen.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await result).toEqual({ kind: "unavailable" });
    expect(seen.signal?.aborted).toBe(true);
  });

  it("keeps a short wait for reading the test", async () => {
    vi.useFakeTimers();
    const seen = hang();
    const result = readRulesTestState("MintA", new AbortController().signal);
    await vi.advanceTimersByTimeAsync(6_500);
    expect(await result).toEqual({ kind: "unavailable" });
    expect(seen.signal?.aborted).toBe(true);
  });
});
