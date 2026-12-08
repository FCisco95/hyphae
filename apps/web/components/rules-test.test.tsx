// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fill,
  RULES_TEST_WORDS,
  type RulesTestQuiz,
  RulesTestView,
  type RulesTestViewProps,
  type RulesTestViewState,
} from "./rules-test.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const community = { mint: "MintA", name: "Fixture community" };
const test: RulesTestQuiz = {
  id: "fixture-1",
  questions: [
    { text: "Fixture question one?", options: ["Fixture A", "Fixture B", "Fixture C"] },
    { text: "Fixture question two?", options: ["Fixture D", "Fixture E"] },
  ],
};
const graded = (passed: boolean) =>
  ({
    kind: "graded",
    test,
    result: {
      community,
      as_of: "2026-12-04T10:00:00.000Z",
      state: "graded",
      correct: passed ? 2 : 1,
      total: 2,
      passed,
      review: [
        { correct: true, answer: "Fixture A", why: "Fixture reason one." },
        { correct: passed, answer: "Fixture E", why: "Fixture reason two." },
      ],
      pass: passed
        ? { passed: true, passed_at: "2026-12-04T10:00:00.000Z" }
        : { passed: false, passed_at: null },
    },
  }) satisfies RulesTestViewState;
const html = (state: RulesTestViewState, props: Partial<RulesTestViewProps> = {}) =>
  renderToStaticMarkup(<RulesTestView community={community} state={state} {...props} />);

let container: HTMLElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
const mount = (state: RulesTestViewState, props: Partial<RulesTestViewProps> = {}) =>
  act(() => root.render(<RulesTestView community={community} state={state} {...props} />));
const click = (element: Element | null | undefined) => act(() => (element as HTMLElement).click());
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === label);

describe("RulesTestView words", () => {
  const states: RulesTestViewState[] = [
    { kind: "logged_out" },
    { kind: "loading" },
    { kind: "submitting" },
    { kind: "signing_out" },
    { kind: "signout_failed" },
    { kind: "telegram_required" },
    { kind: "join_required" },
    { kind: "no_test" },
    { kind: "stale" },
    { kind: "unavailable" },
    { kind: "session_expired" },
    { kind: "ready", test, pass: { passed: false, passed_at: null } },
    { kind: "ready", test, pass: { passed: true, passed_at: "2026-12-04T10:00:00.000Z" } },
    { kind: "question", test, index: 0, answers: [] },
    graded(true),
    graded(false),
  ];
  // Everything visible is either a RULES_TEST_WORDS value (filled in), the community name, a
  // fixture string from the API, or a date.
  it("shows only listed words and API text", () => {
    const allowed = [
      ...Object.values(RULES_TEST_WORDS).filter((value) => typeof value === "string"),
      "Fixture question one?",
      "Fixture question two?",
      "Fixture A",
      "Fixture B",
      "Fixture C",
      "Fixture D",
      "Fixture E",
      "Fixture reason one.",
      "Fixture reason two.",
      community.name,
    ] as string[];
    const filled = [
      fill(RULES_TEST_WORDS.question, { n: 1, total: 2 }),
      fill(RULES_TEST_WORDS.question, { n: 2, total: 2 }),
      fill(RULES_TEST_WORDS.score, { correct: 1, total: 2 }),
      fill(RULES_TEST_WORDS.alreadyPassed, { date: "2026-12-04 10:00 UTC" }),
    ];
    for (const state of states) {
      const dom = new DOMParser().parseFromString(
        `<body>${html(state, { emailLogin: () => {}, notice: "" })}</body>`,
        "text/html",
      );
      const texts = new Set<string>();
      const walker = dom.createTreeWalker(dom.body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent?.trim();
        if (text) texts.add(text);
      }
      for (const text of texts) expect([...allowed, ...filled]).toContain(text);
    }
  });
  it("lists the words that were agreed", () => {
    expect(RULES_TEST_WORDS.title).toBe("Rules test");
    expect(RULES_TEST_WORDS.score).toBe(
      "{correct} of {total} right. All {total} must be right to pass.",
    );
    expect(RULES_TEST_WORDS.stale).toBe("The test changed. Start again.");
    expect(RULES_TEST_WORDS.unavailable).toBe("Unavailable. Try again later.");
    expect(RULES_TEST_WORDS.noTest).toBe(
      "This community has no rules test for its current rules yet.",
    );
    expect(RULES_TEST_WORDS.joinFirst).toBe("Join the community's Telegram group first.");
    expect(RULES_TEST_WORDS.alreadyPassed).toBe("You already passed on {date}.");
  });
});

