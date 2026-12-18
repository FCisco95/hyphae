import {
  contributions,
  type Db,
  dailyPosts,
  epochs,
  rewardConfigs,
  rewardDecisions,
  rewardDispatches,
  rewardIntakes,
  rewardNominations,
  rewardRetrievals,
} from "@hyphae/db";
import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { RewardConfigPayload } from "./config.js";
import { COPY_ACTOR } from "./decisions.js";
import type { EvaluationTarget } from "./evaluation.js";

export interface StrandedWork {
  evaluations: { communityId: string; target: EvaluationTarget }[];
  retrievals: { communityId: string; nominationId: string; round: number }[];
  notifications: {
    communityId: string;
    contributionId: string;
    decision: typeof rewardDecisions.$inferSelect;
  }[];
}

// A message Telegram still refuses a day after the decision is abandoned; the decision stands.
export const NOTIFY_WINDOW_MS = 24 * 3_600_000;

const one = sql`1`;

// A queue insert runs after its database commit, so a crash or a failed send can strand work
// that the database says is waiting. This finds it; re-queueing is safe because every job
// re-checks under the community lock and the dispatch and retrieval rows are the idempotency.
// Work younger than `graceMs` is skipped so the sweep does not race the job its caller queued.
export async function strandedWork(
  db: Db,
  input: { now: Date; graceMs: number },
): Promise<StrandedWork> {
  const settled = new Date(input.now.getTime() - input.graceMs);

  const intakes = await db
    .select({
      communityId: rewardIntakes.communityId,
      contributionId: rewardIntakes.contributionId,
      capture: rewardIntakes.capture,
    })
    .from(rewardIntakes)
    .innerJoin(epochs, eq(epochs.id, rewardIntakes.epochId))
    .where(
      and(
        gt(epochs.closesAt, input.now),
        lte(rewardIntakes.acceptedAt, settled),
        // A daily post is not stranded before its reach window ends (intake.ts, scoreAfter): its
        // delayed job is still waiting.
        sql`coalesce((${rewardIntakes.capture} ->> 'scoreAfter')::timestamptz, ${rewardIntakes.acceptedAt}) <= ${settled.toISOString()}::timestamptz`,
        // Every decision descends from a live quality dispatch or a live new-work nomination,
        // so these two checks also exclude decided work.
        notExists(
          db
            .select({ one })
            .from(rewardDispatches)
            .where(
              and(
                eq(rewardDispatches.contributionId, rewardIntakes.contributionId),
                eq(rewardDispatches.purpose, "quality"),
                ne(rewardDispatches.state, "not_sent_proven"),
              ),
            ),
        ),
        notExists(
          db
            .select({ one })
            .from(rewardNominations)
            .where(
              and(
                eq(rewardNominations.contributionId, rewardIntakes.contributionId),
                eq(rewardNominations.kind, "new_work"),
                ne(rewardNominations.state, "withdrawn"),
              ),
            ),
        ),
      ),
    );

  // A nomination whose slot has a live dispatch is owned by that dispatch; this includes a
  // model-reported evidence gap, whose spent dispatch must not trigger retrieval.
  const noLiveSlotDispatch = notExists(
    db
      .select({ one })
      .from(rewardDispatches)
      .where(
        and(
          eq(rewardDispatches.slotId, rewardNominations.slotId),
          ne(rewardDispatches.state, "not_sent_proven"),
        ),
      ),
  );
  const nominations = await db
    .select({
      id: rewardNominations.id,
      communityId: rewardNominations.communityId,
      contributionId: rewardNominations.contributionId,
      epochId: rewardNominations.epochId,
      state: rewardNominations.state,
      payload: rewardConfigs.payload,
      capture: rewardIntakes.capture,
    })
    .from(rewardNominations)
    .innerJoin(epochs, eq(epochs.id, rewardNominations.epochId))
    .innerJoin(rewardIntakes, eq(rewardIntakes.id, rewardNominations.intakeId))
    .innerJoin(rewardConfigs, eq(rewardConfigs.id, rewardIntakes.configId))
    .where(
      and(
        inArray(rewardNominations.state, ["ready", "pending_evidence"]),
        gt(epochs.closesAt, input.now),
        lte(rewardNominations.updatedAt, settled),
        // Nor is a daily post's nomination stranded before its reach window ends: its job comes
        // back then (jobs/reward-jobs.ts evaluateReward).
        sql`coalesce((${rewardIntakes.capture} ->> 'scoreAfter')::timestamptz, ${rewardIntakes.acceptedAt}) <= ${settled.toISOString()}::timestamptz`,
        noLiveSlotDispatch,
      ),
    );

  // A daily post Organic retracted is never scored (daily-posts.ts retractDailyPost), so it is
  // never stranded. Only when a daily post is among them is daily_posts read, so a database
  // without migration 0024 is never asked.
  const daily = [...intakes, ...nominations]
    .filter((row) => (row.capture as { source?: string } | null)?.source === "organic_x_api")
    .map((row) => row.contributionId);
  const retracted = new Set(
    daily.length === 0
      ? []
      : (
          await db
            .select({ contributionId: dailyPosts.contributionId })
            .from(dailyPosts)
            .where(
              and(inArray(dailyPosts.contributionId, daily), isNotNull(dailyPosts.retractedAt)),
            )
        ).map((row) => row.contributionId),
  );
  const live = <T extends { contributionId: string }>(rows: T[]) =>
    rows.filter((row) => !retracted.has(row.contributionId));

  // A dispatch still `dispatched` past the grace lost its in-flight recheck; the re-run moves it to
  // reconciliation without a call, even after the epoch closed.
  const stale = await db
    .select({
      communityId: rewardDispatches.communityId,
      contributionId: rewardDispatches.contributionId,
      nominationId: rewardDispatches.nominationId,
    })
    .from(rewardDispatches)
    .where(
      and(eq(rewardDispatches.state, "dispatched"), lte(rewardDispatches.dispatchedAt, settled)),
    );

  // Recording a round also touches the nomination, so the grace on updatedAt covers the round.
  const retrievals: StrandedWork["retrievals"] = [];
  for (const n of live(nominations).filter((row) => row.state === "pending_evidence")) {
    const [last] = await db
      .select({ round: rewardRetrievals.round })
      .from(rewardRetrievals)
      .where(
        and(
          eq(rewardRetrievals.contributionId, n.contributionId),
          eq(rewardRetrievals.epochId, n.epochId),
        ),
      )
      .orderBy(desc(rewardRetrievals.round))
      .limit(1);
    const { retrievalRounds } = RewardConfigPayload.parse(n.payload).effort;
    if (last && last.round < retrievalRounds) {
      retrievals.push({ communityId: n.communityId, nominationId: n.id, round: last.round + 1 });
    }
  }

  // A decision's acceptedAt is its completion time under the lock. Operator corrections have no
  // dispatch and no member message to lose; the copy rule's successors are the exception, since
  // they change a post's points without the member doing anything. A superseded decision's message
  // would announce points the effective read no longer counts, so it is dropped.
  const successor = alias(rewardDecisions, "successor");
  const unnotified = await db
    .select()
    .from(rewardDecisions)
    .where(
      and(
        or(isNotNull(rewardDecisions.dispatchId), eq(rewardDecisions.correctionActor, COPY_ACTOR)),
        isNull(rewardDecisions.notifiedAt),
        lte(rewardDecisions.acceptedAt, settled),
        gt(rewardDecisions.acceptedAt, new Date(input.now.getTime() - NOTIFY_WINDOW_MS)),
        notExists(
          db.select({ one }).from(successor).where(eq(successor.predecessorId, rewardDecisions.id)),
        ),
        // A daily post Organic sent has no Telegram message to answer: Organic reads its score.
        notExists(
          db
            .select({ one })
            .from(contributions)
            .where(
              and(
                eq(contributions.id, rewardDecisions.contributionId),
                isNull(contributions.telegramMessageId),
              ),
            ),
        ),
      ),
    );

  return {
    evaluations: [
      ...live(intakes).map((i) => ({
        communityId: i.communityId,
        target: { contributionId: i.contributionId },
      })),
      ...live(nominations)
        .filter((n) => n.state === "ready")
        .map((n) => ({ communityId: n.communityId, target: { nominationId: n.id } })),
      ...stale.map((d) => ({
        communityId: d.communityId,
        target: d.nominationId
          ? { nominationId: d.nominationId }
          : { contributionId: d.contributionId },
      })),
    ],
    retrievals,
    notifications: unnotified.map((decision) => ({
      communityId: decision.communityId,
      contributionId: decision.contributionId,
      decision,
    })),
  };
}

export async function decisionNotified(db: Db, decisionId: string): Promise<boolean> {
  const [row] = await db
    .select({ notifiedAt: rewardDecisions.notifiedAt })
    .from(rewardDecisions)
    .where(eq(rewardDecisions.id, decisionId));
  if (!row) throw new Error(`reward: decision ${decisionId} missing`);
  return row.notifiedAt !== null;
}

// A newer decision of the same work exists, so this one's message would announce stale points.
export async function decisionSuperseded(db: Db, decisionId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: rewardDecisions.id })
    .from(rewardDecisions)
    .where(eq(rewardDecisions.predecessorId, decisionId))
    .limit(1);
  return row !== undefined;
}

// Returns false when another job already marked it.
export async function markNotified(db: Db, decisionId: string, now: Date): Promise<boolean> {
  const marked = await db
    .update(rewardDecisions)
    .set({ notifiedAt: now })
    .where(and(eq(rewardDecisions.id, decisionId), isNull(rewardDecisions.notifiedAt)))
    .returning({ id: rewardDecisions.id });
  return marked.length > 0;
}
