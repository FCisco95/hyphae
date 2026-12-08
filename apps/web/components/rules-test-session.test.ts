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
    // Aborted, the page reads the record back twice, 3 s apart (each hangs here too), then gives up.
    await vi.advanceTimersByTimeAsync(6_500 + 3_000 + 6_500);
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

describe("an attempt whose outcome is not confirmed", () => {
  const test = { id: "fixture-1", questions: [{ text: "Q?", options: ["a", "b"] }] };
  const ready = (passed: boolean) => ({
    community: { mint: "MintA", name: "Fixture" },
    as_of: "2026-10-09T12:00:00.000Z",
    state: "ready",
    test,
    pass: passed
      ? { passed: true, passed_at: "2026-10-09T12:00:00.000000Z" }
      : { passed: false, passed_at: null },
  });
  const attempt = { test_id: "fixture-1", answers: [0] };

  it.each([503, 504, 429])(
    "reads the stored pass back after a %s, and shows it",
    async (status) => {
      const calls: string[] = [];
      vi.stubGlobal("fetch", async (_input: unknown, init: RequestInit) => {
        calls.push(init.method ?? "GET");
        return init.method === "POST"
          ? Response.json({ error: "unavailable" }, { status })
          : Response.json(ready(true));
      });
      const state = await submitRulesTestAttempt(
        "MintA",
        attempt,
        test,
        new AbortController().signal,
      );
      expect(calls).toEqual(["POST", "GET"]);
      expect(state).toEqual({
        kind: "ready",
        test,
        pass: { passed: true, passed_at: "2026-10-09T12:00:00.000000Z" },
      });
    },
  );

  it("reads once more, 3 seconds later, when the first read-back is refused", async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (_input: unknown, init: RequestInit) => {
      calls.push(init.method ?? "GET");
      if (init.method === "POST") return Response.json({ error: "unavailable" }, { status: 503 });
      return calls.length === 2
        ? Response.json({ error: "unavailable" }, { status: 429 })
        : Response.json(ready(true));
    });
    const state = submitRulesTestAttempt("MintA", attempt, test, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await state).toMatchObject({ kind: "ready", pass: { passed: true } });
    expect(calls).toEqual(["POST", "GET", "GET"]);
  });

  it("stays unavailable when nothing was stored", async () => {
    vi.stubGlobal("fetch", async (_input: unknown, init: RequestInit) =>
      init.method === "POST"
        ? Response.json({ error: "unavailable" }, { status: 503 })
        : Response.json(ready(false)),
    );
    expect(
      await submitRulesTestAttempt("MintA", attempt, test, new AbortController().signal),
    ).toEqual({ kind: "unavailable" });
  });

  it("does not read back after a refusal that cannot have stored anything", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (_input: unknown, init: RequestInit) => {
      calls.push(init.method ?? "GET");
      return Response.json({ error: "unauthorized" }, { status: 401 });
    });
    expect(
      await submitRulesTestAttempt("MintA", attempt, test, new AbortController().signal),
    ).toEqual({ kind: "logged_out" });
    expect(calls).toEqual(["POST"]);
  });
});
