import { contributions, rewardNominations } from "@hyphae/db";
import { eq } from "drizzle-orm";
import { GrammyError } from "grammy";
import { telegramCall } from "../bot/errors.js";
import { bot } from "../bot/index.js";
import { db } from "../db.js";
import { env } from "../env.js";
import { dueHoldChecks, holdCheckerFromEnv, runHoldChecks } from "../payout/hold-gate.js";
import { raidCardsOn } from "../raid-cards/flag.js";
import { closeEpoch, dueCloses } from "../rewards/close.js";
import {
  type CopyCheckJob,
  openCopyEpochs,
  reconcileEpoch,
  runCopyCheck,
  strandedCopyChecks,
} from "../rewards/copy.js";
import { type EvaluationTarget, type RunResult, runEvaluation } from "../rewards/evaluation.js";
import {
  decisionNotified,
  decisionSuperseded,
  markNotified,
  strandedWork,
} from "../rewards/recovery.js";
import { recordRetrieval } from "../rewards/slots.js";
import { claudeDepsFromEnv } from "../scoring/claude-client.js";
import { CLAUDE_REGISTRY } from "../scoring/claude-registry.js";
import { defaultModel } from "../scoring/default-model.js";
import { jevDepsFromEnv } from "../scoring/jev-config.js";
import { JEV_REGISTRY } from "../scoring/jev-registry.js";
import { callRewardModel, REWARD_CALL_TIMEOUT_MS } from "../scoring/run.js";
import { captureLimitations, fetchPost } from "../x/oembed.js";
import { lockScoreMessages } from "./payout-hint.js";
import { boss, QUEUES } from "./queue.js";
import { type RewardOutcome, rewardMessage } from "./reward-message.js";
import {
  type RewardEvaluationJob,
  type RewardRetrievalJob,
  sendCopyCheck,
  sendCopyCheckIn,
  sendEvaluation,
  sendEvaluationAt,
  sendEvaluationIn,
  sendRetrieval,
} from "./reward-send.js";
import { loadScoreTarget, scoreTarget, scoreText } from "./score-route.js";
import { enqueueDueSettles } from "./settle-jobs.js";

// The senders live in reward-send.ts (no bot import); re-exported so every name stays here too.
export {
  RETRIEVAL_DELAY_SECONDS,
  type RewardEvaluationJob,
  type RewardRetrievalJob,
  sendEvaluation,
  sendRetrieval,
} from "./reward-send.js";

export interface RewardCloseJob {
  communityId: string;
  epochId: string;
}
export interface HoldCheckJob {
  communityId: string;
  epochId: string;
}
export interface RewardNotifyJob {
  communityId: string;
  contributionId: string;
  text: string;
  // Set for a decision's message, which is marked sent so the recovery sweep can resend it.
  decisionId?: string;
}

// Built once at boot: a bad Jev configuration stops the worker instead of stranding dispatches.
const jev = jevDepsFromEnv(env, JEV_REGISTRY);
const claude = claudeDepsFromEnv(env, CLAUDE_REGISTRY);

// Longer than one provider call can take, so an older dispatch cannot be a live call.
const RECONCILIATION_HORIZON_MS = REWARD_CALL_TIMEOUT_MS + 3.5 * 60_000;

async function contributionOf(target: EvaluationTarget): Promise<string> {
  if ("contributionId" in target) return target.contributionId;
  const [row] = await db
    .select({ contributionId: rewardNominations.contributionId })
    .from(rewardNominations)
    .where(eq(rewardNominations.id, target.nominationId));
  if (!row) throw new Error(`reward: nomination ${target.nominationId} missing`);
  return row.contributionId;
}

function outcomeOf(result: RunResult): RewardOutcome | null {
  if (result.status === "completed") return result.created ? result : null;
  if (result.status === "pending_evidence") return result;
  if (result.status === "pending_reconciliation") return { status: "pending_reconciliation" };
  return null;
}

// A part of a daily post's cross-week copy check, on its own queue apart from scoring.
export async function checkDailyPostCopy(job: CopyCheckJob, signal?: AbortSignal): Promise<void> {
  const result = await runCopyCheck(db, job, {
    signal,
    sendEvaluationIn,
    sendCopyCheckIn,
  });
  console.log(JSON.stringify({ job: "daily-post-copy", ...job, result }));
}

