import { z } from "zod";

// The daily-post contract with Organic (private addendum 2026-12-17). Organic checks a member's
// own original X post (own proven account, not a repost or reply, the coin's cashtag, posted
// today, one a day, X account at least 30 days old) and forwards it here, signed like every
// /v1/integrations call;
// Hyphae admits it as a `post` contribution of the community's reward week and scores it against
// the epoch's pinned rubric. The schemas below are the wire format, request and answer.

const COUNT_MAX = 1_000_000_000_000;
const count = z.number().int().min(0).max(COUNT_MAX);
// A decimal X id: a status id or a user id. Never parsed as a JS number (they exceed 2^53).
export const XId = z.string().regex(/^[1-9]\d{0,24}$/);
// An instant with an offset, to the millisecond at most: Hyphae stores milliseconds, so two finer
// instants in one millisecond would be one row (a false reach_conflict).
const isoOffset = z.iso
  .datetime({ offset: true })
  .refine((v) => !/\.\d{4,}/.test(v), "at most millisecond precision");
const isoUs = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
const uuid = z.uuid();

// A snapshot of the post's public metrics as X reported them at `measured_at`. Only
// `impressions` moves the reach bonus; the others are kept and shown.
export const ReachSnapshotSchema = z.strictObject({
  impressions: count,
  likes: count,
  reposts: count,
  replies: count,
  measured_at: isoOffset,
});
export type ReachSnapshot = z.infer<typeof ReachSnapshotSchema>;

export const DailyPostRequestSchema = z.strictObject({
  idempotency_key: uuid,
  organic_user_id: uuid,
  // The member's own day as Organic counts it (their time zone). One post per local_date.
  local_date: z.iso.date(),
  x_post_id: XId,
  // The member's own X account, proven by Organic, and its handle when the post was checked.
  x_author_id: XId,
  x_handle: z.string().regex(/^[A-Za-z0-9_]{1,15}$/),
  // The post's full text as X returns it.
  text: z.string().min(1).max(4000),
  posted_at: isoOffset,
  reach: ReachSnapshotSchema.optional(),
});
export type DailyPostRequest = z.infer<typeof DailyPostRequestSchema>;

// pending: admitted, not scored yet (scoring waits for the reach window, `scores_after`).
// scored: a decision exists. unscored: the reward week closed before a score; it earns nothing.
// retracted: Organic withdrew it before its score (the retraction call); it is never scored.
export const DailyPostState = z.enum(["pending", "scored", "unscored", "retracted"]);

export const DailyPostAcceptedSchema = z.strictObject({
  contribution_id: uuid,
  state: z.literal("pending"),
  epoch_index: z.number().int().positive(),
  // When Hyphae scores it, with the latest reach snapshot it holds by then.
  scores_after: isoUs,
  // The community's "daily post" task for that UTC day, shown with the raids.
  task_id: uuid.nullable(),
});
export type DailyPostAccepted = z.infer<typeof DailyPostAcceptedSchema>;

export const DailyPostReachAnswerSchema = z.strictObject({
  contribution_id: uuid,
  state: DailyPostState,
  // True when the snapshot arrived before the score, so it can count (the latest such one does).
  before_score: z.boolean(),
});
export type DailyPostReachAnswer = z.infer<typeof DailyPostReachAnswerSchema>;

// Organic withdraws a forwarded post before its score: the member deleted it on X, or Organic
// withdrew it for a reason of its own. Hyphae then never scores it, and it earns nothing. Once
// scoring has begun the call is refused (already_scored): a score is corrected by an operator.
export const DailyPostRetractionSchema = z.strictObject({
  reason: z.enum(["deleted", "withdrawn"]),
});
export type DailyPostRetraction = z.infer<typeof DailyPostRetractionSchema>;

export const DailyPostRetractionAnswerSchema = z.strictObject({
  contribution_id: uuid,
  state: z.literal("retracted"),
});
export type DailyPostRetractionAnswer = z.infer<typeof DailyPostRetractionAnswerSchema>;

const storedReach = z.strictObject({
  impressions: count,
  likes: count,
  reposts: count,
  replies: count,
  measured_at: isoUs,
});

export const DailyPostStatusSchema = z.strictObject({
  contribution_id: uuid,
  x_post_id: XId,
  local_date: z.iso.date(),
  epoch_index: z.number().int().positive(),
  state: DailyPostState,
  scores_after: isoUs,
  // The newest snapshot Hyphae holds, whether or not it arrived before the score.
  reach: storedReach.nullable(),
  // The effective decision: a later copy-rule or operator revision replaces an earlier one.
  score: z
    .strictObject({
      raw_quality: z.number().int().min(0).max(100),
      credited_quality: z.number().int().min(0).max(100),
      flags: z.array(z.string()),
      // The snapshot the reach bonus used, and the bonus as basis points (10000 = none).
      reach: z.strictObject({ impressions: count, measured_at: isoUs }).nullable(),
      reach_bps: z.number().int().min(10_000),
      point_units: z.string().regex(/^(0|[1-9]\d*)$/),
      points: z.string().regex(/^(0|[1-9]\d*)(\.\d*[1-9])?$/),
      explanation: z.string(),
      scored_at: isoUs,
      // False for a score recorded at or after the week's close: it explains, it does not pay.
      counts_this_week: z.boolean(),
    })
    .nullable(),
  as_of: isoUs,
});
export type DailyPostStatus = z.infer<typeof DailyPostStatusSchema>;

// The creation time X encodes in a status id (a snowflake): milliseconds since the Unix epoch.
// posted_at must agree with it within POSTED_AT_TOLERANCE_MS, so an old post cannot be sent
// as today's.
const X_EPOCH_MS = 1_288_834_974_657n;
export const xIdTimeMs = (id: string): number => Number((BigInt(id) >> 22n) + X_EPOCH_MS);
export const POSTED_AT_TOLERANCE_MS = 5 * 60_000;
// A post is today's when Hyphae receives it within this long after posted_at.
export const POST_MAX_AGE_MS = 24 * 3_600_000;

// Hyphae's own bounds, whatever Organic checked:
// - the X account (its id, a snowflake, carries its creation time) is at least this old at
//   posted_at. A sequential id from before snowflakes reads as 2010, so it always passes;
export const X_ACCOUNT_MIN_AGE_MS = 30 * 86_400_000;
// - a member has at most this many daily posts counted in one reward week, whatever local_date
//   says: one a local day, and a week of 168 hours touches eight local days anywhere but UTC (a
//   local day may start up to 14 hours from the UTC one, so local dates alone would allow nine);
export const MAX_DAILY_POSTS_PER_WEEK = 8;
// - a reach snapshot counts only when Hyphae receives it within this long after its
//   measured_at; a later one is kept and shown, never counted.
export const REACH_MAX_DELAY_MS = 5 * 60_000;

// Every error code a daily-post route answers, in a `{ error }` body.
export const DAILY_POST_ERRORS = [
  "bad_request",
  "no_ticker",
  "post_too_old",
  "posted_at_mismatch",
  "local_date_mismatch",
  "x_account_too_new",
  "unauthorized",
  "stale_request",
  "community_not_registered",
  "intake_paused",
  "not_open",
  "daily_posts_not_enabled",
  "not_enabled",
  "not_found",
  "idempotency_conflict",
  "daily_limit",
  "weekly_limit",
  "week_closing",
  "duplicate_post",
  "x_account_taken",
  "reach_conflict",
  "already_scored",
  "not_configured",
  "unavailable",
] as const;
export type DailyPostError = (typeof DAILY_POST_ERRORS)[number];
