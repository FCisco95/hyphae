import {
  type CopyKey,
  copyKey,
  editCopyVerdict,
  isCopyKey,
  quickCopyVerdict,
  type RewardFlag,
} from "@hyphae/core";
import {
  communities,
  contributions,
  type Db,
  dailyPosts,
  epochs,
  rewardConfigs,
  rewardDecisions,
  rewardIntakes,
  rewardNominations,
} from "@hyphae/db";
import { and, asc, eq, gt, inArray, isNull, lt, lte, ne, sql } from "drizzle-orm";
import { dbClock, RewardConfigPayload, type RewardDeps, withCommunityLock } from "./config.js";
import { copyCheckPriority } from "./daily-posts.js";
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

// Admission refuses a daily post longer than DAILY_POST_COPY_CHARS in copyKey characters
// (daily-posts.ts), so the edit check covers every daily post whole, where other work keeps the
// core limit (EDIT_MAX_CHARS). The other side of a pair is bounded by the threshold's length
// window around the daily post, so the work stays bounded.
const editCap = (a: Post, b: Post) => (a.daily || b.daily ? Number.POSITIVE_INFINITY : undefined);

// Daily posts a page, and pages one copy-check job reads before it hands the rest to a fresh job:
// a page walks at most EARLIER_PAGE posts of the community's index in admission order, whatever
// share of them could be copies, so one job's work is bounded and the whole history is read once.
const EARLIER_PAGE = 500;
const PAGES_PER_JOB = 4;

type Scan = { copyOf: string | null } | { scannedTo: string };