export async function evaluateReward(job: RewardEvaluationJob): Promise<void> {
  const result = await runEvaluation(db, job, {
    model: defaultModel.id,
    horizonMs: RECONCILIATION_HORIZON_MS,
    call: (prompt, purpose) => callRewardModel(prompt, purpose, defaultModel),
    ...(jev && { jev }),
    ...(claude && { claude }),
  });
  console.log(JSON.stringify({ job: "reward-evaluation", ...job, status: result.status }));
  if (result.status === "in_flight") {
    await sendEvaluation(job, Math.ceil(result.recheckAfterMs / 1000));
    return;
  }
  // A job that came before its target could be scored (a daily post's nomination made before the
  // reach window ends) comes back at that instant, not only on the recovery sweep.
  if (result.status === "not_ready" && result.retryAt) {
    await sendEvaluationAt(job, result.retryAt);
    return;
  }
  const outcome = outcomeOf(result);
  if (!outcome) return;
  const contributionId = await contributionOf(job.target);
  await boss.send(QUEUES.rewardNotify, {
    communityId: job.communityId,
    contributionId,
    text: rewardMessage(outcome, `${env.PUBLIC_WEB_URL}/x/${contributionId}`),
    ...(result.status === "completed" && { decisionId: result.decision.id }),
  } satisfies RewardNotifyJob);
}

export async function retrieveEvidence(job: RewardRetrievalJob): Promise<void> {
  const [row] = await db
    .select({ url: contributions.url })
    .from(rewardNominations)
    .innerJoin(contributions, eq(contributions.id, rewardNominations.contributionId))
    .where(eq(rewardNominations.id, job.nominationId));
  if (!row) throw new Error(`reward: nomination ${job.nominationId} missing`);
  const limitations = row.url ? captureLimitations(await fetchPost(row.url)) : [];
  const result = await recordRetrieval(db, { ...job, limitations });
  console.log(JSON.stringify({ job: "reward-retrieval", ...job, status: result.status }));
  if (result.status === "ready") {
    await sendEvaluation({
      communityId: job.communityId,
      target: { nominationId: job.nominationId },
    });
  } else if (result.status === "pending" && result.nextRound) {
    await sendRetrieval({ ...job, round: result.nextRound });
  }
}

// Longer than the reconciliation horizon and the last retrieval delay, so the sweep does not
// duplicate a job that is merely waiting.
const RECOVERY_GRACE_MS = 10 * 60_000;
// A copy check's re-send adds at most one created job per post (the queue keeps one; retries of
// earlier failed runs may wait beside it, and every run of a post is serialized and idempotent:
// rewards/copy.ts runCopyCheck), so its grace is short: a post admitted minutes before its week
// closes can still get a sweep, which runs every five minutes. A backstop, not a guarantee.
export const COPY_CHECK_GRACE_MS = 60_000;

// Scheduled sweep: re-queues work whose queue insert was lost after its commit (F1–F3). The
// jobs it sends are sent without delay; each one re-checks its state under the community lock.
export async function recoverRewardWork(): Promise<void> {
  const now = new Date();
  const closes = await dueCloses(db, now);
  for (const job of closes) await boss.send(QUEUES.rewardClose, job satisfies RewardCloseJob);
  const holds = await dueHoldChecks(db, now);
  for (const job of holds) await boss.send(QUEUES.holdCheck, job satisfies HoldCheckJob);
  // The settle loop: one job per community under a payout policy; the job itself decides whether
  // an epoch is due. Isolated: before migration 0023 is applied its tables do not exist, and a
  // failure here must not stop the closes, hold checks and stranded work around it.
  const settles = await enqueueDueSettles().catch((e: unknown) => {
    console.error(JSON.stringify({ job: "reward-recovery", settles: "failed", error: String(e) }));
    return 0;
  });
  // Settles what a budget-limited reconciliation left, before the messages below are chosen.
  // One epoch that fails to reconcile must not stop the closes, retries and messages around it.
  for (const epoch of await openCopyEpochs(db, now)) {
    await reconcileEpoch(db, epoch).catch((e: unknown) =>
      console.error(
        JSON.stringify({
          job: "reward-recovery",
          copyReconcile: "failed",
          ...epoch,
          error: String(e),
        }),
      ),
    );
  }
  // Daily posts whose copy check was lost; isolated like the settles, so a failure here never
  // stops the work around it.
  const copyChecks = await strandedCopyChecks(db, { now, graceMs: COPY_CHECK_GRACE_MS }).catch(
    (e: unknown) => {
      console.error(
        JSON.stringify({ job: "reward-recovery", copyChecks: "failed", error: String(e) }),
      );
      return [];
    },
  );
  // One failed send must not stop the others or the work below.
  for (const { job, priority } of copyChecks) {
    await sendCopyCheck(job, priority).catch((e: unknown) =>
      console.error(
        JSON.stringify({ job: "reward-recovery", copyCheck: "failed", ...job, error: String(e) }),
      ),
    );
  }
  const work = await strandedWork(db, { now, graceMs: RECOVERY_GRACE_MS });
  for (const job of work.evaluations) await sendEvaluation(job);
  for (const job of work.retrievals) await boss.send(QUEUES.rewardRetrieval, job);
  for (const { communityId, contributionId, decision } of work.notifications) {
    await boss.send(QUEUES.rewardNotify, {
      communityId,
      contributionId,
      text: rewardMessage(
        { status: "completed", decision },
        `${env.PUBLIC_WEB_URL}/x/${contributionId}`,
      ),
      decisionId: decision.id,
    } satisfies RewardNotifyJob);
  }
  console.log(
    JSON.stringify({
      job: "reward-recovery",
      evaluations: work.evaluations.length,
      retrievals: work.retrievals.length,
      notifications: work.notifications.length,
      closes: closes.length,
      holdChecks: holds.length,
      copyChecks: copyChecks.length,
      settles,
    }),
  );
}

