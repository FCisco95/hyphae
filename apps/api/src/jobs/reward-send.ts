import type { Db } from "@hyphae/db";
import { submissionQueueDb } from "../member-journey/queue-db.js";
import type { EvaluationTarget } from "../rewards/evaluation.js";
import { boss, QUEUES } from "./queue.js";

// The reward job senders, apart from the runner (reward-jobs.ts) so the bot's /submit and /effort
// can queue work without loading the runner, which imports bot/index.ts: that was an import cycle
// (AGENTS.md, Code gotchas). The runner re-exports all of this unchanged.

export interface RewardEvaluationJob {
  communityId: string;
  target: EvaluationTarget;
}
export interface RewardRetrievalJob {
  communityId: string;
  nominationId: string;
  round: number;
}

// O2: round 2 one minute after round 1, round 3 five minutes after round 2.
export const RETRIEVAL_DELAY_SECONDS: Record<number, number> = { 2: 60, 3: 300 };

// Duplicate jobs are harmless: the dispatch and retrieval rows, not the queue, make these
// idempotent, so the queues keep pg-boss's standard policy.
export const sendEvaluation = (job: RewardEvaluationJob, startAfter?: number) =>
  boss.send(QUEUES.rewardEvaluation, job, startAfter ? { startAfter } : {});

// The same job inserted in the caller's transaction (member-journey/queue-db.ts, as the raid
// receipts do): it commits with the rows that need it, or not at all. A daily post's admission
// queues its evaluation this way.
export const sendEvaluationIn = (tx: Db, job: RewardEvaluationJob, startAfter: number) =>
  boss.send(QUEUES.rewardEvaluation, job, {
    ...(startAfter ? { startAfter } : {}),
    db: submissionQueueDb(tx),
  });

export const sendRetrieval = (job: RewardRetrievalJob) =>
  boss.send(QUEUES.rewardRetrieval, job, {
    startAfter: RETRIEVAL_DELAY_SECONDS[job.round] ?? 60,
  });
