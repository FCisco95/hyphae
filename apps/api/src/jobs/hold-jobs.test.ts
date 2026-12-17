import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  sent: [] as { queue: string; data: unknown }[],
  runs: [] as unknown[],
  checker: async () => ({ kind: "uncertain", reason: "not_configured" }) as const,
  settles: (async () => 0) as () => Promise<number>,
  copyChecks: (async () => []) as () => Promise<
    { job: { communityId: string; contributionId: string }; priority: number }[]
  >,
  options: [] as unknown[],
  signals: [] as unknown[],
  failCopySend: null as string | null,
  evaluation: { status: "not_ready", reason: "epoch_closed" } as Record<string, unknown>,
  claims: [] as unknown[],
  held: [] as boolean[],
}));
vi.mock("../db.js", () => ({ db: { tag: "db" } }));
vi.mock("../env.js", () => ({
  env: { PUBLIC_WEB_URL: "https://hyphae.test", HOLD_RPC_HELIUS_URL: undefined },
}));
vi.mock("../bot/index.js", () => ({ bot: {} }));
vi.mock("../scoring/default-model.js", () => ({ defaultModel: { id: "test" } }));
vi.mock("./queue.js", () => ({
  QUEUES: {
    rewardClose: "reward-close",
    rewardEvaluation: "reward-evaluation",
    rewardRetrieval: "reward-retrieval",
    rewardNotify: "reward-notify",
    holdCheck: "hold-check",
    dailyPostCopy: "daily-post-copy",
  },
  boss: {
    send: async (queue: string, data: unknown, options?: { singletonKey?: string }) => {
      if (options?.singletonKey && options.singletonKey === m.failCopySend) {
        throw new Error("queue down");
      }
      m.sent.push({ queue, data });
      m.options.push(options);
      return "job";
    },
    // The sweep's copy-check re-send for a due post: insert, or raise the waiting jobs' priority.
    upsert: async (queue: string, data: unknown, options?: { singletonKey?: string }) => {
      if (options?.singletonKey === m.failCopySend) throw new Error("queue down");
      m.sent.push({ queue, data });
      m.options.push({ upsert: options });
      return { jobs: ["job"], updated: 0, inserted: 1 };
    },
    // A copy-check run's claim, settled in its transaction (claim.ts).
    complete: async (queue: string, id: string, data: unknown, options?: unknown) => {
      m.claims.push({ complete: { queue, id, data, options } });
      return { jobs: [id], requested: 1, affected: 1 };
    },
    getJobById: async (queue: string, id: string, options?: unknown) => {
      m.claims.push({ getJobById: { queue, id, options } });
      return { id, state: "completed", retryCount: 2 };
    },
  },
}));
vi.mock("../rewards/close.js", () => ({
  closeEpoch: async () => ({ status: "closed", created: true, entries: [] }),
  dueCloses: async () => [],
}));
vi.mock("./settle-jobs.js", () => ({ enqueueDueSettles: () => m.settles() }));
vi.mock("../rewards/copy.js", () => ({
  openCopyEpochs: async () => [],
  reconcileEpoch: async () => undefined,
  strandedCopyChecks: () => m.copyChecks(),
  // Queues the evaluation it held back at the post's scoreAfter, and hands on the next part, both
  // in its transaction; records the signal it was given.
  runCopyCheck: async (
    _db: unknown,
    job: { communityId: string; contributionId: string },
    deps: {
      signal?: AbortSignal;
      sendEvaluationIn: (tx: unknown, job: unknown, startAfter: Date) => Promise<unknown>;
      sendCopyCheckIn: (tx: unknown, job: unknown, priority: number) => Promise<unknown>;
      settleClaim: (tx: unknown) => Promise<boolean>;
    },
  ) => {
    m.signals.push(deps.signal);
    await deps.sendEvaluationIn(
      { tag: "tx" },
      { communityId: job.communityId, target: { contributionId: job.contributionId } },
      new Date(5_000),
    );
    await deps.sendCopyCheckIn({ tag: "tx" }, job, 1);
    m.held.push(await deps.settleClaim({ tag: "tx" }));
    return "stored";
  },
}));
vi.mock("../member-journey/queue-db.js", () => ({
  submissionQueueDb: (tx: unknown) => ({ in: tx }),
}));
vi.mock("../rewards/evaluation.js", () => ({ runEvaluation: async () => m.evaluation }));
vi.mock("../rewards/recovery.js", () => ({
  strandedWork: async () => ({ evaluations: [], retrievals: [], notifications: [] }),
  decisionNotified: async () => false,
  decisionSuperseded: async () => false,
  markNotified: async () => undefined,
}));
vi.mock("../payout/hold-gate.js", () => ({
  holdCheckerFromEnv: () => m.checker,
  dueHoldChecks: async () => [{ communityId: "c1", epochId: "e9" }],
  runHoldChecks: async (db: unknown, ref: unknown, deps: { check: unknown }) => {
    m.runs.push({ db, ref, check: deps.check });
    return { status: "checked", holder: 1, below: 0, uncertain: 0 };
  },
}));

