// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RulesTestProvider, RulesTestSession } from "./rules-test-provider.js";

// Only provider/network boundaries are fixtures; the mounted component and its effects are real.
const sdk = vi.hoisted(() => ({
  state: {
    ready: true,
    authenticated: false,
    user: undefined as { id: string; telegram?: { telegramUserId: string } } | undefined,
  },
  token: vi.fn(async () => "fixture-only"),
  logout: vi.fn(async () => {}),
  login: vi.fn((_options: { loginMethods: string[] }) => {}),
  link: vi.fn(() => {}),
}));
vi.mock("@privy-io/react-auth", () => ({
  usePrivy: () => ({ ...sdk.state, getAccessToken: sdk.token, logout: sdk.logout }),
  useLogin: () => ({ login: sdk.login }),
  useLinkAccount: () => ({ linkTelegram: sdk.link }),
  PrivyProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@privy-io/react-auth/solana", () => ({
  toSolanaWalletConnectors: () => ({ fixture: true }),
}));

const community = { mint: "MintA", name: "Fixture community" };
const asOf = "2026-12-04T10:00:00.000Z";
const ready = {
  community,
  as_of: asOf,
  state: "ready",
  test: {
    id: "fixture-1",
    questions: [
      { text: "Fixture question one?", options: ["Fixture A", "Fixture B"] },
      { text: "Fixture question two?", options: ["Fixture C", "Fixture D"] },
    ],
  },
  pass: { passed: false, passed_at: null },
};
const gradedBody = (passed: boolean) => ({
  community,
  as_of: asOf,
  state: "graded",
  correct: passed ? 2 : 1,
  total: 2,
  passed,
  review: [
    { correct: true, answer: "Fixture A", why: "Fixture reason one." },
    { correct: passed, answer: "Fixture D", why: "Fixture reason two." },
  ],
  pass: passed ? { passed: true, passed_at: asOf } : { passed: false, passed_at: null },
});
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.clearAllMocks();
  sdk.state = { ready: true, authenticated: false, user: undefined };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async () => Response.json(ready));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
const render = () =>
  act(async () => {
    root.render(<RulesTestSession community={community} />);
  });
function button(label: string) {
  const element = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === label,
  );
  if (!element) throw new Error(`button absent: ${label}`);
  return element;
}
const click = (element: Element) => act(async () => (element as HTMLElement).click());
const choose = (index: number) => click(container.querySelectorAll("input")[index] as Element);
const signedIn = () => {
  sdk.state = {
    ready: true,
    authenticated: true,
    user: { id: "did:privy:fixture", telegram: { telegramUserId: "123" } },
  };
};
type Call = { url: string; init: RequestInit };
function stubFetch(responses: Response[]) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return responses.shift() ?? Response.json({ error: "x" }, { status: 503 });
  });
  return calls;
}

