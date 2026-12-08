"use client";

import { useLinkAccount, useLogin, usePrivy } from "@privy-io/react-auth";
import { useCallback, useEffect, useRef, useState } from "react";
import { CommunityLoginProvider } from "./community-login-provider.js";
import { requestGeneration } from "./member-session.js";
import { RulesTestView, type RulesTestViewState } from "./rules-test.js";
import { readRulesTestState, submitRulesTestAttempt } from "./rules-test-session.js";

type Community = { mint: string; name: string };

export function RulesTestProvider({ appId, community }: { appId: string; community: Community }) {
  return (
    <CommunityLoginProvider appId={appId}>
      <RulesTestSession community={community} />
    </CommunityLoginProvider>
  );
}

// Let the provider renew its session, then ask the same-origin proxy; one retry on a 401. The
// access credential itself is never read here: the browser sends its cookie.
async function withSession(
  renew: () => Promise<unknown>,
  signal: AbortSignal,
  run: () => Promise<RulesTestViewState>,
): Promise<RulesTestViewState> {
  try {
    await renew();
    signal.throwIfAborted();
    let result = await run();
    if (result.kind === "logged_out") {
      await renew();
      signal.throwIfAborted();
      result = await run();
    }
    return result.kind === "logged_out" ? { kind: "session_expired" } : result;
  } catch {
    return { kind: "unavailable" };
  }
}

export function RulesTestSession({ community }: { community: Community }) {
  const { ready, authenticated, user, logout, getAccessToken } = usePrivy();
  const tokenReader = useRef(getAccessToken);
  tokenReader.current = getAccessToken;
  const [resolved, setResolved] = useState<{ key: string | null; state: RulesTestViewState }>({
    key: null,
    state: { kind: "loading" },
  });
  const [notice, setNotice] = useState("");
  const [revision, setRevision] = useState(0);
  const [logoutPhase, setLogoutPhase] = useState<"idle" | "pending" | "failed" | "done">("idle");
  const generation = useRef(requestGeneration());
  const suppressed = useRef(false);
  const logoutSubject = useRef<string | undefined>(undefined);
  const subject = useRef(user?.id);
  subject.current = user?.id;
  const telegram = user?.telegram?.telegramUserId;
  const requestKey = user?.id
    ? JSON.stringify([community.mint, user.id, telegram ?? null, revision])
    : null;
  // Mask the previous identity during render, before the next effect can clear its response.
  const state: RulesTestViewState =
    logoutPhase === "pending"
      ? { kind: "signing_out" }
      : logoutPhase === "failed"
        ? { kind: "signout_failed" }
        : logoutPhase === "done" || (!authenticated && ready)
          ? { kind: "logged_out" }
          : resolved.key === requestKey
            ? resolved.state
            : { kind: "loading" };
  const setState = useCallback(
    (next: RulesTestViewState) => setResolved({ key: requestKey, state: next }),
    [requestKey],
  );
  const refresh = useCallback(() => {
    generation.current.invalidate();
    setState({ kind: "loading" });
    setNotice("");
    setRevision((current) => current + 1);
  }, [setState]);
  const { login } = useLogin({
    onError: () => setNotice("Sign-in did not finish. Try again or use email."),
  });
  const { linkTelegram } = useLinkAccount({
    onSuccess: ({ user: linked }) => {
      if (linked.id === subject.current) refresh();
    },
    onError: () => {
      refresh();
      setNotice("Telegram was not connected. You can try again.");
    },
  });
  useEffect(() => {
    const reads = generation.current;
    reads.invalidate();
    if (suppressed.current && logoutSubject.current !== subject.current) {
      suppressed.current = false;
      setLogoutPhase("idle");
    }
    if (!ready) {
      setState({ kind: "loading" });
      return;
    }
    if (!authenticated) {
      suppressed.current = false;
      setLogoutPhase("idle");
      setState({ kind: "logged_out" });
      return;
    }
    if (suppressed.current) return;
    if (!requestKey) {
      setState({ kind: "loading" });
      return;
    }
    setState({ kind: "loading" });
    void reads
      .run(
        (signal) =>
          withSession(tokenReader.current, signal, () =>
            readRulesTestState(community.mint, signal),
          ),
        setState,
      )
      .catch(() => {});
    return () => reads.invalidate();
  }, [ready, authenticated, requestKey, community.mint, setState]);

  const signOut = () => {
    suppressed.current = true;
    logoutSubject.current = subject.current;
    setLogoutPhase("pending");
    generation.current.invalidate();
    setNotice("");
    const signingOutSubject = subject.current;
    void logout().then(
      () => {
        if (signingOutSubject === subject.current) setLogoutPhase("done");
      },
      () => {
        if (signingOutSubject === subject.current) setLogoutPhase("failed");
      },
    );
  };
  const beginLogin = (method: "email" | "wallet") => {
    suppressed.current = false;
    setLogoutPhase("idle");
    generation.current.invalidate();
    setState({ kind: "logged_out" });
    setNotice("");
    login({ loginMethods: [method] });
  };
  const connectTelegram = () => {
    generation.current.invalidate();
    setState({ kind: "loading" });
    setNotice("");
    linkTelegram();
  };

  // The test itself: the answers live here until the last question, then one POST grades them.
  const begin = (
    test: Extract<RulesTestViewState, { kind: "ready" | "question" | "graded" }>["test"],
  ) => setState({ kind: "question", test, index: 0, answers: [] });
  const choose = (option: number) => {
    if (state.kind !== "question") return;
    const answers = [...state.answers];
    answers[state.index] = option;
    setState({ ...state, answers });
  };
  const next = () => {
    if (state.kind !== "question" || state.answers[state.index] === undefined) return;
    if (state.index + 1 < state.test.questions.length) {
      setState({ ...state, index: state.index + 1 });
      return;
    }
    const { test } = state;
    const answers = test.questions.map((_, index) => state.answers[index]);
    if (answers.some((answer) => answer === undefined)) return;
    const attempt = { test_id: test.id, answers: answers as number[] };
    setState({ kind: "submitting" });
    void generation.current
      .run(
        (signal) =>
          withSession(tokenReader.current, signal, () =>
            submitRulesTestAttempt(community.mint, attempt, test, signal),
          ),
        setState,
      )
      .catch(() => {});
  };
  return (
    <RulesTestView
      community={community}
      state={state}
      notice={notice}
      emailLogin={() => beginLogin("email")}
      walletLogin={() => beginLogin("wallet")}
      linkTelegram={connectTelegram}
      logout={signOut}
      refresh={refresh}
      start={() => state.kind === "ready" && begin(state.test)}
      choose={choose}
      next={next}
      restart={() => state.kind === "graded" && begin(state.test)}
    />
  );
}
