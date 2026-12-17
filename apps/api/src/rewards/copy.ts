import {
  type CopyKey,
  copyKey,
  editCopyVerdict,
  isCopyKey,
  quickCopyVerdict,
  type RewardFlag,
} from "@hyphae/core";
import {
  contributions,
  type Db,
  dailyPosts,
  epochs,
  rewardConfigs,
  rewardDecisions,
  rewardIntakes,
  rewardNominations,
} from "@hyphae/db";
import { and, asc, between, eq, gt, inArray, isNull, lte, ne, sql } from "drizzle-orm";
import { isoUs, readOnly } from "../pg.js";
import { dbClock, RewardConfigPayload, type RewardDeps, withCommunityLock } from "./config.js";
import { appendCorrectionIn, baseOf, COPY_ACTOR } from "./decisions.js";
import type { Decision, EvaluationTarget } from "./evaluation.js";
import { type Capture, scoreAfterOf } from "./intake.js";

const withSpam = (flags: readonly RewardFlag[]): RewardFlag[] =>
  [...new Set<RewardFlag>([...flags, "spam"])].sort();

interface Post {
  contributionId: string;
  key: CopyKey;
  // A daily post: its copy length is at most DAILY_POST_COPY_CHARS (admission refuses more).
  daily: boolean;
}

const BPS = 10_000;

const isDailyPost = (capture: unknown) => (capture as Capture).source === "organic_x_api";

// The longest daily post the copy rule compares, in copyKey characters; admission refuses a
// longer one (daily-posts.ts), so the edit check covers every daily post whole, where other work
// keeps the core limit (EDIT_MAX_CHARS). The other side of a pair is bounded by the threshold's
// length window around the daily post, so the work stays bounded.
export const DAILY_POST_COPY_CHARS = 4_000;
const editCap = (a: Post, b: Post) => (a.daily || b.daily ? Number.POSITIVE_INFINITY : undefined);

// Read in pages, earliest first, so the first match ends the scan without loading the history.
const EARLIER_PAGE = 500;

// The earlier week's earning daily post this one repeats, or null (MYCEL 1.4.0). Every daily
// post of the community's earlier weeks counts, with no history cutoff, when it earned: its
// latest decision that counted toward its week's allocation has points. Only posts whose stored
// copy length (daily_posts.copy_length, copyKey's) could make them a copy at this threshold are
// read; a change to copyNormalize needs those lengths recomputed. The earliest match is the one.
async function findEarlierCopy(
  tx: Db,
  communityId: string,
  before: Date,
  post: Post,
  thresholdBps: number,
  pageSize: number,
): Promise<string | null> {
  const length = post.key.chars.length;
  if (length === 0) return null;
  const paid = sql`(select d.point_units from ${rewardDecisions} d where d.contribution_id = ${dailyPosts.contributionId} and d.affects_allocation order by d.revision desc limit 1)`;
  // The keyset in the database's own microseconds, so a page boundary never rounds.
  let after: { acceptedAt: string; contributionId: string } | null = null;
  for (;;) {
    const page: { contributionId: string; acceptedAt: string; text: string }[] = await tx
      .select({
        contributionId: dailyPosts.contributionId,
        acceptedAt: isoUs(rewardIntakes.acceptedAt),
        text: contributions.text,
      })
      .from(dailyPosts)
      .innerJoin(rewardIntakes, eq(rewardIntakes.contributionId, dailyPosts.contributionId))
      .innerJoin(epochs, eq(epochs.id, rewardIntakes.epochId))
      .innerJoin(contributions, eq(contributions.id, dailyPosts.contributionId))
      .where(
        and(
          eq(dailyPosts.communityId, communityId),
          lte(epochs.closesAt, before),
          between(
            dailyPosts.copyLength,
            Math.floor((length * thresholdBps) / BPS),
            Math.ceil((length * BPS) / thresholdBps),
          ),
          sql`${paid} > 0`,
          after
            ? sql`(${rewardIntakes.acceptedAt}, ${dailyPosts.contributionId}) > (${after.acceptedAt}::timestamptz, ${after.contributionId}::uuid)`
            : undefined,
        ),
      )
      .orderBy(asc(rewardIntakes.acceptedAt), asc(dailyPosts.contributionId))
      .limit(pageSize);
    for (const e of page) {
      const earlier: Post = { contributionId: e.contributionId, key: copyKey(e.text), daily: true };
      if (isCopyKey(post.key, earlier.key, thresholdBps, editCap(post, earlier))) {
        return e.contributionId;
      }
    }
    const last: { acceptedAt: string; contributionId: string } | undefined = page[page.length - 1];
    if (!last || page.length < pageSize) return null;
    after = { acceptedAt: last.acceptedAt, contributionId: last.contributionId };
  }
}