describe("mounted rules test flow with provider fixtures", () => {
  it("offers sign-in when logged out and starts both methods", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await render();
    await click(button("Sign in with email"));
    expect(sdk.login).toHaveBeenLastCalledWith({ loginMethods: ["email"] });
    await click(button("Sign in with a wallet"));
    expect(sdk.login).toHaveBeenLastCalledWith({ loginMethods: ["wallet"] });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("mounts under the shared login provider", async () => {
    await act(async () =>
      root.render(<RulesTestProvider appId="fixture-only" community={community} />),
    );
    expect(container.textContent).toContain("Sign in with email");
  });
  it("reads the test from the same-origin proxy without forwarding the token", async () => {
    signedIn();
    const calls = stubFetch([Response.json(ready)]);
    await render();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("/api/member/MintA/rules-test");
    expect(calls[0]?.init.credentials).toBe("same-origin");
    expect(JSON.stringify(calls[0]?.init)).not.toContain("fixture-only");
    expect(calls[0]?.init.headers).toBeUndefined();
    expect(container.textContent).toContain("Start");
  });
  it("walks the questions, posts the answers once and shows the review", async () => {
    signedIn();
    const calls = stubFetch([Response.json(ready), Response.json(gradedBody(false))]);
    await render();
    await click(button("Start"));
    expect(container.querySelector("legend")?.textContent).toBe("Fixture question one?");
    expect(button("Next").disabled).toBe(true);
    await choose(0);
    await click(button("Next"));
    expect(container.querySelector("legend")?.textContent).toBe("Fixture question two?");
    expect(button("Next").disabled).toBe(true);
    await choose(1);
    await click(button("Next"));
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toBe("/api/member/MintA/rules-test");
    expect(calls[1]?.init.method).toBe("POST");
    expect(calls[1]?.init.body).toBe(JSON.stringify({ test_id: "fixture-1", answers: [0, 1] }));
    expect(calls[1]?.init.headers).toEqual({ "Content-Type": "application/json" });
    expect(container.querySelector("h2")?.textContent).toBe(
      "1 of 2 right. All 2 must be right to pass.",
    );
    expect(container.textContent).toContain("Fixture reason two.");
    expect(container.textContent).toContain("Wrong");
  });
  it("restarts at question 1 with Try again", async () => {
    signedIn();
    stubFetch([Response.json(ready), Response.json(gradedBody(true))]);
    await render();
    await click(button("Start"));
    await choose(0);
    await click(button("Next"));
    await choose(1);
    await click(button("Next"));
    expect(container.querySelector("h2")?.textContent).toBe("Passed");
    await click(button("Try again"));
    expect(container.querySelector("legend")?.textContent).toBe("Fixture question one?");
    expect(container.querySelectorAll<HTMLInputElement>("input:checked")).toHaveLength(0);
    expect(button("Next").disabled).toBe(true);
  });
  it("shows a stale result and reloads the test from Start", async () => {
    signedIn();
    const calls = stubFetch([
      Response.json(ready),
      Response.json({ community, as_of: asOf, state: "stale" }),
      Response.json(ready),
    ]);
    await render();
    await click(button("Start"));
    await choose(0);
    await click(button("Next"));
    await choose(0);
    await click(button("Next"));
    expect(container.textContent).toContain("The test changed. Start again.");
    await click(button("Start"));
    expect(calls).toHaveLength(3);
    expect(calls[2]?.init.method).toBeUndefined();
  });
  it.each([
    ["telegram_required", "Connect Telegram"],
    ["join_required", "Join the community's Telegram group first."],
    ["no_test", "This community has no rules test for its current rules yet."],
  ])("shows %s from the read", async (state, text) => {
    signedIn();
    stubFetch([Response.json({ community, as_of: asOf, state })]);
    await render();
    expect(container.textContent).toContain(text);
  });
  it("links Telegram only on request", async () => {
    signedIn();
    stubFetch([Response.json({ community, as_of: asOf, state: "telegram_required" })]);
    await render();
    expect(sdk.link).not.toHaveBeenCalled();
    await click(button("Connect Telegram"));
    expect(sdk.link).toHaveBeenCalledOnce();
  });
  it("renews once after a 401 and then asks for a fresh sign-in", async () => {
    signedIn();
    const calls = stubFetch([
      Response.json({ error: "unauthorized" }, { status: 401 }),
      Response.json({ error: "unauthorized" }, { status: 401 }),
    ]);
    await render();
    expect(calls).toHaveLength(2);
    expect(sdk.token).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Sign out to reconnect");
    expect(button("Sign out")).toBeDefined();
  });
  it.each([404, 429, 503])("shows unavailable for an upstream %s and can retry", async (status) => {
    signedIn();
    const calls = stubFetch([Response.json({ error: "x" }, { status }), Response.json(ready)]);
    await render();
    expect(container.textContent).toContain("Unavailable. Try again later.");
    await click(button("Try again"));
    expect(calls).toHaveLength(2);
    expect(container.textContent).toContain("Start");
  });
  it("shows unavailable for a response of another community or shape", async () => {
    signedIn();
    stubFetch([Response.json({ ...ready, community: { mint: "MintB", name: "Other" } })]);
    await render();
    expect(container.textContent).toContain("Unavailable. Try again later.");
  });
  it("keeps a failed sign-out explicit and retryable", async () => {
    signedIn();
    sdk.logout.mockRejectedValueOnce(new Error("fixture failure"));
    await render();
    await click(button("Sign out"));
    expect(container.textContent).toContain("Sign-out did not finish");
    await click(button("Sign out"));
    expect(sdk.logout).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Sign in with email");
  });
});
