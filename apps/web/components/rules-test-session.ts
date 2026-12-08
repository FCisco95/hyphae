import { MemberRulesTestSchema, type RulesTestAttempt, RulesTestResultSchema } from "@hyphae/core";
import type { RulesTestViewState } from "./rules-test.js";

// The browser talks only to this site's own proxy; the cookie goes with it and JS never reads
// or forwards the access token.
const endpoint = (mint: string) => `/api/member/${encodeURIComponent(mint)}/rules-test`;

async function call(
  mint: string,
  signal: AbortSignal,
  init: RequestInit,
  parse: (value: unknown) => RulesTestViewState | null,
  community: string,
  timeoutMs = 6500,
): Promise<RulesTestViewState> {
  const abort = new AbortController();
  const cancel = () => abort.abort();
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  const timer = setTimeout(cancel, timeoutMs);
  try {
    const response = await fetch(endpoint(mint), {
      ...init,
      cache: "no-store",
      credentials: "same-origin",
      signal: abort.signal,
    });
    if (response.status === 401) return { kind: "logged_out" };
    if (response.status !== 200) return { kind: "unavailable" };
    const body: unknown = await response.json();
    return (body as { community?: { mint?: string } } | null)?.community?.mint === community
      ? (parse(body) ?? { kind: "unavailable" })
      : { kind: "unavailable" };
  } catch {
    return { kind: "unavailable" };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

export function readRulesTestState(mint: string, signal: AbortSignal): Promise<RulesTestViewState> {
  return call(
    mint,
    signal,
    {},
    (value) => {
      const parsed = MemberRulesTestSchema.safeParse(value);
      if (!parsed.success) return null;
      return parsed.data.state === "ready"
        ? { kind: "ready", test: parsed.data.test, pass: parsed.data.pass }
        : { kind: parsed.data.state };
    },
    mint,
  );
}

// An attempt that fails without a refusal (a timeout, a 5xx, a lost reply) may still have been
// recorded, so the page reads the member's record back: a stored pass is shown as passed, never
// as unavailable.
export async function submitRulesTestAttempt(
  mint: string,
  attempt: RulesTestAttempt,
  test: Extract<RulesTestViewState, { kind: "ready" }>["test"],
  signal: AbortSignal,
): Promise<RulesTestViewState> {
  const result = await postAttempt(mint, attempt, test, signal);
  if (result.kind !== "unavailable" || signal.aborted) return result;
  // Read the record back; if that read is refused too (busy, limited), once more 3 seconds later.
  for (let tries = 0; tries < 2 && !signal.aborted; tries += 1) {
    if (tries > 0 && !(await pause(3_000, signal))) break;
    const back = await readRulesTestState(mint, signal);
    if (back.kind === "ready") return back.pass.passed ? back : result;
    if (back.kind !== "unavailable") break;
  }
  return result;
}

// Resolves true after `ms`, or false as soon as the page gives up.
function pause(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (value: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      resolve(value);
    };
    const stop = () => done(false);
    const timer = setTimeout(() => done(true), ms);
    signal.addEventListener("abort", stop, { once: true });
  });
}

function postAttempt(
  mint: string,
  attempt: RulesTestAttempt,
  test: Extract<RulesTestViewState, { kind: "ready" }>["test"],
  signal: AbortSignal,
): Promise<RulesTestViewState> {
  return call(
    mint,
    signal,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(attempt),
    },
    (value) => {
      const parsed = RulesTestResultSchema.safeParse(value);
      if (!parsed.success) return null;
      const result = parsed.data;
      // A graded review must answer every question of the test that was shown.
      if (result.state === "graded")
        return result.total === test.questions.length ? { kind: "graded", test, result } : null;
      return { kind: result.state };
    },
    mint,
    // Longer than the proxy's 12 s wait for the api (lib/member-api.ts), with room for transit.
    16_000,
  );
}