// A raw query's rows: postgres-js returns them, PGlite wraps them.
const rowsOf = <T>(result: unknown): T[] =>
  (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as T[];

// The earlier weeks' earning daily post this one repeats (MYCEL 1.4.0), read after `from` (the
// last post an earlier job read, or null) in admission order (daily_posts.created_at, which is
// the intake's accepted_at, then contribution id), at most `pages` pages. Every daily post of the
// community's earlier weeks counts, with no history cutoff, when it earned: its latest decision
// that counted toward its week's allocation has points. Only posts whose stored copy length
// (daily_posts.copy_length, copyKey's) could make them a copy at this threshold are compared; a
// change to copyNormalize needs those lengths recomputed. The earliest match is the one. Those
// weeks closed before this post's week opened, so what is read here never changes.
async function scanEarlier(
  tx: Db,
  communityId: string,
  before: Date,
  post: Post,
  thresholdBps: number,
  from: string | null,
  limits: { pageSize: number; pages: number; signal?: AbortSignal | undefined },
): Promise<Scan> {
  const length = post.key.chars.length;
  if (length === 0) return { copyOf: null };
  const lowest = Math.floor((length * thresholdBps) / BPS);
  const highest = Math.ceil((length * BPS) / thresholdBps);
  let after = from;
  for (let read = 0; read < limits.pages; read++) {
    limits.signal?.throwIfAborted();
    // The page: the next posts in admission order, from the index daily_posts_order. The keyset
    // is the stored post's own row, so a page boundary never rounds. Every query below reads only
    // this page's posts by their keys, so a page's work never grows with the history.
    const walked: { contributionId: string; copyLength: number }[] = await tx
      .select({ contributionId: dailyPosts.contributionId, copyLength: dailyPosts.copyLength })
      .from(dailyPosts)
      .where(
        and(
          eq(dailyPosts.communityId, communityId),
          lt(dailyPosts.createdAt, before),
          after
            ? sql`(${dailyPosts.createdAt}, ${dailyPosts.contributionId}) > (select p.created_at, p.contribution_id from ${dailyPosts} p where p.contribution_id = ${after}::uuid)`
            : undefined,
        ),
      )
      .orderBy(asc(dailyPosts.createdAt), asc(dailyPosts.contributionId))
      .limit(limits.pageSize);
    if (walked.length === 0) return { copyOf: null };
    // Of those, the ones long enough to be this post's original; of those, the ones that earned
    // and their texts, one index probe each (a lateral lookup per post, which the planner cannot
    // turn into a scan of either table): the latest revision that counts toward its week, from
    // reward_decisions_allocation_revision, and the text by primary key. Posts admitted before
    // this week opened belong to weeks that closed by then.
    const sized = walked
      .filter((w) => w.copyLength >= lowest && w.copyLength <= highest)
      .map((w) => w.contributionId);
    const textOf = new Map(
      sized.length === 0
        ? []
        : rowsOf<{ id: string; text: string }>(
            await tx.execute(sql`
              select w.id, x.text
              from unnest(array[${sql.join(
                sized.map((id) => sql`${id}::uuid`),
                sql`, `,
              )}]) as w(id)
              cross join lateral (
                select d.point_units from ${rewardDecisions} d
                where d.contribution_id = w.id and d.affects_allocation
                order by d.revision desc
                limit 1
              ) p
              cross join lateral (
                select c.text from ${contributions} c where c.id = w.id limit 1
              ) x
              where p.point_units > 0`),
          ).map((c) => [c.id, c.text]),
    );
    for (const { contributionId } of walked) {
      const text = textOf.get(contributionId);
      if (text === undefined) continue;
      const earlier: Post = { contributionId, key: copyKey(text), daily: true };
      if (isCopyKey(post.key, earlier.key, thresholdBps, editCap(post, earlier))) {
        return { copyOf: contributionId };
      }
    }
    if (walked.length < limits.pageSize) return { copyOf: null };
    after = (walked[walked.length - 1] as { contributionId: string }).contributionId;
  }
  return { scannedTo: after as string };
}

export interface CopyCheckJob {
  communityId: string;
  contributionId: string;
}

export interface CopyCheckDeps extends RewardDeps {
  pageSize?: number;
  pagesPerJob?: number;
  // pg-boss's signal: a job past its expiry stops between pages and its transaction rolls back.
  signal?: AbortSignal | undefined;
  // Settles this run's queue claim in its transaction, last (jobs/claim.ts settleClaimIn): true
  // when the run still held it, and the job's completion then commits with the writes. False when
  // the claim went away (expiry, a newer attempt): the run throws and writes nothing.
  settleClaim: (tx: Db) => Promise<boolean>;
  // Both insert in this job's transaction (jobs/reward-send.ts sendEvaluationIn, sendCopyCheckIn).
  sendEvaluationIn: (
    tx: Db,
    job: { communityId: string; target: EvaluationTarget },
    startAfter: Date,
  ) => Promise<string | null>;
  sendCopyCheckIn: (tx: Db, job: CopyCheckJob, priority: number) => Promise<string | null>;
}

export type CopyCheckResult = "stored" | "continued" | "skipped";

// The copy-check job (queued in the admission's transaction, and again by the recovery sweep),
// outside the community lock and apart from scoring: a daily post is never scored without its
// answer (beginDispatch), and the scoring job never reads history itself. Each run reads a
// bounded part of the earlier weeks from where the last one stopped, in one short transaction with
// the post's row locked, so runs of one post never overlap and progress is never lost:
// - a copy found, or the history read to its end: the answer is stored, and the evaluation it
//   held back is queued at the post's scoreAfter in the same transaction, so a post admitted in
//   the week's last hours is scored as soon as its answer exists. A live new-work nomination owns
//   its contribution's evaluation (recovery.ts strandedWork), so its ready nominations are queued
//   instead then. Duplicate evaluations are harmless: the dispatch rows make them idempotent;
// - more to read: the progress is stored and the next job queued, together. A null from the
//   queue means one is already waiting for this post, and it resumes from the stored progress.
// Either way the job's own completion is the transaction's last write (deps.settleClaim), so a
// run pg-boss has given up on, or whose job another attempt now holds, commits nothing.
// A post whose week has closed can no longer be scored, so nothing is read for it. Only Organic's
// daily posts are ever queued here, so other work never needs migration 0024.
export async function runCopyCheck(
  db: Db,
  job: CopyCheckJob,
  deps: CopyCheckDeps,
): Promise<CopyCheckResult> {
  // Last in each writing transaction: the writes commit only with this run's claim on its job.
  const settle = async (tx: Db) => {
    deps.signal?.throwIfAborted();
    if (!(await deps.settleClaim(tx))) {
      throw new Error("copy-check: this run no longer holds its job, so it writes nothing");
    }
  };
  return db.transaction(async (tx) => {
    // No statement and no lock wait runs long, whatever the history or the load.
    await tx.execute(sql`set local statement_timeout = '30s'`);
    await tx.execute(sql`set local lock_timeout = '30s'`);
    // The post's row, so runs of one post never overlap. NO KEY UPDATE: a reach snapshot's insert
    // (its foreign key's KEY SHARE, under the community lock) never waits on a run.
    const [row] = await tx
      .select({
        id: dailyPosts.id,
        checkedAt: dailyPosts.earlierCopyCheckedAt,
        scannedTo: dailyPosts.earlierCopyScannedTo,
      })
      .from(dailyPosts)
      .where(
        and(
          eq(dailyPosts.communityId, job.communityId),
          eq(dailyPosts.contributionId, job.contributionId),
        ),
      )
      .for("no key update");
    if (!row || row.checkedAt) return "skipped";
    const [intake] = await tx
      .select({
        capture: rewardIntakes.capture,
        acceptedAt: rewardIntakes.acceptedAt,
        configId: rewardIntakes.configId,
        opensAt: epochs.opensAt,
        closesAt: epochs.closesAt,
        text: contributions.text,
      })
      .from(rewardIntakes)
      .innerJoin(epochs, eq(epochs.id, rewardIntakes.epochId))
      .innerJoin(contributions, eq(contributions.id, rewardIntakes.contributionId))
      .where(eq(rewardIntakes.contributionId, job.contributionId));
    if (!intake || !isDailyPost(intake.capture)) return "skipped";
    const now = await (deps.clock ?? dbClock)(tx, job.communityId);
    if (now.getTime() >= intake.closesAt.getTime()) return "skipped";
    // The configuration the post was admitted under, as beginDispatch reads it.
    const [config] = await tx
      .select({ payload: rewardConfigs.payload })
      .from(rewardConfigs)
      .where(eq(rewardConfigs.id, intake.configId));
    if (!config) return "skipped";
    const payload = RewardConfigPayload.parse(config.payload);
    if (!payload.copy || !payload.rubric.dailyPost) return "skipped";
    const scoreAfter = scoreAfterOf(intake.capture) ?? intake.acceptedAt;

    const post: Post = {
      contributionId: job.contributionId,
      key: copyKey(intake.text),
      daily: true,
    };
    const scan = await scanEarlier(
      tx,
      job.communityId,
      intake.opensAt,
      post,
      payload.copy.thresholdBps,
      row.scannedTo,
      {
        pageSize: deps.pageSize ?? EARLIER_PAGE,
        pages: deps.pagesPerJob ?? PAGES_PER_JOB,
        signal: deps.signal,
      },
    );
    // A run past its expiry stops here: the retry resumes from the stored progress.
    deps.signal?.throwIfAborted();
    if ("scannedTo" in scan) {
      await tx
        .update(dailyPosts)
        .set({ earlierCopyScannedTo: scan.scannedTo })
        .where(eq(dailyPosts.id, row.id));
      await deps.sendCopyCheckIn(tx, job, copyCheckPriority(scoreAfter, now));
      await settle(tx);
      return "continued";
    }
    await tx
      .update(dailyPosts)
      .set({ earlierCopyOf: scan.copyOf, earlierCopyCheckedAt: sql`now()` })
      .where(eq(dailyPosts.id, row.id));
    // The target is chosen under the community lock, where nominations are made (slots.ts): a
    // nomination made before is queued here, one made after finds the answer stored.
    await tx
      .select({ id: communities.id })
      .from(communities)
      .where(eq(communities.id, job.communityId))
      .for("no key update");
    const nominations = await tx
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
      const queued = await deps.sendEvaluationIn(
        tx,
        { communityId: job.communityId, target },
        scoreAfter,
      );
      if (!queued) throw new Error("copy-check: the queue took no evaluation job");
    }
    await settle(tx);
    return "stored";
  });
}

