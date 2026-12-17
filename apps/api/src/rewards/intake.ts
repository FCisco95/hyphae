import { sha256Hex } from "@hyphae/core";
import { contributions, type Db, members, rewardIntakes, tasks } from "@hyphae/db";
import { and, eq, isNull } from "drizzle-orm";
import { captureLimitations, type XPost } from "../x/oembed.js";
import { admissionConfigId } from "./amendment.js";
import {
  type Community,
  ensureEpochAt,
  latestEpoch,
  type RewardDeps,
  withCommunityLock,
} from "./config.js";

export type RewardIntake = typeof rewardIntakes.$inferSelect;

export interface Capture {
  // organic_x_api: a daily post Organic read from X's API and forwarded, signed.
  source: "x_oembed" | "telegram_text" | "organic_x_api";
  capturedAt: string;
  limitations: string[];
  // A daily post is not scored before this instant (ISO), so its reach can count. Absent on every
  // other intake, which is scored at once as before.
  scoreAfter?: string;
}

// When an intake may first be scored; null: at once.
export function scoreAfterOf(capture: unknown): Date | null {
  const at = (capture as Partial<Capture> | null)?.scoreAfter;
  if (at === undefined) return null;
  const date = new Date(at);
  if (typeof at !== "string" || Number.isNaN(date.getTime())) {
    throw new Error(`reward: intake capture has an unreadable scoreAfter ${String(at)}`);
  }
  return date;
}

// An artifact as it reads when it is captured: free text is the work itself, a post is what
// oEmbed shows at that moment.
export interface CapturedEvidence {
  contribution: Pick<
    typeof contributions.$inferInsert,
    "url" | "text" | "oembed" | "telegramMessageId"
  >;
  capture: Capture;
}

export function capturedEvidence(
  source: { text: string } | { post: XPost },
  telegramMessageId: number,
  at: Date,
): CapturedEvidence {
  const capturedAt = at.toISOString();
  if ("text" in source) {
    return {
      contribution: { url: null, text: source.text, oembed: null, telegramMessageId },
      capture: { source: "telegram_text", capturedAt, limitations: [] },
    };
  }
  const { post } = source;
  return {
    contribution: { url: post.url, text: post.text, oembed: post, telegramMessageId },
    capture: { source: "x_oembed", capturedAt, limitations: captureLimitations(post) },
  };
}

export interface AdmitInput {
  communityId: string;
  memberId: string;
  taskId?: string | null;
  contribution: Pick<
    typeof contributions.$inferInsert,
    "kind" | "url" | "text" | "oembed" | "telegramMessageId"
  >;
  artifactKey: string;
  idempotencyKey: string;
  capture: Capture;
}

export type AdmitResult =
  | { status: "admitted"; intake: RewardIntake; created: boolean }
  | { status: "duplicate_artifact"; intake: RewardIntake }
  | {
      status:
        | "paused"
        | "not_open"
        | "legacy_epoch"
        | "before_task_open"
        | "task_closed"
        | "kind_taken";
    };

// Canonical artifact identity (O2): the provider's status id or the text itself, never the URL.
export function artifactKeyFor(ref: { statusId: string } | { text: string }): string {
  return "statusId" in ref ? `x:status:${ref.statusId}` : `text:sha256:${sha256Hex(ref.text)}`;
}

// Immutable admission (O3): one transaction assigns the half-open epoch by server acceptance
// time, pins that epoch's configuration, and records the contribution. Queueing is the caller's.
export async function admitContribution(
  db: Db,
  input: AdmitInput,
  deps: RewardDeps = {},
): Promise<AdmitResult> {
  return withCommunityLock(db, input.communityId, deps, (tx, community, now) =>
    admitUnderLock(tx, community, now, input),
  );
}

// The admission itself, for a caller that already holds the community lock (withCommunityLock)
// and must decide more in the same transaction: a daily post (daily-posts.ts).
export async function admitUnderLock(
  tx: Db,
  community: Community,
  now: Date,
  input: AdmitInput,
): Promise<AdmitResult> {
  const [existing] = await tx
    .select()
    .from(rewardIntakes)
    .where(
      and(
        eq(rewardIntakes.communityId, input.communityId),
        eq(rewardIntakes.idempotencyKey, input.idempotencyKey),
      ),
    );
  if (existing) return { status: "admitted", intake: existing, created: false };
  if (community.rewardIntakePausedAt) return { status: "paused" };

  // A legacy community stays legacy: its unpinned epochs are never extended.
  const latest = await latestEpoch(tx, input.communityId);
  if (latest && !latest.rewardConfigId) return { status: "legacy_epoch" };
  const epoch = await ensureEpochAt(tx, input.communityId, now, now);
  if (!epoch) return { status: "not_open" };
  if (!epoch.rewardConfigId) throw new Error("reward: materialized epoch has no pinned config");

  const [member] = await tx
    .select({ id: members.id })
    .from(members)
    .where(and(eq(members.id, input.memberId), eq(members.communityId, input.communityId)));
  if (!member) {
    throw new Error(
      `reward: member ${input.memberId} is not a member of community ${input.communityId}`,
    );
  }
  const taskId = input.taskId ?? null;
  if (taskId) {
    const [task] = await tx
      .select({ status: tasks.status, opensAt: tasks.opensAt, closesAt: tasks.closesAt })
      .from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.communityId, input.communityId)));
    if (!task) {
      throw new Error(`reward: task ${taskId} is not a task of community ${input.communityId}`);
    }
    // The raid can close while the post is being fetched; the locked clock decides.
    if (task.status !== "open" || now.getTime() >= task.closesAt.getTime()) {
      return { status: "task_closed" };
    }
    if (now.getTime() < task.opensAt.getTime()) return { status: "before_task_open" };
  }

  const [duplicate] = await tx
    .select()
    .from(rewardIntakes)
    .where(
      and(
        eq(rewardIntakes.communityId, input.communityId),
        eq(rewardIntakes.artifactKey, input.artifactKey),
        isNull(rewardIntakes.reentryOf),
      ),
    );
  if (duplicate) return { status: "duplicate_artifact", intake: duplicate };
  // One reply and one quote per member per raid, decided here under the lock: /submit's own
  // check runs before the post is fetched, so two submissions at once can both pass it.
  if (taskId) {
    const [taken] = await tx
      .select({ id: contributions.id })
      .from(contributions)
      .where(
        and(
          eq(contributions.memberId, input.memberId),
          eq(contributions.taskId, taskId),
          eq(contributions.kind, input.contribution.kind),
        ),
      )
      .limit(1);
    if (taken) return { status: "kind_taken" };
  }

  const [contribution] = await tx
    .insert(contributions)
    .values({
      communityId: input.communityId,
      memberId: input.memberId,
      taskId,
      ...input.contribution,
      submittedAt: now,
    })
    .returning({ id: contributions.id });
  if (!contribution) throw new Error("reward: contribution insert returned nothing");
  const [intake] = await tx
    .insert(rewardIntakes)
    .values({
      communityId: input.communityId,
      memberId: input.memberId,
      epochId: epoch.id,
      configId: await admissionConfigId(tx, epoch, now),
      contributionId: contribution.id,
      taskId,
      artifactKey: input.artifactKey,
      idempotencyKey: input.idempotencyKey,
      acceptedAt: now,
      capture: input.capture,
    })
    .returning();
  if (!intake) throw new Error("reward: intake insert returned nothing");
  return { status: "admitted", intake, created: true };
}