// The cutoff is the scheduled closesAt whenever this runs; a job that fires early is a no-op.
export async function closeRewardEpoch(job: RewardCloseJob): Promise<void> {
  const result = await closeEpoch(db, job);
  console.log(
    JSON.stringify({
      job: "reward-close",
      ...job,
      status: result.status,
      ...(result.status === "closed" && {
        created: result.created,
        entries: result.entries.length,
      }),
    }),
  );
  // The hold gate decides whether this epoch is a paid one; for any other it does nothing.
  if (result.status === "closed") await boss.send(QUEUES.holdCheck, job satisfies HoldCheckJob);
}

const holdChecker = holdCheckerFromEnv(env);

export async function checkEpochHolds(job: HoldCheckJob): Promise<void> {
  const result = await runHoldChecks(db, job, { check: holdChecker });
  console.log(JSON.stringify({ job: "hold-check", ...job, ...result }));
}

// At least once: a crash between Telegram's accept and the commit of the mark sends the message
// again. A decision's message is read, sent and marked under its member and epoch's lock.
export async function notifyReward(job: RewardNotifyJob): Promise<void> {
  const { decisionId } = job;
  // A message for a decision that a newer one has replaced would announce stale points.
  if (
    decisionId &&
    ((await decisionNotified(db, decisionId)) || (await decisionSuperseded(db, decisionId)))
  ) {
    return;
  }
  const target = scoreTarget(await loadScoreTarget(db, job.contributionId), raidCardsOn());
  // A daily post Organic sent has no Telegram message to answer; Organic reads its score. The
  // recovery sweep never re-sends these (rewards/recovery.ts).
  if (!target) {
    console.log(
      JSON.stringify({
        job: "reward-notify",
        contributionId: job.contributionId,
        status: "no_telegram",
      }),
    );
    return;
  }
  const send = () =>
    telegramCall(bot.token, async () => {
      try {
        await bot.api.sendMessage(target.chatId, scoreText(target, job.text), {
          ...(target.replyTo !== null && {
            reply_parameters: { message_id: target.replyTo, allow_sending_without_reply: true },
          }),
          link_preview_options: { is_disabled: true },
        });
      } catch (e) {
        // A member who blocked the bot cannot be reached privately; the score stays on its public
        // page, and a retry would only hit the same wall.
        if (target.private && e instanceof GrammyError && e.error_code === 403) {
          console.log(
            JSON.stringify({
              job: "reward-notify",
              contributionId: job.contributionId,
              status: "private_unreachable",
            }),
          );
          return;
        }
        throw e;
      }
    });
  if (!decisionId) {
    await send();
    return;
  }
  await db.transaction(async (tx) => {
    await lockScoreMessages(tx, decisionId);
    // A copy of this job may have sent the message while this one waited for the lock.
    if ((await decisionNotified(tx, decisionId)) || (await decisionSuperseded(tx, decisionId))) {
      return;
    }
    await send();
    await markNotified(tx, decisionId, new Date());
  });
}
