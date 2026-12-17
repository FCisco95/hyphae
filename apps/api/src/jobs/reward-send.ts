import type { Db } from "@hyphae/db";
import { submissionQueueDb } from "../member-journey/queue-db.js";
import type { CopyCheckJob } from "../rewards/copy.js";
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

// The same job to start at an instant: a job that came before its target was ready.
export const sendEvaluationAt = (job: RewardEvaluationJob, startAfter: Date) =>
  boss.send(QUEUES.rewardEvaluation, job, { startAfter });

// The same job inserted in the caller's transaction (member-journey/queue-db.ts, as the raid
// receipts do): it commits with the rows that need it, or not at all. A daily post's admission
// queues its evaluation this way.
export const sendEvaluationIn = (tx: Db, job: RewardEvaluationJob, startAfter: Date) =>
  boss.send(QUEUES.rewardEvaluation, job, { startAfter, db: submissionQueueDb(tx) });

// A daily post's copy check, at most one waiting per post (queue.ts; a duplicate answers null):
// inserted in the admission's transaction like its evaluation, by a run that hands on the rest of
// its scan in that run's transaction, and by the recovery sweep. A post due to be scored has
// priority 1 (rewards/copy.ts copyCheckPriority).
export const sendCopyCheckIn = (tx: Db, job: CopyCheckJob, priority: number) =>
  boss.send(QUEUES.dailyPostCopy, job, {
    singletonKey: job.contributionId,
    priority,
    db: submissionQueueDb(tx),
  });
// The sweep's re-send inserts the job when none waits. For a post already due it also raises
// every waiting (created or retry) job of the post to priority 1 in place; a priority is never
// lowered, so a sweep that read the clock before a post fell due leaves its jobs as they are.
export const sendCopyCheck = (job: CopyCheckJob, priority: number) =>
  priority > 0
    ? boss.upsert(QUEUES.dailyPostCopy, job, {
        singletonKey: job.contributionId,
        priority,
        match: "all",
      })
    : boss.send(QUEUES.dailyPostCopy, job, { singletonKey: job.contributionId });

export const sendRetrieval = (job: RewardRetrievalJob) =>
  boss.send(QUEUES.rewardRetrieval, job, {
    startAfter: RETRIEVAL_DELAY_SECONDS[job.round] ?? 60,
  });