// Decides a daily post's cross-week copy answer and stores it, outside the community lock: the
// earlier weeks are closed before its own week opened, so the history it reads is frozen and the
// answer never changes; concurrent runs store the same answer once. Only the copy-check job runs
// it (runCopyCheck, its own queue, one scan at a time), never the scoring job, and a daily post is
// never scored without the answer (beginDispatch), so every decision the copy rule reads has one.
// A post whose week has closed can no longer be scored, so no history is read for it. Only an
// intake captured from Organic reads daily_posts: other work never needs migration 0024. Answers
// the post's scoreAfter when this call stored the answer.
export async function settleEarlierCopy(
  db: Db,
  input: { communityId: string; contributionId: string },
  deps: RewardDeps & { pageSize?: number } = {},
): Promise<{ scoreAfter: Date } | undefined> {
  const answer = await readOnly(db, async (tx) => {
    const [intake] = await tx
      .select({
        capture: rewardIntakes.capture,
        acceptedAt: rewardIntakes.acceptedAt,
        epochId: rewardIntakes.epochId,
        configId: rewardIntakes.configId,
      })
      .from(rewardIntakes)
      .where(
        and(
          eq(rewardIntakes.communityId, input.communityId),
          eq(rewardIntakes.contributionId, input.contributionId),
        ),
      );
    if (!intake || !isDailyPost(intake.capture)) return undefined;
    const [row] = await tx
      .select({ checkedAt: dailyPosts.earlierCopyCheckedAt, text: contributions.text })
      .from(dailyPosts)
      .innerJoin(contributions, eq(contributions.id, dailyPosts.contributionId))
      .where(eq(dailyPosts.contributionId, input.contributionId));
    if (!row || row.checkedAt) return undefined;
    // The configuration the post was admitted under, as beginDispatch reads it.
    const [epoch] = await tx
      .select({ opensAt: epochs.opensAt, closesAt: epochs.closesAt })
      .from(epochs)
      .where(eq(epochs.id, intake.epochId));
    if (!epoch) return undefined;
    const now = await (deps.clock ?? dbClock)(tx, input.communityId);
    if (now.getTime() >= epoch.closesAt.getTime()) return undefined;
    const [config] = await tx
      .select({ payload: rewardConfigs.payload })
      .from(rewardConfigs)
      .where(eq(rewardConfigs.id, intake.configId));
    if (!config) return undefined;
    const payload = RewardConfigPayload.parse(config.payload);
    if (!payload.copy || !payload.rubric.dailyPost) return undefined;
    const post: Post = {
      contributionId: input.contributionId,
      key: copyKey(row.text),
      daily: true,
    };
    return {
      scoreAfter: scoreAfterOf(intake.capture) ?? intake.acceptedAt,
      copyOf: await findEarlierCopy(
        tx,
        input.communityId,
        epoch.opensAt,
        post,
        payload.copy.thresholdBps,
        deps.pageSize ?? EARLIER_PAGE,
      ),
    };
  });
  if (!answer) return undefined;
  const stored = await db
    .update(dailyPosts)
    .set({ earlierCopyOf: answer.copyOf, earlierCopyCheckedAt: sql`now()` })
    .where(
      and(
        eq(dailyPosts.contributionId, input.contributionId),
        isNull(dailyPosts.earlierCopyCheckedAt),
      ),
    )
    .returning({ id: dailyPosts.id });
  return stored.length > 0 ? { scoreAfter: answer.scoreAfter } : undefined;
}