// Daily posts whose copy answer is still missing a grace after admission, in weeks still open,
// under a configuration that needs one: their copy-check job was lost, so the sweep queues it
// again (the queue keeps one waiting per post, and a run resumes from the stored progress). A
// database without migration 0024, or where no configuration has daily posts, is never asked
// for daily_posts, so the sweep runs as before.
export async function strandedCopyChecks(
  db: Db,
  input: { now: Date; graceMs: number },
): Promise<{ job: CopyCheckJob; priority: number }[]> {
  const needsCheck = sql`${rewardConfigs.payload} -> 'copy' is not null and ${rewardConfigs.payload} -> 'rubric' -> 'dailyPost' is not null`;
  const [any] = await db
    .select({ tables: sql<boolean>`to_regclass('public.daily_posts') is not null` })
    .from(rewardConfigs)
    .where(needsCheck)
    .limit(1);
  if (!any?.tables) return [];
  const rows = await db
    .select({
      communityId: dailyPosts.communityId,
      contributionId: dailyPosts.contributionId,
      capture: rewardIntakes.capture,
      acceptedAt: rewardIntakes.acceptedAt,
    })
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
  return rows.map((r) => ({
    job: { communityId: r.communityId, contributionId: r.contributionId },
    priority: copyCheckPriority(scoreAfterOf(r.capture) ?? r.acceptedAt, input.now),
  }));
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