describe("RulesTestView states", () => {
  it("offers both sign-in methods when logged out", () => {
    const out = html({ kind: "logged_out" }, { emailLogin: () => {}, walletLogin: () => {} });
    expect(out).toContain("Sign in with email");
    expect(out).toContain("Sign in with a wallet");
    expect(out).not.toContain("Sign out");
  });
  it("shows the blocked states in plain words", () => {
    expect(html({ kind: "telegram_required" })).toContain("Connect Telegram");
    expect(html({ kind: "join_required" })).toContain(
      "Join the community&#x27;s Telegram group first.",
    );
    expect(html({ kind: "no_test" })).toContain(RULES_TEST_WORDS.noTest);
    expect(html({ kind: "stale" })).toContain("The test changed. Start again.");
    expect(html({ kind: "unavailable" })).toContain("Unavailable. Try again later.");
  });
  it("shows whether the member already passed, and Start", () => {
    const passed = html({
      kind: "ready",
      test,
      pass: { passed: true, passed_at: "2026-12-04T10:00:00.000Z" },
    });
    expect(passed).toContain("You already passed on 2026-12-04 10:00 UTC.");
    expect(passed).toContain("Start");
    const fresh = html({ kind: "ready", test, pass: { passed: false, passed_at: null } });
    expect(fresh).not.toContain("already passed");
    expect(fresh).toContain("Start");
  });
  it("calls the right handlers", () => {
    const start = vi.fn();
    const refresh = vi.fn();
    mount({ kind: "ready", test, pass: { passed: false, passed_at: null } }, { start, refresh });
    click(button("Start"));
    expect(start).toHaveBeenCalledOnce();
    mount({ kind: "unavailable" }, { start, refresh });
    click(button("Try again"));
    expect(refresh).toHaveBeenCalledOnce();
  });
});

describe("RulesTestView question step", () => {
  it("is a fieldset with the question as its legend and native radios with labels", () => {
    mount({ kind: "question", test, index: 0, answers: [] }, { choose: () => {}, next: () => {} });
    const fieldset = container.querySelector("fieldset");
    expect(fieldset?.querySelector("legend")?.textContent).toBe("Fixture question one?");
    const radios = [...container.querySelectorAll<HTMLInputElement>("input[type=radio]")];
    expect(radios).toHaveLength(3);
    expect(new Set(radios.map((radio) => radio.name)).size).toBe(1);
    expect(radios.map((radio) => radio.labels?.[0]?.textContent)).toEqual([
      "Fixture A",
      "Fixture B",
      "Fixture C",
    ]);
    expect(radios.some((radio) => radio.checked)).toBe(false);
    expect(container.textContent).toContain("Question 1 of 2");
    expect(container.querySelector("[aria-live=polite]")?.textContent).toBe("Question 1 of 2");
  });
  it("disables Next until an option is chosen", () => {
    const next = vi.fn();
    const choose = vi.fn();
    mount({ kind: "question", test, index: 0, answers: [] }, { choose, next });
    expect(button("Next")?.disabled).toBe(true);
    click(container.querySelectorAll("input")[1]);
    expect(choose).toHaveBeenCalledWith(1);
    mount({ kind: "question", test, index: 0, answers: [1] }, { choose, next });
    expect(button("Next")?.disabled).toBe(false);
    expect(container.querySelectorAll<HTMLInputElement>("input")[1]?.checked).toBe(true);
    click(button("Next"));
    expect(next).toHaveBeenCalledOnce();
  });
  it("does not submit with Enter before an option is chosen", () => {
    const next = vi.fn();
    mount({ kind: "question", test, index: 0, answers: [] }, { next });
    act(() => {
      container
        .querySelector("form")
        ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(next).not.toHaveBeenCalled();
    mount({ kind: "question", test, index: 0, answers: [2] }, { next });
    act(() => {
      container
        .querySelector("form")
        ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(next).toHaveBeenCalledOnce();
  });
  it("moves focus to the new question's legend, but not on first render", () => {
    mount({ kind: "question", test, index: 0, answers: [0] }, { next: () => {} });
    expect(document.activeElement).toBe(document.body);
    mount({ kind: "question", test, index: 1, answers: [0] }, { next: () => {} });
    expect(container.querySelector("legend")?.textContent).toBe("Fixture question two?");
    expect(document.activeElement).toBe(container.querySelector("legend"));
    expect(container.querySelector("[aria-live=polite]")?.textContent).toBe("Question 2 of 2");
  });
});

describe("RulesTestView result", () => {
  it("shows Passed with the review, each item marked in words", () => {
    mount(graded(true), { restart: () => {} });
    expect(container.querySelector("h2")?.textContent).toBe("Passed");
    const items = [...container.querySelectorAll("ol > li")];
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toContain("Fixture question one?");
    expect(items[0]?.textContent).toContain("Right");
    expect(items[0]?.textContent).toContain("Fixture A");
    expect(items[0]?.textContent).toContain("Fixture reason one.");
    expect(container.querySelector("[aria-live=polite]")?.textContent).toBe("Passed");
  });
  it("shows the score and marks wrong answers when not passed", () => {
    mount(graded(false), { restart: () => {} });
    expect(container.querySelector("h2")?.textContent).toBe(
      "1 of 2 right. All 2 must be right to pass.",
    );
    const items = [...container.querySelectorAll("ol > li")];
    expect(items[1]?.textContent).toContain("Wrong");
    expect(items[1]?.textContent).toContain("Fixture E");
    expect(items[1]?.textContent).toContain("Fixture reason two.");
    expect(container.querySelector("[aria-live=polite]")?.textContent).toBe(
      "1 of 2 right. All 2 must be right to pass.",
    );
  });
  it("restarts with Try again", () => {
    const restart = vi.fn();
    mount(graded(false), { restart });
    click(button("Try again"));
    expect(restart).toHaveBeenCalledOnce();
  });
  it("moves focus to the result heading", () => {
    mount({ kind: "question", test, index: 1, answers: [0, 0] }, { next: () => {} });
    mount(graded(true), { restart: () => {} });
    expect(document.activeElement).toBe(container.querySelector("h2"));
  });
});