export interface CopyCheckJob {
  communityId: string;
  contributionId: string;
}

export interface CopyCheckDeps extends RewardDeps {
  pageSize?: number;
  // Queues an evaluation to start at an instant (jobs/reward-send.ts sendEvaluationAt).
  send: (
    job: { communityId: string; target: EvaluationTarget },
    startAfter: Date,
  ) => Promise<unknown>;
}

// The copy-check job (queued in the admission's transaction, and again by the recovery sweep):
// stores the answer, then queues the evaluation that was waiting for it, at the post's scoreAfter,
// so a post admitted in the week's last hours is scored as soon as its answer exists. A live
// new-work nomination owns its contribution's evaluation (recovery.ts strandedWork), so the job
// queues the ready nominations instead of the contribution then. Duplicate evaluations are
// harmless: the dispatch rows make them idempotent.
export async function runCopyCheck(db: Db, job: CopyCheckJob, deps: CopyCheckDeps): Promise<void> {
  const stored = await settleEarlierCopy(db, job, deps);
  if (!stored) return;
  const nominations = await db
    .select({ id: rewardNominations.id, state: rewardNominations.state })
    .from(rewardNominations)
    .where(
      and(
        eq(rewardNominations.communityId, job.communityId),
        eq(rewardNominations.contributionId, job.contributionId),
        eq(rewardNominations.kind, "new_work"),
        ne(rewardNominations.state, "withdrawn"),
      ),
    );
  const targets: EvaluationTarget[] =
    nominations.length === 0
      ? [{ contributionId: job.contributionId }]
      : nominations.filter((n) => n.state === "ready").map((n) => ({ nominationId: n.id }));
  for (const target of targets) {
    await deps.send({ communityId: job.communityId, target }, stored.scoreAfter);
  }
}

// Daily posts whose copy answer is still missing a grace after admission, in weeks still open,
// under a configuration that needs one: their copy-check job was lost, so the sweep queues it
// again (the queue keeps one per post). A database without migration 0024, or where no
// configuration has daily posts, is never asked for daily_posts, so the sweep runs as before.
export async function strandedCopyChecks(
  db: Db,
  input: { now: Date; graceMs: number },
): Promise<CopyCheckJob[]> {
  const needsCheck = sql`${rewardConfigs.payload} -> 'copy' is not null and ${rewardConfigs.payload} -> 'rubric' -> 'dailyPost' is not null`;
  const [any] = await db
    .select({ tables: sql<boolean>`to_regclass('public.daily_posts') is not null` })
    .from(rewardConfigs)
    .where(needsCheck)
    .limit(1);
  if (!any?.tables) return [];
  return db
    .select({ communityId: dailyPosts.communityId, contributionId: dailyPosts.contributionId })
    .from(dailyPosts)
    .innerJoin(rewardIntakes, eq(rewardIntakes.contributionId, dailyPosts.contributionId))
    .innerJoin(epochs, eq(epochs.id, rewardIntakes.epochId))
    .innerJoin(rewardConfigs, eq(rewardConfigs.id, rewardIntakes.configId))
    .where(
      and(
        isNull(dailyPosts.earlierCopyCheckedAt),
        eq(epochs.status, "open"),
        gt(epochs.closesAt, input.now),
        lte(rewardIntakes.acceptedAt, new Date(input.now.getTime() - input.graceMs)),
        sql`${rewardIntakes.capture} ->> 'source' = 'organic_x_api'`,
        needsCheck,
      ),
    );
}