const { checkDailyPostCopy, checkEpochHolds, closeRewardEpoch, evaluateReward, recoverRewardWork } =
  await import("./reward-jobs.js");

beforeEach(() => {
  m.sent = [];
  m.runs = [];
  m.settles = async () => 0;
  m.copyChecks = async () => [];
  m.options = [];
  m.signals = [];
  m.failCopySend = null;
  m.evaluation = { status: "not_ready", reason: "epoch_closed" };
  m.claims = [];
  m.held = [];
});

describe("hold-check jobs", () => {
  it("a close sends a hold check for the closed epoch", async () => {
    await closeRewardEpoch({ communityId: "c1", epochId: "e1" });
    expect(m.sent).toEqual([{ queue: "hold-check", data: { communityId: "c1", epochId: "e1" } }]);
  });

  it("the recovery sweep re-sends every due hold check", async () => {
    await recoverRewardWork();
    expect(m.sent).toEqual([{ queue: "hold-check", data: { communityId: "c1", epochId: "e9" } }]);
  });

  // Deploy order: an image with the settle loop may run before migration 0023 is applied. The
  // settle enqueue then fails on the missing tables, and the rest of the sweep (closes, hold
  // checks, stranded work) must run exactly as before.
  it("the recovery sweep logs a failing settle enqueue and still sends its other work", async () => {
    m.settles = async () => {
      throw new Error('relation "payout_policies" does not exist');
    };
    const errors: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      await expect(recoverRewardWork()).resolves.toBeUndefined();
    } finally {
      console.error = original;
    }
    expect(m.sent).toEqual([{ queue: "hold-check", data: { communityId: "c1", epochId: "e9" } }]);
    expect(errors.map((e) => String(e[0]))).toEqual([
      expect.stringContaining('"settles":"failed"'),
    ]);
    expect(String(errors[0]?.[0])).toContain("payout_policies");
  });

  // A due post's re-send raises every waiting job of the post (match "all"); a post not yet due
  // is only inserted when none waits, so a sweep never lowers a priority a due post was given.
  it("the recovery sweep re-sends each lost copy check under its post's key and priority", async () => {
    const k1 = { communityId: "c1", contributionId: "k1" };
    const k2 = { communityId: "c1", contributionId: "k2" };
    m.copyChecks = async () => [
      { job: k1, priority: 1 },
      { job: k2, priority: 0 },
    ];
    await recoverRewardWork();
    expect(m.sent).toEqual([
      { queue: "hold-check", data: { communityId: "c1", epochId: "e9" } },
      { queue: "daily-post-copy", data: k1 },
      { queue: "daily-post-copy", data: k2 },
    ]);
    expect(m.options.slice(1)).toEqual([
      { upsert: { singletonKey: "k1", priority: 1, match: "all" } },
      { singletonKey: "k2" },
    ]);
  });

  it("the recovery sweep logs a failed copy-check send and still sends the rest", async () => {
    const k1 = { communityId: "c1", contributionId: "k1" };
    const k2 = { communityId: "c1", contributionId: "k2" };
    m.copyChecks = async () => [
      { job: k1, priority: 0 },
      { job: k2, priority: 0 },
    ];
    m.failCopySend = "k1";
    const errors: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      await expect(recoverRewardWork()).resolves.toBeUndefined();
    } finally {
      console.error = original;
    }
    expect(m.sent.map((x) => x.data)).toEqual([{ communityId: "c1", epochId: "e9" }, k2]);
    expect(errors.map((e) => String(e[0]))).toEqual([
      expect.stringContaining('"copyCheck":"failed"'),
    ]);
  });

  it("the recovery sweep logs a failing copy-check list and still sends its other work", async () => {
    m.copyChecks = async () => {
      throw new Error('relation "daily_posts" does not exist');
    };
    const errors: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      await expect(recoverRewardWork()).resolves.toBeUndefined();
    } finally {
      console.error = original;
    }
    expect(m.sent).toEqual([{ queue: "hold-check", data: { communityId: "c1", epochId: "e9" } }]);
    expect(errors.map((e) => String(e[0]))).toEqual([
      expect.stringContaining('"copyChecks":"failed"'),
    ]);
  });

  it("a copy-check job queues and settles its claim in its own transaction, and stops on the job's signal", async () => {
    const signal = new AbortController().signal;
    await checkDailyPostCopy(
      { communityId: "c1", contributionId: "k1" },
      { id: "j1", retryCount: 2 },
      signal,
    );
    expect(m.signals).toEqual([signal]);
    expect(m.sent).toEqual([
      {
        queue: "reward-evaluation",
        data: { communityId: "c1", target: { contributionId: "k1" } },
      },
      { queue: "daily-post-copy", data: { communityId: "c1", contributionId: "k1" } },
    ]);
    // A due post's next part raises any job of the post already waiting (match "all").
    expect(m.options).toEqual([
      { startAfter: new Date(5_000), db: { in: { tag: "tx" } } },
      { upsert: { singletonKey: "k1", db: { in: { tag: "tx" } }, priority: 1, match: "all" } },
    ]);
    // The attempt it was handed (id and retryCount), completed in the same transaction.
    const db = { in: { tag: "tx" } };
    expect(m.claims).toEqual([
      { complete: { queue: "daily-post-copy", id: "j1", data: null, options: { db } } },
      { getJobById: { queue: "daily-post-copy", id: "j1", options: { db } } },
    ]);
    expect(m.held).toEqual([true]);
  });

  // A daily post's nomination made before its reach window ends: its job comes back at that
  // instant instead of waiting for the recovery sweep.
  it("an evaluation that came before its target was ready is queued again for that instant", async () => {
    const job = { communityId: "c1", target: { nominationId: "n1" } };
    m.evaluation = {
      status: "not_ready",
      reason: "waiting_for_reach",
      retryAt: new Date(9_000),
    };
    await evaluateReward(job);
    expect(m.sent).toEqual([{ queue: "reward-evaluation", data: job }]);
    expect(m.options).toEqual([{ startAfter: new Date(9_000) }]);

    m.sent = [];
    m.evaluation = { status: "not_ready", reason: "epoch_closed" };
    await evaluateReward(job);
    expect(m.sent).toEqual([]);
  });

  it("a hold-check job runs the checks with the process's checker", async () => {
    await checkEpochHolds({ communityId: "c1", epochId: "e1" });
    expect(m.runs).toEqual([
      { db: { tag: "db" }, ref: { communityId: "c1", epochId: "e1" }, check: m.checker },
    ]);
  });
});
