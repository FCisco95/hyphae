import {
  copyKey,
  type DailyPostRules,
  exactPoints,
  NO_REACH_BPS,
  namesTicker,
  reachBps,
} from "@hyphae/core";
import {
  communities,
  contributions,
  type Db,
  dailyPostReach,
  dailyPosts,
  epochs,
  raidSubmissionReceipts,
  rewardConfigs,
  rewardDecisions,
  rewardDispatches,
  rewardIntakes,
  tasks,
} from "@hyphae/db";
import { and, count, desc, eq, isNull, lte, ne, sql } from "drizzle-orm";
import {
  type DailyPostAccepted,
  type DailyPostError,
  type DailyPostReachAnswer,
  type DailyPostRequest,
  type DailyPostRetraction,
  type DailyPostRetractionAnswer,
  type DailyPostStatus,
  MAX_DAILY_POSTS_PER_WEEK,
  POST_MAX_AGE_MS,
  POSTED_AT_TOLERANCE_MS,
  REACH_MAX_DELAY_MS,
  type ReachSnapshot,
  X_ACCOUNT_MIN_AGE_MS,
  xIdTimeMs,
} from "../integrations/daily-posts-contract.js";
import { ensureOrganicMember, findOrganicMember } from "../member-journey/ensure-member.js";
import { readOnly } from "../pg.js";
import { admissionConfigId } from "./amendment.js";
import {
  dbClock,
  ensureEpochAt,
  latestEpoch,
  lockCommunity,
  RewardConfigPayload,
  type RewardDeps,
  withCommunityLock,
} from "./config.js";
import type { CopyCheckJob } from "./copy.js";
import type { EvaluationTarget } from "./evaluation.js";
import {
  admitUnderLock,
  artifactKeyFor,
  type Capture,
  type RewardIntake,
  scoreAfterOf,
} from "./intake.js";

// A member's daily post, forwarded by Organic (contract addendum 2026-12-17). Organic checked it;
// Hyphae repeats what the request itself shows, admits it taskless (no timing decay) into the
// week open now, and scores it after `scoreAfter` so its reach can count. Every rule here applies
// only under a pinned rubric with daily-post rules; nothing else in scoring changes.

export type Refusal = { status: 400 | 403 | 404 | 409; error: DailyPostError };
export type Answer<T, S extends 200 | 201> = { status: S; body: T } | Refusal;

const fail = (status: Refusal["status"], error: DailyPostError): Refusal => ({ status, error });
const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
// A reach snapshot or a post may be this far ahead of Hyphae's clock (two clocks, one minute).
const CLOCK_SKEW_MS = 60_000;
// The reach bonus counts the views of a post's first 24 hours (MYCEL 1.4.0).
const REACH_WINDOW_MS = DAY_MS;

// A JS instant in the A3 microsecond form the read API uses.
export const usOf = (d: Date) => d.toISOString().replace("Z", "000Z");

// The display task text for a day. Public: it says what the task is, not how it scores.
export const DAILY_TASK_BRIEF =
  "Daily post: one original post on X a day about the coin, in your own words, sent through Organic. Scored about a day later; no timing decay.";

// The community's daily-post task for the UTC day of `now` (kind `open`, no target post, never
// announced; daily-task.ts), created by the first daily post of that day under the community lock
// and listed with the open raids (http/read-raids.ts). For display only: a daily post is admitted
// taskless, so the task never times it.
export async function ensureDailyTask(tx: Db, communityId: string, now: Date): Promise<string> {
  const opensAt = new Date(Math.floor(now.getTime() / DAY_MS) * DAY_MS);
  await tx
    .insert(tasks)
    .values({
      communityId,
      kind: "open",
      status: "open",
      brief: DAILY_TASK_BRIEF,
      opensAt,
      closesAt: new Date(opensAt.getTime() + DAY_MS),
      telegramMessageId: null,
    })
    .onConflictDoNothing();
  const [task] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(
        eq(tasks.communityId, communityId),
        eq(tasks.kind, "open"),
        isNull(tasks.targetUrl),
        isNull(tasks.telegramMessageId),
        eq(tasks.opensAt, opensAt),
      ),
    );
  if (!task) throw new Error(`daily-post: no open task for ${opensAt.toISOString()}`);
  return task.id;
}