// Whether a daily post's cross-week answer is stored (beginDispatch's check, under the lock).
export async function earlierCopySettled(tx: Db, contributionId: string): Promise<boolean> {
  const [row] = await tx
    .select({ checkedAt: dailyPosts.earlierCopyCheckedAt })
    .from(dailyPosts)
    .where(eq(dailyPosts.contributionId, contributionId));
  return Boolean(row?.checkedAt);
}

const matchIn = (post: Post, earlier: readonly Post[], thresholdBps: number) =>
  earlier.find(
    (e) =>
      quickCopyVerdict(post.key, e.key, thresholdBps) ??
      editCopyVerdict(post.key, e.key, thresholdBps, editCap(post, e)),
  );

// Brings the epoch to the one result the rule defines, whatever order the posts were scored in
// and whatever corrections came since. Walk the epoch's posts in acceptance order (server clock,
// then contribution id: the order the O6 selection uses). A post earns when it would earn without
// the rule (its base decision has points) and is not a copy of an earlier post that earns. Where
// the epoch's decisions differ from that, a successor by COPY_ACTOR zeroes a copy or lifts the zero.
//
// Runs inside a reward write that holds the community lock. Epochs whose pinned configuration has
// no copy rule, and decisions that no longer count toward the allocation, are left alone. Every
// run settles the whole epoch; edit-distance work is capped by the normalized-character limit.
export async function reconcileCopies(
  tx: Db,
  now: Date,
  communityId: string,
  epochId: string,
): Promise<void> {
  const [epoch] = await tx
    .select({
      opensAt: epochs.opensAt,
      closesAt: epochs.closesAt,
      configId: epochs.rewardConfigId,
    })
    .from(epochs)
    .where(eq(epochs.id, epochId));
  if (!epoch?.configId || now.getTime() >= epoch.closesAt.getTime()) return;
  const [config] = await tx
    .select({ payload: rewardConfigs.payload })
    .from(rewardConfigs)
    .where(eq(rewardConfigs.id, epoch.configId));
  const payload = config && RewardConfigPayload.parse(config.payload);
  const rule = payload?.copy;
  if (!rule) return;
  // Under a rubric with daily posts, a daily post is also compared with the earlier weeks'
  // earning daily posts; everything else keeps the rule within its epoch.
  const acrossWeeks = payload.rubric.dailyPost !== undefined;

  // A re-entry is a post of this epoch like any other: it carries new text and earns points here.
  const intakes = await tx
    .select({
      contributionId: rewardIntakes.contributionId,
      text: contributions.text,
      capture: rewardIntakes.capture,
    })
    .from(rewardIntakes)
    .innerJoin(contributions, eq(contributions.id, rewardIntakes.contributionId))
    .where(eq(rewardIntakes.epochId, epochId))
    .orderBy(asc(rewardIntakes.acceptedAt), asc(rewardIntakes.contributionId));
  if (intakes.length === 0) return;
  const decisions = await tx
    .select()
    .from(rewardDecisions)
    .where(
      inArray(
        rewardDecisions.contributionId,
        intakes.map((i) => i.contributionId),
      ),
    )
    .orderBy(asc(rewardDecisions.revision));
  // The stored cross-week answers. Only daily posts read daily_posts, so a database without
  // migration 0024 never does. A daily post with a decision has one (beginDispatch).
  const dailyIds = acrossWeeks
    ? intakes.filter((i) => isDailyPost(i.capture)).map((i) => i.contributionId)
    : [];
  const stored = new Map(
    (dailyIds.length
      ? await tx
          .select({
            contributionId: dailyPosts.contributionId,
            earlierCopyOf: dailyPosts.earlierCopyOf,
            earlierCopyCheckedAt: dailyPosts.earlierCopyCheckedAt,
          })
          .from(dailyPosts)
          .where(inArray(dailyPosts.contributionId, dailyIds))
      : []
    ).map((r) => [r.contributionId, r]),
  );
  const lineages = new Map<string, Decision[]>();
  for (const d of decisions) {
    lineages.set(d.contributionId, [...(lineages.get(d.contributionId) ?? []), d]);
  }

  const keepers: Post[] = [];
  const settled: {
    contributionId: string;
    lineage: Decision[];
    original: string | null;
    earlierWeek: boolean;
  }[] = [];
  for (const { contributionId, text, capture } of intakes) {
    const lineage = lineages.get(contributionId);
    const base = lineage && baseOf(lineage);
    if (!lineage || !base) continue; // not scored yet: it earns nothing and blocks nothing
    if (base.pointUnits <= 0n) {
      settled.push({ contributionId, lineage, original: null, earlierWeek: false });
      continue;
    }
    const post: Post = { contributionId, key: copyKey(text), daily: isDailyPost(capture) };
    let original: Post | undefined;
    let earlierWeek = false;
    // The stored answer only (settleEarlierCopy): no history is read under the lock.
    const copied = isDailyPost(capture) ? stored.get(contributionId)?.earlierCopyOf : null;
    if (copied) {
      original = { contributionId: copied, key: post.key, daily: true };
      earlierWeek = true;
    }
    original ??= matchIn(post, keepers, rule.thresholdBps);
    if (!original) keepers.push(post);
    settled.push({
      contributionId,
      lineage,
      original: original?.contributionId ?? null,
      earlierWeek,
    });
  }

  for (const { contributionId, lineage, original, earlierWeek } of settled) {
    const latest = lineage[lineage.length - 1] as Decision;
    const base = baseOf(lineage) as Decision;
    const zeroed =
      latest.correctionActor === COPY_ACTOR && latest.pointUnits === 0n && base.pointUnits > 0n;
    if (original && !zeroed) {
      await appendCorrectionIn(tx, now, {
        communityId,
        contributionId,
        expectedRevision: latest.revision,
        changes: { flags: withSpam(base.flags as RewardFlag[]) },
        reason: earlierWeek
          ? `Copy: this post is at least ${rule.thresholdBps / 100}% the same as a daily post of an earlier week that earned points. Only the first earns.`
          : `Copy: this post is at least ${rule.thresholdBps / 100}% the same as an earlier post of this epoch that earned points. Only the first earns.`,
        evidenceRefs: [`contribution:${original}`],
        actor: COPY_ACTOR,
        idempotencyKey: `copy-rule:${contributionId}:${latest.revision}`,
      });
    } else if (!original && zeroed) {
      await appendCorrectionIn(tx, now, {
        communityId,
        contributionId,
        expectedRevision: latest.revision,
        changes: { flags: base.flags as RewardFlag[] },
        reason:
          "Copy rule lifted: the earlier post this one copied no longer earns points, so this post earns its own.",
        evidenceRefs: [`contribution:${contributionId}`],
        actor: COPY_ACTOR,
        idempotencyKey: `copy-rule:${contributionId}:${latest.revision}`,
      });
    }
  }
}

// Open epochs whose pinned configuration carries the copy rule: the recovery sweep reconciles
// them, catching up posts scored before a deployment and sending the members' messages.
export async function openCopyEpochs(db: Db, now: Date) {
  return db
    .select({ communityId: epochs.communityId, epochId: epochs.id })
    .from(epochs)
    .innerJoin(rewardConfigs, eq(rewardConfigs.id, epochs.rewardConfigId))
    .where(
      and(
        eq(epochs.status, "open"),
        gt(epochs.closesAt, now),
        sql`${rewardConfigs.payload} -> 'copy' is not null`,
      ),
    );
}

export const reconcileEpoch = (
  db: Db,
  input: { communityId: string; epochId: string },
  deps: RewardDeps = {},
) =>
  withCommunityLock(db, input.communityId, deps, (tx, _community, now) =>
    reconcileCopies(tx, now, input.communityId, input.epochId),
  );
