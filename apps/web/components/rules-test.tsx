import type { MemberRulesTest, RulesTestResult } from "@hyphae/core";
import { useEffect, useId, useRef } from "react";
import { utc } from "../lib/format.js";

// Every word a visitor can see on the web rules test, except what the API sends: the questions,
// their options and the post-attempt review (answer and reason) come only from the API. {n},
// {total}, {correct} and {date} are filled in by fill().
export const RULES_TEST_WORDS = {
  title: "Rules test",
  start: "Start",
  next: "Next",
  passed: "Passed",
  tryAgain: "Try again",
  question: "Question {n} of {total}",
  score: "{correct} of {total} right. All {total} must be right to pass.",
  right: "Right",
  wrong: "Wrong",
  answer: "Answer:",
  why: "Why:",
  signInEmail: "Sign in with email",
  signInWallet: "Sign in with a wallet",
  signOut: "Sign out",
  connectTelegram: "Connect Telegram",
  joinFirst: "Join the community's Telegram group first.",
  checkAgain: "Check again",
  noTest: "This community has no rules test for its current rules yet.",
  alreadyPassed: "You already passed on {date}.",
  stale: "The test changed. Start again.",
  unavailable: "Unavailable. Try again later.",
  loading: "Checking your account…",
  signingOut: "Signing out…",
  signOutFailed:
    "Sign-out did not finish. Your session may still be active. Use Sign out to try again.",
  submitting: "Checking your answers…",
  sessionExpiredTitle: "Sign out to reconnect",
  sessionExpired:
    "We could not verify your sign-in after refreshing it. Sign out, then sign in again.",
} as const;

export const fill = (template: string, values: Record<string, string | number>): string =>
  template.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name] ?? ""));

export type RulesTestQuiz = Extract<MemberRulesTest, { state: "ready" }>["test"];
type RulesTestPass = Extract<MemberRulesTest, { state: "ready" }>["pass"];
export type GradedAttempt = Extract<RulesTestResult, { state: "graded" }>;

export type RulesTestViewState =
  | {
      kind:
        | "logged_out"
        | "loading"
        | "telegram_required"
        | "join_required"
        | "no_test"
        | "submitting"
        | "signing_out"
        | "signout_failed"
        | "stale"
        | "unavailable"
        | "session_expired";
    }
  | { kind: "ready"; test: RulesTestQuiz; pass: RulesTestPass }
  // answers[i] is the option chosen for question i, once chosen.
  | { kind: "question"; test: RulesTestQuiz; index: number; answers: (number | undefined)[] }
  | { kind: "graded"; test: RulesTestQuiz; result: GradedAttempt };

export type RulesTestViewProps = {
  community: { mint: string; name: string };
  state: RulesTestViewState;
  notice?: string;
  emailLogin?: () => void;
  walletLogin?: () => void;
  linkTelegram?: () => void;
  logout?: () => void;
  refresh?: () => void;
  start?: () => void;
  choose?: (option: number) => void;
  next?: () => void;
  restart?: () => void;
};

const W = RULES_TEST_WORDS;