// scoreAfterMinutes after admission, or closeMarginMinutes before the week closes if that is
// sooner, never before admission: a post admitted late in the week is still scored inside it.
// Admission refuses the last closeMarginMinutes (week_closing), so the margin always falls after it.
export function scoreAfterFor(now: Date, closesAt: Date, rules: DailyPostRules): Date {
  const wait = now.getTime() + rules.scoreAfterMinutes * MINUTE_MS;
  const margin = closesAt.getTime() - rules.closeMarginMinutes * MINUTE_MS;
  return new Date(Math.max(now.getTime(), Math.min(wait, margin)));
}

// What the request shows about its own post, checked against Hyphae's clock.
function timingRefusal(request: DailyPostRequest, now: Date): Refusal | null {
  const postedAt = Date.parse(request.posted_at);
  if (Math.abs(postedAt - xIdTimeMs(request.x_post_id)) > POSTED_AT_TOLERANCE_MS)
    return fail(400, "posted_at_mismatch");
  if (now.getTime() - postedAt > POST_MAX_AGE_MS || postedAt - now.getTime() > CLOCK_SKEW_MS)
    return fail(400, "post_too_old");
  const utcDay = Math.floor(postedAt / DAY_MS);
  const localDay = Date.parse(`${request.local_date}T00:00:00Z`) / DAY_MS;
  if (Math.abs(localDay - utcDay) > 1) return fail(400, "local_date_mismatch");
  // The account's own id says when it was made (a snowflake); a pre-snowflake id reads as 2010.
  if (xIdTimeMs(request.x_author_id) > postedAt - X_ACCOUNT_MIN_AGE_MS)
    return fail(400, "x_account_too_new");
  return null;
}

function reachRefusal(snapshot: ReachSnapshot, postedAt: Date, now: Date): Refusal | null {
  const measured = Date.parse(snapshot.measured_at);
  if (measured < postedAt.getTime() || measured - now.getTime() > CLOCK_SKEW_MS)
    return fail(400, "bad_request");
  return null;
}

const reachValues = (snapshot: ReachSnapshot) => ({
  impressions: BigInt(snapshot.impressions),
  likes: BigInt(snapshot.likes),
  reposts: BigInt(snapshot.reposts),
  replies: BigInt(snapshot.replies),
  measuredAt: new Date(snapshot.measured_at),
});

async function replayOf(
  tx: Db,
  communityId: string,
  key: string,
  hash: string,
): Promise<Answer<DailyPostAccepted, 201> | undefined> {
  const [row] = await tx
    .select({ hash: dailyPosts.requestHash, response: dailyPosts.response })
    .from(dailyPosts)
    .where(and(eq(dailyPosts.communityId, communityId), eq(dailyPosts.idempotencyKey, key)));
  if (!row) return undefined;
  if (row.hash !== hash) return fail(409, "idempotency_conflict");
  return { status: 201, body: row.response as DailyPostAccepted };
}

// The longest daily post the copy rule compares, in copyKey characters (copy.ts): admission
// refuses a longer one, so every daily post is compared whole.
export const DAILY_POST_COPY_CHARS = 4_000;

// A post due to be scored goes before the others in the copy-check queue: its evaluation waits
// only on that answer (copy.ts runCopyCheck).
export const copyCheckPriority = (scoreAfter: Date, now: Date) =>
  scoreAfter.getTime() <= now.getTime() ? 1 : 0;

// Queues an admitted post's evaluation inside the admission's own transaction, to start at
// `startAfter`, an instant (reward-send.ts sendEvaluationIn), and answers the job's id or null
// when the queue took none. The post and its job commit together or not at all: a post admitted
// minutes before the week closes cannot lose its score to a queue insert lost after the commit,
// which the recovery sweep would find only after the close. An instant, not a delay: the queue
// counts a delay from its transaction's start, before the community lock was waited for.
export type QueueEvaluationIn = (
  tx: Db,
  job: { communityId: string; target: EvaluationTarget },
  startAfter: Date,
) => Promise<string | null>;

// Queues the post's cross-week copy check the same way, to run now on its own queue (copy.ts
// runCopyCheck; jobs/reward-send.ts sendCopyCheckIn), when its configuration has the copy rule.
export type QueueCopyCheckIn = (
  tx: Db,
  job: CopyCheckJob,
  priority: number,
) => Promise<string | null>;

