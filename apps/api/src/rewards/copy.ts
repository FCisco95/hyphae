import {
  type CopyKey,
  copyKey,
  editCopyVerdict,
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
} from "@hyphae/db";
import { and, asc, between, eq, gt, inArray, lte, sql } from "drizzle-orm";
import { RewardConfigPayload, type RewardDeps, withCommunityLock } from "./config.js";
import { appendCorrectionIn, baseOf, COPY_ACTOR } from "./decisions.js";
import type { Decision } from "./evaluation.js";
import type { Capture } from "./intake.js";

const withSpam = (flags: readonly RewardFlag[]): RewardFlag[] =>
  [...new Set<RewardFlag>([...flags, "spam"])].sort();

interface Post {
  contributionId: string;
  key: CopyKey;
}

const BPS = 10_000;

const isDailyPost = (capture: unknown) => (capture as Capture).source === "organic_x_api";

// The earlier week's earning daily post this one repeats, or null (MYCEL 1.4.0). Every daily
// post of the community's earlier weeks counts, with no history cutoff, when it earned: its
// latest decision that counted toward its week's allocation has points. Only posts whose stored
// copy length (daily_posts.copy_length, copyKey's) could make them a copy at this threshold are
// read; a change to copyNormalize needs those lengths recomputed.
async function findEarlierCopy(
  tx: Db,
  communityId: string,
  before: Date,
  post: Post,
  thresholdBps: number,
): Promise<string | null> {
  const length = post.key.chars.length;
  if (length === 0) return null;
  const paid = sql`(select d.point_units from ${rewardDecisions} d where d.contribution_id = ${dailyPosts.contributionId} and d.affects_allocation order by d.revision desc limit 1)`;
  const earlier = await tx
    .select({ contributionId: dailyPosts.contributionId, text: contributions.text })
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
      ),
    )
    .orderBy(asc(rewardIntakes.acceptedAt), asc(dailyPosts.contributionId));
  const keys = earlier.map((e) => ({ contributionId: e.contributionId, key: copyKey(e.text) }));
  return matchIn(post, keys, thresholdBps)?.contributionId ?? null;
}

// A daily post's answer from findEarlierCopy, decided once under the community lock and stored:
// the earlier weeks are closed, so it never changes, and later runs only read it.
async function earlierCopyOf(
  tx: Db,
  now: Date,
  input: { communityId: string; before: Date; post: Post; thresholdBps: number },
  stored: { earlierCopyOf: string | null; earlierCopyCheckedAt: Date | null },
): Promise<string | null> {
  if (stored.earlierCopyCheckedAt) return stored.earlierCopyOf;
  const found = await findEarlierCopy(
    tx,
    input.communityId,
    input.before,
    input.post,
    input.thresholdBps,
  );
  await tx
    .update(dailyPosts)
    .set({ earlierCopyOf: found, earlierCopyCheckedAt: now })
    .where(eq(dailyPosts.contributionId, input.post.contributionId));
  return found;
}

const matchIn = (post: Post, earlier: readonly Post[], thresholdBps: number) =>
  earlier.find(
    (e) =>
      quickCopyVerdict(post.key, e.key, thresholdBps) ??
      editCopyVerdict(post.key, e.key, thresholdBps),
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
  // migration 0024 never does.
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
    const post: Post = { contributionId, key: copyKey(text) };
    let original: Post | undefined;
    let earlierWeek = false;
    const daily = isDailyPost(capture) ? stored.get(contributionId) : undefined;
    if (daily) {
      const copied = await earlierCopyOf(
        tx,
        now,
        { communityId, before: epoch.opensAt, post, thresholdBps: rule.thresholdBps },
        daily,
      );
      if (copied) original = { contributionId: copied, key: post.key };
      earlierWeek = copied !== null;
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