export function RulesTestView({
  community,
  state,
  notice,
  emailLogin,
  walletLogin,
  linkTelegram,
  logout,
  refresh,
  start,
  choose,
  next,
  restart,
}: RulesTestViewProps): React.ReactNode {
  const group = useId();
  // The step's own heading takes focus when the step changes, never on the first render.
  const focusTarget = useRef<HTMLElement | null>(null);
  const previousStep = useRef<string | null | undefined>(undefined);
  const step =
    state.kind === "question"
      ? `question-${state.index}`
      : state.kind === "graded"
        ? "graded"
        : null;
  useEffect(() => {
    if (previousStep.current !== undefined && previousStep.current !== step && step)
      focusTarget.current?.focus();
    previousStep.current = step;
  }, [step]);

  const total =
    state.kind === "question" || state.kind === "graded" ? state.test.questions.length : 0;
  const announcement =
    state.kind === "question"
      ? fill(W.question, { n: state.index + 1, total })
      : state.kind === "graded"
        ? state.result.passed
          ? W.passed
          : fill(W.score, { correct: state.result.correct, total: state.result.total })
        : "";
  const chosen = state.kind === "question" ? state.answers[state.index] : undefined;
  const showSignOut = Boolean(
    logout &&
      state.kind !== "logged_out" &&
      state.kind !== "loading" &&
      state.kind !== "submitting",
  );
  return (
    <section className="member-account rules-test" aria-labelledby="rules-test-title">
      <div className="member-account-heading">
        <div>
          <p className="muted">{community.name}</p>
          <h1 id="rules-test-title">{W.title}</h1>
        </div>
        {showSignOut ? (
          <button className="button button-secondary" type="button" onClick={logout}>
            {W.signOut}
          </button>
        ) : null}
      </div>
      {notice ? <p role="status">{notice}</p> : null}
      <div className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>
      {state.kind === "logged_out" ? (
        <div className="member-actions">
          <button className="button" type="button" onClick={emailLogin} disabled={!emailLogin}>
            {W.signInEmail}
          </button>
          <button
            className="button button-secondary"
            type="button"
            onClick={walletLogin}
            disabled={!walletLogin}
          >
            {W.signInWallet}
          </button>
        </div>
      ) : null}
      {state.kind === "loading" ? <p role="status">{W.loading}</p> : null}
      {state.kind === "signing_out" ? <p role="status">{W.signingOut}</p> : null}
      {state.kind === "signout_failed" ? <p>{W.signOutFailed}</p> : null}
      {state.kind === "submitting" ? <p role="status">{W.submitting}</p> : null}
      {state.kind === "session_expired" ? (
        <>
          <h2>{W.sessionExpiredTitle}</h2>
          <p>{W.sessionExpired}</p>
        </>
      ) : null}
      {state.kind === "unavailable" ? (
        <>
          <p>{W.unavailable}</p>
          <button
            className="button button-secondary"
            type="button"
            onClick={refresh}
            disabled={!refresh}
          >
            {W.tryAgain}
          </button>
        </>
      ) : null}
      {state.kind === "telegram_required" ? (
        <div className="member-actions">
          <button className="button" type="button" onClick={linkTelegram} disabled={!linkTelegram}>
            {W.connectTelegram}
          </button>
        </div>
      ) : null}
      {state.kind === "join_required" ? (
        <>
          <p>{W.joinFirst}</p>
          <div className="member-actions">
            <button
              className="button button-secondary"
              type="button"
              onClick={refresh}
              disabled={!refresh}
            >
              {W.checkAgain}
            </button>
          </div>
        </>
      ) : null}
      {state.kind === "no_test" ? <p>{W.noTest}</p> : null}
      {state.kind === "stale" ? (
        <>
          <p>{W.stale}</p>
          <div className="member-actions">
            <button className="button" type="button" onClick={refresh} disabled={!refresh}>
              {W.start}
            </button>
          </div>
        </>
      ) : null}
      {state.kind === "ready" ? (
        <>
          {state.pass.passed && state.pass.passed_at ? (
            <p>{fill(W.alreadyPassed, { date: utc(state.pass.passed_at) })}</p>
          ) : null}
          <div className="member-actions">
            <button className="button" type="button" onClick={start} disabled={!start}>
              {W.start}
            </button>
          </div>
        </>
      ) : null}
      {state.kind === "question" ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (chosen !== undefined) next?.();
          }}
        >
          <p className="muted small">{fill(W.question, { n: state.index + 1, total })}</p>
          <fieldset className="rules-test-question" key={state.index}>
            <legend
              className="rules-test-legend"
              tabIndex={-1}
              ref={(element) => {
                focusTarget.current = element;
              }}
            >
              {state.test.questions[state.index]?.text}
            </legend>
            {state.test.questions[state.index]?.options.map((option, optionIndex) => (
              <label className="rules-test-option" key={`${state.index}-${option}`}>
                <input
                  type="radio"
                  name={`${group}-${state.index}`}
                  value={optionIndex}
                  checked={chosen === optionIndex}
                  onChange={() => choose?.(optionIndex)}
                />
                <span>{option}</span>
              </label>
            ))}
          </fieldset>
          <div className="member-actions">
            <button className="button" type="submit" disabled={chosen === undefined || !next}>
              {W.next}
            </button>
          </div>
        </form>
      ) : null}
      {state.kind === "graded" ? (
        <>
          <h2
            tabIndex={-1}
            ref={(element) => {
              focusTarget.current = element;
            }}
          >
            {state.result.passed
              ? W.passed
              : fill(W.score, { correct: state.result.correct, total: state.result.total })}
          </h2>
          <ol className="rules-test-review">
            {state.result.review.map((item, itemIndex) => (
              <li key={state.test.questions[itemIndex]?.text ?? itemIndex}>
                <p className="rules-test-review-question">
                  {state.test.questions[itemIndex]?.text}
                </p>
                <p>
                  <strong>{item.correct ? W.right : W.wrong}</strong>
                </p>
                <p>
                  <span className="muted">{W.answer}</span> {item.answer}
                </p>
                <p>
                  <span className="muted">{W.why}</span> {item.why}
                </p>
              </li>
            ))}
          </ol>
          <div className="member-actions">
            <button
              className="button button-secondary"
              type="button"
              onClick={restart}
              disabled={!restart}
            >
              {W.tryAgain}
            </button>
          </div>
        </>
      ) : null}
    </section>
  );
}