export interface AdmitDailyPostInput {
  communityId: string;
  keyId: string;
  request: DailyPostRequest;
  // sha256 of the request's canonical JSON without its reach (integrations/daily-posts.ts
  // dailyPostRequestHash): the idempotency key answers only the same post, and a retry that
  // carries a fresher view count is the same request.
  requestHash: string;
  // Absent only in tests that run the evaluation and the copy check themselves.
  queue?: QueueEvaluationIn;
  queueCopyCheck?: QueueCopyCheckIn;
}

// The intake is returned only when this call admitted the post (a replay queues nothing).
export type DailyPostAdmission =
  | { status: 201; body: DailyPostAccepted; intake: RewardIntake | null }
  | Refusal;

export async function admitDailyPost(
  db: Db,
  input: AdmitDailyPostInput,
  deps: RewardDeps = {},
): Promise<DailyPostAdmission> {
  const { request, communityId } = input;
  return withCommunityLock(db, communityId, deps, async (tx, community, now) => {
    const replay = await replayOf(tx, communityId, request.idempotency_key, input.requestHash);
    if (replay) return replay.status === 201 ? { ...replay, intake: null } : replay;
    const timing = timingRefusal(request, now);
    if (timing) return timing;
    if (request.reach) {
      const bad = reachRefusal(request.reach, new Date(request.posted_at), now);
      if (bad) return bad;
    }

    if (community.rewardIntakePausedAt) return fail(403, "intake_paused");
    const latest = await latestEpoch(tx, communityId);
    if (latest && !latest.rewardConfigId) return fail(403, "not_open");
    const epoch = await ensureEpochAt(tx, communityId, now, now);
    if (!epoch) return fail(403, "not_open");
    const [config] = await tx
      .select({ payload: rewardConfigs.payload })
      .from(rewardConfigs)
      .where(eq(rewardConfigs.id, await admissionConfigId(tx, epoch, now)));
    if (!config) throw new Error(`daily-post: epoch ${epoch.id} config missing`);
    const payload = RewardConfigPayload.parse(config.payload);
    const { rubric } = payload;
    if (!rubric.dailyPost || !rubric.ticker) return fail(403, "daily_posts_not_enabled");
    // In the week's last closeMarginMinutes a post would be scored at once with almost no views.
    // It is refused with nothing written; Organic sends the same request again once the week has
    // turned (inside POST_MAX_AGE_MS), and it is admitted into the new week with a full day.
    const closing = epoch.closesAt.getTime() - rubric.dailyPost.closeMarginMinutes * MINUTE_MS;
    if (now.getTime() >= closing) return fail(409, "week_closing");
    if (!namesTicker(request.text, rubric.ticker)) return fail(400, "no_ticker");
    // The copy rule compares a daily post whole (copy.ts DAILY_POST_COPY_CHARS).
    const copyLength = copyKey(request.text).chars.length;
    if (copyLength > DAILY_POST_COPY_CHARS) return fail(400, "bad_request");

    // Every refusal comes before anything is written, so a refused request leaves no member,
    // task or row behind.
    const identity = { communityId, organicUserId: request.organic_user_id };
    const known = await findOrganicMember(tx, identity);
    const [otherOwner] = await tx
      .select({ id: dailyPosts.id })
      .from(dailyPosts)
      .where(
        and(
          eq(dailyPosts.communityId, communityId),
          eq(dailyPosts.xAuthorId, request.x_author_id),
          known ? ne(dailyPosts.memberId, known.id) : undefined,
        ),
      )
      .limit(1);
    if (otherOwner) return fail(409, "x_account_taken");
    if (known) {
      const [sameDay] = await tx
        .select({ id: dailyPosts.id })
        .from(dailyPosts)
        .where(and(eq(dailyPosts.memberId, known.id), eq(dailyPosts.localDate, request.local_date)))
        .limit(1);
      if (sameDay) return fail(409, "daily_limit");
      // A local day may start up to 14 hours from the UTC one, so local dates alone would let
      // a member fit more than one post into a UTC day. Hyphae's own bound is per reward week,
      // the eight local days a week touches; a retracted post still counts, as it does for its
      // local day.
      const [week] = await tx
        .select({ posts: count() })
        .from(dailyPosts)
        .innerJoin(rewardIntakes, eq(rewardIntakes.contributionId, dailyPosts.contributionId))
        .where(and(eq(dailyPosts.memberId, known.id), eq(rewardIntakes.epochId, epoch.id)));
      if ((week?.posts ?? 0) >= MAX_DAILY_POSTS_PER_WEEK) return fail(409, "weekly_limit");
    }
    // An X post is admitted once in a community, whichever route sent it first: a reward
    // intake, a raid receipt, or a contribution the legacy lane stored before the reward weeks
    // began (no intake), found by the status id at the end of its stored X URL.
    const artifactKey = artifactKeyFor({ statusId: request.x_post_id });
    const [samePost] = await tx
      .select({ id: rewardIntakes.id })
      .from(rewardIntakes)
      .where(
        and(
          eq(rewardIntakes.communityId, communityId),
          eq(rewardIntakes.artifactKey, artifactKey),
          isNull(rewardIntakes.reentryOf),
        ),
      )
      .limit(1);
    const [sameReceipt] = samePost
      ? []
      : await tx
          .select({ id: raidSubmissionReceipts.id })
          .from(raidSubmissionReceipts)
          .where(
            and(
              eq(raidSubmissionReceipts.communityId, communityId),
              eq(raidSubmissionReceipts.artifactKey, artifactKey),
            ),
          )
          .limit(1);
    // x_post_id is digits only (XId), so the pattern carries no other regex.
    const [sameUrl] =
      samePost || sameReceipt
        ? []
        : await tx
            .select({ id: contributions.id })
            .from(contributions)
            .where(
              and(
                eq(contributions.communityId, communityId),
                sql`${contributions.url} ~ ${`/status/${request.x_post_id}([/?#]|$)`}`,
              ),
            )
            .limit(1);
    if (samePost || sameReceipt || sameUrl) return fail(409, "duplicate_post");

    const member = known ?? (await ensureOrganicMember(tx, identity));
    const taskId = await ensureDailyTask(tx, communityId, now);
    const scoreAfter = scoreAfterFor(now, epoch.closesAt, rubric.dailyPost);
    const admitted = await admitUnderLock(tx, community, now, {
      communityId,
      memberId: member.id,
      taskId: null,
      contribution: {
        kind: "post",
        url: `https://x.com/${request.x_handle}/status/${request.x_post_id}`,
        text: request.text,
        oembed: null,
        telegramMessageId: null,
      },
      // The same identity a Telegram submission of this post would have, so either route admits
      // an X post once.
      artifactKey,
      idempotencyKey: `organic-daily:${request.idempotency_key}`,
      capture: {
        source: "organic_x_api",
        capturedAt: now.toISOString(),
        // X's API gives the text; attached media is never read.
        limitations: ["text_only"],
        scoreAfter: scoreAfter.toISOString(),
      },
    });
    // Every refusal was checked above under the same lock; anything else is a bug, and the throw
    // rolls back the member and task written for it.
    if (admitted.status !== "admitted" || !admitted.created) {
      throw new Error(`daily-post: admission ended ${admitted.status} after its own checks`);
    }
    const { intake } = admitted;
    const body: DailyPostAccepted = {
      contribution_id: intake.contributionId,
      state: "pending",
      epoch_index: epoch.index,
      scores_after: usOf(scoreAfter),
      task_id: taskId,
    };
    const [post] = await tx
      .insert(dailyPosts)
      .values({
        communityId,
        memberId: member.id,
        contributionId: intake.contributionId,
        taskId,
        idempotencyKey: request.idempotency_key,
        requestHash: input.requestHash,
        keyId: input.keyId,
        organicUserId: request.organic_user_id,
        localDate: request.local_date,
        xPostId: request.x_post_id,
        xAuthorId: request.x_author_id,
        xHandle: request.x_handle,
        postedAt: new Date(request.posted_at),
        response: body,
        copyLength,
        createdAt: now,
      })
      .returning({ id: dailyPosts.id });
    if (!post) throw new Error("daily-post: insert returned nothing");
    if (request.reach) {
      await tx.insert(dailyPostReach).values({
        dailyPostId: post.id,
        ...reachValues(request.reach),
        receivedAt: now,
        beforeScore: true,
      });
    }
    // Last, so a failed or refused insert rolls back everything above and Organic's retry starts
    // afresh.
    if (input.queue) {
      const job = await input.queue(
        tx,
        { communityId, target: { contributionId: intake.contributionId } },
        scoreAfter,
      );
      if (!job) throw new Error("daily-post: the queue took no evaluation job");
    }
    if (input.queueCopyCheck && payload.copy) {
      const job = await input.queueCopyCheck(
        tx,
        { communityId, contributionId: intake.contributionId },
        copyCheckPriority(scoreAfter, now),
      );
      if (!job) throw new Error("daily-post: the queue took no copy-check job");
    }
    return { status: 201, body, intake };
  });
}

type DailyPostRow = typeof dailyPosts.$inferSelect;
type DecisionRow = typeof rewardDecisions.$inferSelect;

async function dailyPostOf(
  tx: Db,
  communityId: string,
  contributionId: string,
): Promise<DailyPostRow | undefined> {
  const [row] = await tx
    .select()
    .from(dailyPosts)
    .where(
      and(eq(dailyPosts.communityId, communityId), eq(dailyPosts.contributionId, contributionId)),
    );
  return row;
}

const latestDecision = async (tx: Db, contributionId: string): Promise<DecisionRow | undefined> =>
  (
    await tx
      .select()
      .from(rewardDecisions)
      .where(eq(rewardDecisions.contributionId, contributionId))
      .orderBy(desc(rewardDecisions.revision))
      .limit(1)
  )[0];

async function contextOf(tx: Db, contributionId: string) {
  const [row] = await tx
    .select({ intake: rewardIntakes, epoch: epochs, payload: rewardConfigs.payload })
    .from(rewardIntakes)
    .innerJoin(epochs, eq(epochs.id, rewardIntakes.epochId))
    .innerJoin(rewardConfigs, eq(rewardConfigs.id, rewardIntakes.configId))
    .where(eq(rewardIntakes.contributionId, contributionId));
  if (!row) throw new Error(`daily-post: intake for ${contributionId} missing`);
  return { ...row, payload: RewardConfigPayload.parse(row.payload) };
}

const stateOf = (
  post: DailyPostRow,
  decision: DecisionRow | undefined,
  closesAt: Date,
  now: Date,
): DailyPostStatus["state"] =>
  decision
    ? "scored"
    : post.retractedAt
      ? "retracted"
      : now.getTime() >= closesAt.getTime()
        ? "unscored"
        : "pending";

export interface ReachInput {
  communityId: string;
  contributionId: string;
  snapshot: ReachSnapshot;
}

// A later reach snapshot. Under the community lock, so it is ordered against the post's first
// decision: one that arrives before it can count (the latest measured_at does, if it arrived
// within REACH_MAX_DELAY_MS of it: dailyReach), one after it is kept and shown only. A retracted
// post's snapshots are kept too.
export async function addDailyPostReach(
  db: Db,
  input: ReachInput,
  deps: RewardDeps = {},
): Promise<Answer<DailyPostReachAnswer, 200>> {
  return withCommunityLock(db, input.communityId, deps, async (tx, _community, now) => {
    const post = await dailyPostOf(tx, input.communityId, input.contributionId);
    if (!post) return fail(404, "not_found");
    const bad = reachRefusal(input.snapshot, post.postedAt, now);
    if (bad) return bad;
    const values = reachValues(input.snapshot);
    const [same] = await tx
      .select()
      .from(dailyPostReach)
      .where(
        and(
          eq(dailyPostReach.dailyPostId, post.id),
          eq(dailyPostReach.measuredAt, values.measuredAt),
        ),
      );
    const decision = await latestDecision(tx, post.contributionId);
    const { epoch } = await contextOf(tx, post.contributionId);
    const state = stateOf(post, decision, epoch.closesAt, now);
    if (same) {
      const equal =
        same.impressions === values.impressions &&
        same.likes === values.likes &&
        same.reposts === values.reposts &&
        same.replies === values.replies;
      if (!equal) return fail(409, "reach_conflict");
      return {
        status: 200,
        body: { contribution_id: post.contributionId, state, before_score: same.beforeScore },
      };
    }
    const beforeScore = decision === undefined;
    await tx
      .insert(dailyPostReach)
      .values({ dailyPostId: post.id, ...values, receivedAt: now, beforeScore });
    return {
      status: 200,
      body: { contribution_id: post.contributionId, state, before_score: beforeScore },
    };
  });
}

// Whether scoring of a daily post has begun: a decision, or a dispatch that may have reached the
// model (any but one an operator proved was never sent). From then on a retraction is refused.
async function scoringBegan(tx: Db, contributionId: string): Promise<boolean> {
  if (await latestDecision(tx, contributionId)) return true;
  const [dispatch] = await tx
    .select({ id: rewardDispatches.id })
    .from(rewardDispatches)
    .where(
      and(
        eq(rewardDispatches.contributionId, contributionId),
        ne(rewardDispatches.state, "not_sent_proven"),
      ),
    )
    .limit(1);
  return dispatch !== undefined;
}

export interface RetractInput {
  communityId: string;
  contributionId: string;
  reason: DailyPostRetraction["reason"];
}

// Organic withdraws a forwarded post before its score (the member deleted it on X, or Organic
// withdrew it). Under the community lock, so it is ordered against the post's dispatch: once
// begun (beginDispatch, under the same lock) the retraction is refused, and once retracted the
// post is never dispatched (beginDispatch), copy-checked (copy.ts runCopyCheck) or swept again,
// so it has no decision and earns nothing. A repeat answers the same; the first reason stands.
// The post still holds its member's day and its X post, as an admitted one does.
// It locks the post's row before the community's, the order the copy check takes, so one that
// meets a running check waits for it rather than deadlocking with it.
export async function retractDailyPost(
  db: Db,
  input: RetractInput,
  deps: RewardDeps = {},
): Promise<Answer<DailyPostRetractionAnswer, 200>> {
  return db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ id: dailyPosts.id })
      .from(dailyPosts)
      .where(
        and(
          eq(dailyPosts.communityId, input.communityId),
          eq(dailyPosts.contributionId, input.contributionId),
        ),
      )
      .for("no key update");
    if (!locked) return fail(404, "not_found");
    const { now } = await lockCommunity(tx, input.communityId, deps);
    const post = await dailyPostOf(tx, input.communityId, input.contributionId);
    if (!post) return fail(404, "not_found");
    const body: DailyPostRetractionAnswer = {
      contribution_id: post.contributionId,
      state: "retracted",
    };
    if (post.retractedAt) return { status: 200, body };
    if (await scoringBegan(tx, post.contributionId)) return fail(409, "already_scored");
    await tx
      .update(dailyPosts)
      .set({ retractedAt: now, retractionReason: input.reason })
      .where(eq(dailyPosts.id, post.id));
    return { status: 200, body };
  });
}

