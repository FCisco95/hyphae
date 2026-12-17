import { deliverGateReadyJob } from "./jobs/gate-ready-jobs.js";
import { QUEUES, startQueue } from "./jobs/queue.js";
import {
  checkDailyPostCopy,
  checkEpochHolds,
  closeRewardEpoch,
  evaluateReward,
  type HoldCheckJob,
  notifyReward,
  type RewardCloseJob,
  type RewardEvaluationJob,
  type RewardNotifyJob,
  type RewardRetrievalJob,
  recoverRewardWork,
  retrieveEvidence,
} from "./jobs/reward-jobs.js";
import { notifyScoringFailed, type ScoreJob, scoreContribution } from "./jobs/score.js";
import { type PayoutSettleJob, settlePayouts } from "./jobs/settle-jobs.js";
import type { GateReadyJob } from "./payout/gate-ready.js";
import type { CopyCheckJob } from "./rewards/copy.js";

const boss = await startQueue();

const workOptions = { batchSize: 1, includeMetadata: true } as const;
await boss.work<ScoreJob, unknown, typeof workOptions>(QUEUES.score, workOptions, async ([job]) => {
  if (!job) return;
  try {
    await scoreContribution(job.data);
  } catch (err) {
    console.error("score: failed", { job: job.id, attempt: job.retryCount + 1, err });
    if (job.retryCount >= job.retryLimit) {
      await notifyScoringFailed(job.data.contributionId).catch(() => {});
    }
    throw err;
  }
});

await boss.work<RewardEvaluationJob>(QUEUES.rewardEvaluation, { batchSize: 1 }, async ([job]) => {
  if (job) await evaluateReward(job.data);
});
// One consumer: copy-check parts run one at a time, apart from the evaluations above. A part
// commits only with its attempt's claim (retryCount needs the job's metadata).
await boss.work<CopyCheckJob, unknown, typeof workOptions>(
  QUEUES.dailyPostCopy,
  workOptions,
  async ([job]) => {
    if (job) {
      await checkDailyPostCopy(job.data, { id: job.id, retryCount: job.retryCount }, job.signal);
    }
  },
);
await boss.work<RewardRetrievalJob>(QUEUES.rewardRetrieval, { batchSize: 1 }, async ([job]) => {
  if (job) await retrieveEvidence(job.data);
});
await boss.work<RewardNotifyJob>(QUEUES.rewardNotify, { batchSize: 1 }, async ([job]) => {
  if (job) await notifyReward(job.data);
});
await boss.work<RewardCloseJob>(QUEUES.rewardClose, { batchSize: 1 }, async ([job]) => {
  if (job) await closeRewardEpoch(job.data);
});
await boss.work<HoldCheckJob>(QUEUES.holdCheck, { batchSize: 1 }, async ([job]) => {
  if (job) await checkEpochHolds(job.data);
});
await boss.work<PayoutSettleJob>(QUEUES.payoutSettle, { batchSize: 1 }, async ([job]) => {
  if (job) await settlePayouts(job.data);
});
await boss.work<GateReadyJob>(QUEUES.gateReady, { batchSize: 1 }, async ([job]) => {
  if (job) await deliverGateReadyJob(job.data);
});
await boss.work(QUEUES.rewardRecovery, { batchSize: 1 }, recoverRewardWork);
await boss.schedule(QUEUES.rewardRecovery, "*/5 * * * *");

console.log(`worker: consuming ${Object.values(QUEUES).join(", ")}`);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, async () => {
    await boss.stop({ graceful: true, timeout: 20_000 });
    process.exit(0);
  });
}
