import type { Db } from "@hyphae/db";
import { submissionQueueDb } from "../member-journey/queue-db.js";
import type { CopyCheckJob } from "../rewards/copy.js";
import type { EvaluationTarget } from "../rewards/evaluation.js";
import { type JobClaim, settleClaimIn } from "./claim.js";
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

// A daily post's copy check, at most one waiting per post (queue.ts; a duplicate insert answers
// null): inserted in the admission's transaction like its evaluation, by a run that hands on the
// rest of its scan in that run's transaction, and by the recovery sweep. A post due to be scored
// has priority 1 (rewards/daily-posts.ts copyCheckPriority): its send also raises every waiting
// (created or retry) job of the post to 1 in place, whoever queued it. A priority is never
// lowered, so a sender that read the clock before the post fell due leaves its jobs as they are.
async function queueCopyCheck(
  job: CopyCheckJob,
  priority: number,
  db?: ReturnType<typeof submissionQueueDb>,
): Promise<string | null> {
  const options = { singletonKey: job.contributionId, ...(db && { db }) };
  if (priority <= 0) return boss.send(QUEUES.dailyPostCopy, job, options);
  const queued = await boss.upsert(QUEUES.dailyPostCopy, job, {
    ...options,
    priority,
    match: "all",
  });
  return queued.jobs[0] ?? null;
}
export const sendCopyCheckIn = (tx: Db, job: CopyCheckJob, priority: number) =>
  queueCopyCheck(job, priority, submissionQueueDb(tx));
export const sendCopyCheck = (job: CopyCheckJob, priority: number) => queueCopyCheck(job, priority);

// A copy-check run's claim on its job, settled in the run's transaction (claim.ts).
export const settleCopyCheckIn = (tx: Db, claim: JobClaim) =>
  settleClaimIn(boss, QUEUES.dailyPostCopy, tx, claim);

export const sendRetrieval = (job: RewardRetrievalJob) =>
  boss.send(QUEUES.rewardRetrieval, job, {
    startAfter: RETRIEVAL_DELAY_SECONDS[job.round] ?? 60,
  });