// Whether a daily post was retracted (beginDispatch's check, under the lock). Only Organic's
// daily posts are asked, so other work never reads migration 0024's tables.
export async function dailyPostRetracted(tx: Db, contributionId: string): Promise<boolean> {
  const [row] = await tx
    .select({ retractedAt: dailyPosts.retractedAt })
    .from(dailyPosts)
    .where(eq(dailyPosts.contributionId, contributionId));
  return Boolean(row?.retractedAt);
}

export interface DailyReach {
  bps: bigint;
  // The snapshot the bonus used; null: none arrived before the score, so no bonus.
  snapshot: { impressions: bigint; measuredAt: Date } | null;
}

// The reach bonus of a daily post: the latest measured_at among the snapshots received before
// its first decision, measured in the post's first day (the rubric's views in the first 24
// hours) and received within REACH_MAX_DELAY_MS of their measured_at, so a count read later
// cannot be labelled with an earlier time; any other snapshot is kept for display only. Null
// when the contribution is not Organic's daily post or its pinned rubric has no daily-post rules,
// so every other contribution is scored exactly as before and never reads a 0024 table: an image
// may run with MYCEL 1.4.0 pinned before 0024 is applied.
export async function dailyReach(
  tx: Db,
  intake: { contributionId: string; capture: unknown },
  rules: DailyPostRules | undefined,
): Promise<DailyReach | null> {
  if (!rules || (intake.capture as Capture).source !== "organic_x_api") return null;
  const [post] = await tx
    .select({ id: dailyPosts.id, postedAt: dailyPosts.postedAt })
    .from(dailyPosts)
    .where(eq(dailyPosts.contributionId, intake.contributionId));
  if (!post) return null;
  const windowEnd = new Date(post.postedAt.getTime() + REACH_WINDOW_MS);
  const [used] = await tx
    .select({ impressions: dailyPostReach.impressions, measuredAt: dailyPostReach.measuredAt })
    .from(dailyPostReach)
    .where(
      and(
        eq(dailyPostReach.dailyPostId, post.id),
        eq(dailyPostReach.beforeScore, true),
        lte(dailyPostReach.measuredAt, windowEnd),
        sql`${dailyPostReach.receivedAt} <= ${dailyPostReach.measuredAt} + interval '${sql.raw(String(REACH_MAX_DELAY_MS))} milliseconds'`,
      ),
    )
    .orderBy(desc(dailyPostReach.measuredAt))
    .limit(1);
  if (!used) return { bps: NO_REACH_BPS, snapshot: null };
  return { bps: reachBps(used.impressions, rules), snapshot: used };
}

