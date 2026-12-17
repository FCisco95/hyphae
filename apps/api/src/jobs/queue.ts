import { PgBoss } from "pg-boss";
import { env } from "../env.js";
import { GATE_READY_QUEUE_OPTIONS } from "../payout/gate-ready-notify.js";

export const QUEUES = {
  score: "score",
  rewardEvaluation: "reward-evaluation",
  dailyPostCopy: "daily-post-copy",
  rewardRetrieval: "reward-retrieval",
  rewardNotify: "reward-notify",
  rewardRecovery: "reward-recovery",
  rewardClose: "reward-close",
  holdCheck: "hold-check",
  payoutSettle: "payout-settle",
  gateReady: "gate-ready",
} as const;

export const boss = new PgBoss({
  connectionString: env.DATABASE_URL,
  schema: "pgboss",
  application_name: "hyphae",
});
boss.on("error", (err) => console.error("pg-boss", err));

export async function startQueue() {
  await boss.start();
  // Every model call is money: few retries, backed off, and a job that hangs on a provider
  // outage is released after two minutes instead of pg-boss's 15-minute default.
  await boss.createQueue(QUEUES.score, {
    retryLimit: 3,
    retryDelay: 5,
    retryBackoff: true,
    expireInSeconds: 120,
  });
  // A reward evaluation job never calls the provider twice (runEvaluation), so pg-boss retries are
  // safe; expiry exceeds the 90 s call timeout so a live call is not failed underneath itself.
  await boss.createQueue(QUEUES.rewardEvaluation, {
    retryLimit: 3,
    retryDelay: 30,
    retryBackoff: true,
    expireInSeconds: 180,
  });
  // A daily post's cross-week copy check (rewards/copy.ts runCopyCheck): at most one job waiting
  // and one running per post (stately, singletonKey = its contribution), so a running part can
  // queue the next and the sweep's re-send never piles up; one worker consumer, apart from
  // scoring. Each run reads a bounded part of the history under statement and lock timeouts; the
  // job's signal stops a run past its expiry between pages, but delivery is at least once and a run
  // may still commit after it (runCopyCheck is correct either way). A failed run is retried soon,
  // without backing off, since a post near the close has little time.
  await boss.createQueue(QUEUES.dailyPostCopy, {
    policy: "stately",
    retryLimit: 5,
    retryDelay: 5,
    expireInSeconds: 120,
  });
  await boss.createQueue(QUEUES.rewardRetrieval, { retryLimit: 2, expireInSeconds: 60 });
  // Telegram delivery retries on its own; a failed message never re-runs scoring.
  await boss.createQueue(QUEUES.rewardNotify, {
    retryLimit: 5,
    retryDelay: 10,
    retryBackoff: true,
    expireInSeconds: 30,
  });
  // A failed sweep is not retried: the next scheduled run repeats it.
  await boss.createQueue(QUEUES.rewardRecovery, { retryLimit: 0, expireInSeconds: 60 });
  // Close is idempotent and must happen: retry until it does, and the sweep re-sends it anyway.
  await boss.createQueue(QUEUES.rewardClose, {
    retryLimit: 5,
    retryDelay: 30,
    retryBackoff: true,
    expireInSeconds: 120,
  });
  // One job checks every candidate of an epoch, each read bounded by the SDK's 4 s deadline per
  // provider; failed or uncertain checks are retried by the sweep, not by piling up jobs.
  await boss.createQueue(QUEUES.holdCheck, {
    retryLimit: 2,
    retryDelay: 60,
    expireInSeconds: 600,
  });
  // One settle job queued or active per community (singletonKey): two runs deciding the same
  // epoch would fight over the decision row. The sweep re-sends it every five minutes anyway.
  await boss.createQueue(QUEUES.payoutSettle, {
    policy: "exclusive",
    retryLimit: 1,
    retryDelay: 60,
    expireInSeconds: 300,
  });
  // The operator's gate-ready message: one job per epoch under an id derived from the epoch.
  await boss.createQueue(QUEUES.gateReady, GATE_READY_QUEUE_OPTIONS);
  return boss;
}