const multiplierText = (bps: bigint) =>
  `x${(Number(bps) / 10_000).toFixed(4).replace(/\.?0+$/, "")}`;

// The line a daily post's explanation ends with, so the member sees what reach did.
export function reachLine(reach: DailyReach): string {
  if (!reach.snapshot) return "Reach: no view count before the score, so no reach bonus (x1).";
  const { impressions, measuredAt } = reach.snapshot;
  return `Reach: ${impressions.toLocaleString("en-US")} views (measured ${measuredAt.toISOString()}): ${multiplierText(reach.bps)}.`;
}

// The effort multiplier with the reach bonus folded in, exactly: floor(effort x reach / 10000).
export const withReach = (multiplierBps: number, reach: DailyReach | null): number =>
  reach ? Number((BigInt(multiplierBps) * reach.bps) / NO_REACH_BPS) : multiplierBps;

// A daily post's score state as Organic reads it: the latest decision, the reach it used and
// the newest snapshot held.
export async function dailyPostStatus(
  db: Db,
  input: { communityId: string; contributionId: string },
  deps: RewardDeps = {},
): Promise<DailyPostStatus | null> {
  return readOnly(db, async (tx) => {
    const post = await dailyPostOf(tx, input.communityId, input.contributionId);
    if (!post) return null;
    const now = await (deps.clock ?? dbClock)(tx, input.communityId);
    const { intake, epoch, payload } = await contextOf(tx, post.contributionId);
    const decision = await latestDecision(tx, post.contributionId);
    const [newest] = await tx
      .select()
      .from(dailyPostReach)
      .where(eq(dailyPostReach.dailyPostId, post.id))
      .orderBy(desc(dailyPostReach.measuredAt))
      .limit(1);
    const scoreAfter = scoreAfterOf(intake.capture) ?? intake.acceptedAt;
    let score: DailyPostStatus["score"] = null;
    if (decision) {
      const reach = (await dailyReach(tx, intake, payload.rubric.dailyPost)) ?? {
        bps: NO_REACH_BPS,
        snapshot: null,
      };
      score = {
        raw_quality: decision.rawQuality,
        credited_quality: decision.creditedQuality,
        flags: decision.flags as string[],
        reach: reach.snapshot && {
          impressions: Number(reach.snapshot.impressions),
          measured_at: usOf(reach.snapshot.measuredAt),
        },
        reach_bps: Number(reach.bps),
        point_units: decision.pointUnits.toString(),
        points: exactPoints(decision.pointUnits),
        explanation: decision.explanation,
        scored_at: usOf(decision.acceptedAt),
        counts_this_week: decision.affectsAllocation,
      };
    }
    return {
      contribution_id: post.contributionId,
      x_post_id: post.xPostId,
      local_date: post.localDate,
      epoch_index: epoch.index,
      state: stateOf(post, decision, epoch.closesAt, now),
      scores_after: usOf(scoreAfter),
      reach: newest
        ? {
            impressions: Number(newest.impressions),
            likes: Number(newest.likes),
            reposts: Number(newest.reposts),
            replies: Number(newest.replies),
            measured_at: usOf(newest.measuredAt),
          }
        : null,
      score,
      as_of: usOf(now),
    };
  });
}

// The registered community with this mint, or none.
export async function communityByMint(db: Db, mint: string) {
  const [row] = await db
    .select({ id: communities.id })
    .from(communities)
    .where(eq(communities.mint, mint));
  return row ?? null;
}
