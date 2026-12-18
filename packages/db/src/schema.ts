import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const id = () => uuid("id").primaryKey().defaultRandom();
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const communities = pgTable(
  "communities",
  {
    id: id(),
    mint: text("mint").notNull().unique(),
    name: text("name").notNull(),
    telegramChatId: bigint("telegram_chat_id", { mode: "bigint" }).notNull().unique(),
    adminTelegramUserId: bigint("admin_telegram_user_id", { mode: "bigint" }).notNull(),
    rubricVersion: text("rubric_version").notNull(),
    rubric: jsonb("rubric").notNull(),
    publisherPubkey: text("publisher_pubkey"),
    chainAddress: text("chain_address"),
    // Explicit reward intake pause (O4): null means intake is allowed. Epochs keep their schedule.
    rewardIntakePausedAt: timestamp("reward_intake_paused_at", { withTimezone: true }),
    // P12: set by the operator after the go/no-go. Null means no epoch of this community is payable.
    firstPaidEpoch: integer("first_paid_epoch"),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "communities_first_paid_epoch_positive",
      sql`${t.firstPaidEpoch} is null or ${t.firstPaidEpoch} >= 1`,
    ),
  ],
);

export const linkMethod = pgEnum("link_method", ["paste", "signature"]);

export const members = pgTable(
  "members",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    // Null for a member known only by Organic (organic_members, a daily post).
    telegramUserId: bigint("telegram_user_id", { mode: "bigint" }),
    telegramUsername: text("telegram_username"),
    // Null until the member links a wallet: a member may earn first (ruled 2026-10-07). Payment
    // reads the signed link valid at the close from member_wallet_links, never this column.
    wallet: text("wallet"),
    // X accounts this member has submitted from; bound on first sight, max 3 (see bindHandle).
    xHandles: jsonb("x_handles").$type<string[]>().notNull().default([]),
    linkMethod: linkMethod("link_method"),
    linkedAt: timestamp("linked_at", { withTimezone: true }).defaultNow(),
  },
  (t) => [
    uniqueIndex("members_community_tg").on(t.communityId, t.telegramUserId),
    // Nulls are distinct here, so any number of members can be without a wallet.
    uniqueIndex("members_community_wallet").on(t.communityId, t.wallet),
    check(
      "members_wallet_link_together",
      sql`(${t.wallet} is null) = (${t.linkMethod} is null) and (${t.wallet} is null) = (${t.linkedAt} is null)`,
    ),
  ],
);

export const taskKind = pgEnum("task_kind", ["raid", "open"]);
export const taskStatus = pgEnum("task_status", ["proposed", "rejected", "open", "closed"]);

export const tasks = pgTable(
  "tasks",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    kind: taskKind("kind").notNull(),
    status: taskStatus("status").notNull(),
    targetUrl: text("target_url"),
    targetText: text("target_text"),
    targetAuthor: text("target_author"),
    brief: text("brief").notNull().default(""),
    opensAt: timestamp("opens_at", { withTimezone: true }).notNull(),
    closesAt: timestamp("closes_at", { withTimezone: true }).notNull(),
    proposedBy: uuid("proposed_by").references(() => members.id),
    proposalScore: integer("proposal_score"),
    proposalReasoning: text("proposal_reasoning"),
    telegramMessageId: integer("telegram_message_id"),
    createdAt: createdAt(),
  },
  (t) => [
    // A daily-post task: kind `open` with no target post and no announcement, one per community
    // and UTC day. Older `open` briefs carry a post or an announcement and are not covered.
    uniqueIndex("tasks_daily_post_day")
      .on(t.communityId, t.opensAt)
      .where(sql`${t.kind} = 'open' and ${t.targetUrl} is null and ${t.telegramMessageId} is null`),
  ],
);

// The member an Organic user's daily posts are credited to, per community. A table of its own, so
// the members row (read everywhere) is unchanged and an image runs before migration 0024. Written
// once under the community lock with the member row it names; never updated. Organic is trusted
// for the id only because its requests are signed.
export const organicMembers = pgTable(
  "organic_members",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    organicUserId: uuid("organic_user_id").notNull(),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("organic_members_user").on(t.communityId, t.organicUserId),
    uniqueIndex("organic_members_member").on(t.memberId),
  ],
);

// Private, voluntary raid alerts. These rows grant no task, scoring or reward authority.
export const raidSubscriptions = pgTable(
  "raid_subscriptions",
  {
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    telegramUserId: bigint("telegram_user_id", { mode: "bigint" }).notNull(),
    enabled: boolean("enabled").notNull(),
    revision: integer("revision").notNull().default(1),
    enabledAt: timestamp("enabled_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.communityId, t.telegramUserId] }),
    check("raid_subscriptions_user_positive", sql`${t.telegramUserId} > 0`),
    check("raid_subscriptions_revision_positive", sql`${t.revision} > 0`),
  ],
);

export const raidAnnouncements = pgTable(
  "raid_announcements",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    telegramChatId: bigint("telegram_chat_id", { mode: "bigint" }).notNull(),
    telegramMessageId: integer("telegram_message_id").notNull(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id),
  },
  (t) => [
    uniqueIndex("raid_announcements_source").on(
      t.communityId,
      t.telegramChatId,
      t.telegramMessageId,
    ),
    uniqueIndex("raid_announcements_task").on(t.taskId),
  ],
);

export const raidDeliveryStatus = pgEnum("raid_delivery_status", [
  "pending",
  "sending",
  "sent",
  "skipped",
  "failed",
  "uncertain",
]);
export const raidDeliveries = pgTable(
  "raid_deliveries",
  {
    id: id(),
    announcementId: uuid("announcement_id")
      .notNull()
      .references(() => raidAnnouncements.id),
    telegramUserId: bigint("telegram_user_id", { mode: "bigint" }).notNull(),
    subscriptionRevision: integer("subscription_revision").notNull(),
    dispatchStarted: boolean("dispatch_started").notNull().default(false),
    status: raidDeliveryStatus("status").notNull().default("pending"),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull(),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    reason: text("reason"),
  },
  (t) => [
    uniqueIndex("raid_deliveries_recipient").on(t.announcementId, t.telegramUserId),
    index("raid_deliveries_pending").on(t.status, t.nextAttemptAt),
    check("raid_deliveries_user_positive", sql`${t.telegramUserId} > 0`),
    check("raid_deliveries_revision_positive", sql`${t.subscriptionRevision} > 0`),
  ],
);

// One group recap per ended raid (closed, or its window over; never cancelled). The claim is
// committed before the send, so a row left in "sending" may have been posted and is never retried.
// A Telegram 429 is retried once: the retry's claim sets retry_used, and a second 429 is final.
export const raidRecaps = pgTable("raid_recaps", {
  taskId: uuid("task_id")
    .primaryKey()
    .references(() => tasks.id),
  communityId: uuid("community_id")
    .notNull()
    .references(() => communities.id),
  status: raidDeliveryStatus("status").notNull(),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull(),
  retryUsed: boolean("retry_used").notNull().default(false),
  attemptedAt: timestamp("attempted_at", { withTimezone: true }).notNull(),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  telegramMessageId: integer("telegram_message_id"),
  reason: text("reason"),
});

export const raidCardFormat = pgEnum("raid_card_format", ["photo", "text"]);
export const raidCardState = pgEnum("raid_card_state", ["open", "ended", "cancelled", "gone"]);

// A raid's live group card: what was last drawn on it and when to look again.
export const raidCards = pgTable(
  "raid_cards",
  {
    taskId: uuid("task_id")
      .primaryKey()
      .references(() => tasks.id),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    telegramChatId: bigint("telegram_chat_id", { mode: "bigint" }).notNull(),
    telegramMessageId: integer("telegram_message_id").notNull(),
    format: raidCardFormat("format").notNull(),
    state: raidCardState("state").notNull(),
    renderedHash: text("rendered_hash").notNull(),
    // Null once the card is final.
    nextRefreshAt: timestamp("next_refresh_at", { withTimezone: true }),
    // A claim's lease, and the back-off after a failed edit.
    holdUntil: timestamp("hold_until", { withTimezone: true }),
    pinnedAt: timestamp("pinned_at", { withTimezone: true }),
    unpinnedAt: timestamp("unpinned_at", { withTimezone: true }),
    pinError: text("pin_error"),
    resultsMessageId: integer("results_message_id"),
    createdAt: createdAt(),
  },
  (t) => [index("raid_cards_due").on(t.nextRefreshAt)],
);

export const contributionKind = pgEnum("contribution_kind", ["reply", "quote", "post", "text"]);

// Append-only. Never UPDATE; a correction is a new row.
export const contributions = pgTable(
  "contributions",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id),
    taskId: uuid("task_id").references(() => tasks.id),
    kind: contributionKind("kind").notNull(),
    url: text("url"),
    text: text("text").notNull(),
    oembed: jsonb("oembed"),
    // Null for a daily post Organic sent, which has no Telegram message.
    telegramMessageId: integer("telegram_message_id"),
    submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("contributions_community_submitted").on(t.communityId, t.submittedAt)],
);

// Append-only. One row per model call; the audit page reads this.
export const scoringRuns = pgTable("scoring_runs", {
  id: id(),
  contributionId: uuid("contribution_id")
    .notNull()
    .references(() => contributions.id),
  model: text("model").notNull(),
  rubricVersion: text("rubric_version").notNull(),
  promptHash: text("prompt_hash").notNull(),
  input: jsonb("input").notNull(),
  output: jsonb("output").notNull(),
  score: integer("score").notNull(),
  timingMultiplier: integer("timing_multiplier_bps").notNull(), // 0–10000
  flags: jsonb("flags").notNull(),
  reasoning: text("reasoning").notNull(),
  latencyMs: integer("latency_ms").notNull(),
  costMicroUsd: integer("cost_micro_usd").notNull(),
  evidenceHash: text("evidence_hash").notNull().unique(),
  createdAt: createdAt(),
});

// Private intake prompts bind a single caller to an explicit raid and declared kind.
export const raidSubmissionSessions = pgTable(
  "raid_submission_sessions",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id),
    telegramUserId: bigint("telegram_user_id", { mode: "bigint" }).notNull(),
    kind: text("kind").$type<"reply" | "quote">().notNull(),
    promptMessageId: integer("prompt_message_id"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("raid_submission_sessions_prompt").on(t.telegramUserId, t.promptMessageId),
    check("raid_submission_sessions_kind", sql`${t.kind} in ('reply', 'quote')`),
    check("raid_submission_sessions_user", sql`${t.telegramUserId} > 0`),
  ],
);

// One receipt per accepted prompt; verification describes evidence, never a model verdict.
export const raidSubmissionReceipts = pgTable(
  "raid_submission_receipts",
  {
    id: id(),
    sessionId: uuid("session_id")
      .notNull()
      .unique()
      .references(() => raidSubmissionSessions.id),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id),
    contributionId: uuid("contribution_id")
      .notNull()
      .unique()
      .references(() => contributions.id),
    artifactKey: text("artifact_key").notNull(),
    relationStatus: text("relation_status").notNull().default("unverified"),
    ownershipStatus: text("ownership_status").notNull().default("unverified"),
    queueStatus: text("queue_status").notNull().default("pending"),
    receivedAt: createdAt(),
  },
  (t) => [
    uniqueIndex("raid_submission_receipts_artifact").on(t.communityId, t.artifactKey),
    check("raid_submission_receipts_queue", sql`${t.queueStatus} in ('pending', 'queued')`),
    check(
      "raid_submission_receipts_verification",
      sql`${t.relationStatus} = 'unverified' and ${t.ownershipStatus} = 'unverified'`,
    ),
  ],
);

// Member reports are append-only requests, never score corrections or allocation writes.
export const submissionIssues = pgTable(
  "submission_issues",
  {
    id: id(),
    receiptId: uuid("receipt_id")
      .notNull()
      .references(() => raidSubmissionReceipts.id),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id),
    telegramMessageId: integer("telegram_message_id").notNull(),
    text: text("text").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("submission_issues_retry").on(t.receiptId, t.telegramMessageId)],
);

// Cancellation stops future intake only. Existing contribution/reward history remains intact.
export const raidLifecycleEvents = pgTable(
  "raid_lifecycle_events",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id),
    actorTelegramUserId: bigint("actor_telegram_user_id", { mode: "bigint" }).notNull(),
    action: text("action").$type<"opened" | "closed" | "cancelled">().notNull(),
    reason: text("reason").notNull(),
    telegramMessageId: integer("telegram_message_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("raid_lifecycle_events_transition").on(t.taskId, t.action),
    check("raid_lifecycle_events_action", sql`${t.action} in ('opened', 'closed', 'cancelled')`),
  ],
);

export const epochStatus = pgEnum("epoch_status", ["open", "closed", "published"]);

export const epochs = pgTable(
  "epochs",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    index: integer("index").notNull(),
    status: epochStatus("status").notNull().default("open"),
    opensAt: timestamp("opens_at", { withTimezone: true }).notNull(),
    closesAt: timestamp("closes_at", { withTimezone: true }).notNull(),
    root: text("root"),
    potLamports: bigint("pot_lamports", { mode: "bigint" }),
    rubricHash: text("rubric_hash"),
    publishTx: text("publish_tx"),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    // The pinned reward configuration. Null marks a legacy epoch that cannot admit reward intake.
    rewardConfigId: uuid("reward_config_id").references(() => rewardConfigs.id),
  },
  (t) => [uniqueIndex("epochs_community_index").on(t.communityId, t.index)],
);

export const leaves = pgTable(
  "leaves",
  {
    id: id(),
    epochId: uuid("epoch_id")
      .notNull()
      .references(() => epochs.id),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id),
    wallet: text("wallet").notNull(),
    score: bigint("score", { mode: "bigint" }).notNull(),
    amountLamports: bigint("amount_lamports", { mode: "bigint" }).notNull(),
    evidenceHash: text("evidence_hash").notNull(),
    proof: jsonb("proof").notNull(), // hex[] sibling hashes
    claimTx: text("claim_tx"),
  },
  (t) => [
    uniqueIndex("leaves_epoch_wallet").on(t.epochId, t.wallet),
    // The public wallet-claims read looks leaves up by wallet alone.
    index("leaves_wallet").on(t.wallet),
  ],
);

// A text's H-CONTRACT B2 tagged hash, computed in SQL: sha256(tag || 0x00 || utf8(text)).
const taggedHashSql = (tag: string, text: AnyPgColumn) =>
  sql`encode(sha256(convert_to(${sql.raw(`'${tag}'`)}, 'UTF8') || '\\x00'::bytea || convert_to(${text}, 'UTF8')), 'hex')`;

// The publication intent: stored before any send, never updated. The audit manifest's exact
// hyphae-c14n/1 bytes are what the on-chain audit hash commits to; a CHECK ties each hash to them.
export const epochPublications = pgTable(
  "epoch_publications",
  {
    id: id(),
    epochId: uuid("epoch_id")
      .notNull()
      .references(() => epochs.id),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    // The on-chain community account the intent is published under.
    communityAddress: text("community_address").notNull(),
    root: text("root").notNull(),
    auditHash: text("audit_hash").notNull(),
    auditManifest: text("audit_manifest").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("epoch_publications_epoch").on(t.epochId),
    check("epoch_publications_root_format", sql`${t.root} ~ '^[0-9a-f]{64}$'`),
    check(
      "epoch_publications_audit_hash",
      sql`${t.auditHash} = ${taggedHashSql("hyphae/epoch-audit/v1", t.auditManifest)}`,
    ),
  ],
);

// Every member-epoch manifest of an intent, byte for byte (B7); its hash is the leaf's evidence.
export const epochPublicationMembers = pgTable(
  "epoch_publication_members",
  {
    id: id(),
    publicationId: uuid("publication_id")
      .notNull()
      .references(() => epochPublications.id),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id),
    manifestHash: text("manifest_hash").notNull(),
    manifest: text("manifest").notNull(),
  },
  (t) => [
    uniqueIndex("epoch_publication_members_publication_member").on(t.publicationId, t.memberId),
    check(
      "epoch_publication_members_hash",
      sql`${t.manifestHash} = ${taggedHashSql("hyphae/member-epoch/v1", t.manifest)}`,
    ),
  ],
);

// Immutable reward configuration bundles (O4). Insert-only.
export const rewardConfigs = pgTable(
  "reward_configs",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    payloadVersion: integer("payload_version").notNull(),
    payload: jsonb("payload").notNull(),
    // Internal digest of the versioned canonical payload. Not the O7 configuration hash.
    digest: text("digest").notNull(),
    configHash: text("config_hash"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("reward_configs_community_digest").on(t.communityId, t.digest),
    check("reward_configs_hash_format", sql`${t.configHash} ~ '^[0-9a-f]{64}$'`),
  ],
);

export const rewardProposalStatus = pgEnum("reward_proposal_status", [
  "pending",
  "activated",
  "superseded",
  "cancelled",
]);

// Proposal and activation history (O4). A row changes status once; its values never change.
export const rewardConfigProposals = pgTable(
  "reward_config_proposals",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    configId: uuid("config_id")
      .notNull()
      .references(() => rewardConfigs.id),
    proposedBy: text("proposed_by").notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }).notNull(),
    acceptedInEpoch: integer("accepted_in_epoch"), // null only for the bootstrap activation
    earliestActivationEpoch: integer("earliest_activation_epoch").notNull(),
    status: rewardProposalStatus("status").notNull(),
    activatedEpochIndex: integer("activated_epoch_index"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedReason: text("resolved_reason"),
  },
  (t) => [
    uniqueIndex("reward_config_proposals_one_pending")
      .on(t.communityId)
      .where(sql`${t.status} = 'pending'`),
    index("reward_config_proposals_community_accepted").on(t.communityId, t.acceptedAt),
  ],
);

// Pilot amendment of an open epoch's scoring prompt. Insert-only, recorded before it takes effect:
// contributions admitted at or after effective_at pin to_config_id. Amendments of one epoch form a
// chain: each starts from the config in force, and a config is amended away from only once.
export const rewardConfigAmendments = pgTable(
  "reward_config_amendments",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    epochId: uuid("epoch_id")
      .notNull()
      .references(() => epochs.id),
    fromConfigId: uuid("from_config_id")
      .notNull()
      .references(() => rewardConfigs.id),
    toConfigId: uuid("to_config_id")
      .notNull()
      .references(() => rewardConfigs.id),
    fromPromptVersion: text("from_prompt_version").notNull(),
    fromPromptTemplateHash: text("from_prompt_template_hash").notNull(),
    toPromptVersion: text("to_prompt_version").notNull(),
    toPromptTemplateHash: text("to_prompt_template_hash").notNull(),
    effectiveAt: timestamp("effective_at", { withTimezone: true }).notNull(),
    actor: text("actor").notNull(),
    reason: text("reason").notNull(),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("reward_config_amendments_epoch_from").on(t.epochId, t.fromConfigId),
    check("reward_config_amendments_future", sql`${t.effectiveAt} > ${t.recordedAt}`),
    check("reward_config_amendments_changes", sql`${t.fromConfigId} <> ${t.toConfigId}`),
    check(
      "reward_config_amendments_hash_format",
      sql`${t.fromPromptTemplateHash} ~ '^[0-9a-f]{64}$' and ${t.toPromptTemplateHash} ~ '^[0-9a-f]{64}$'`,
    ),
  ],
);

// Immutable reward intake (O2/O3): one row per admitted contribution. Insert-only. A re-entry
// (O3) is a new row in a later epoch for the same artifact, pointing at the original intake.
export const rewardIntakes = pgTable(
  "reward_intakes",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id),
    epochId: uuid("epoch_id")
      .notNull()
      .references(() => epochs.id),
    configId: uuid("config_id")
      .notNull()
      .references(() => rewardConfigs.id),
    contributionId: uuid("contribution_id")
      .notNull()
      .references(() => contributions.id),
    taskId: uuid("task_id").references(() => tasks.id),
    artifactKey: text("artifact_key").notNull(), // "x:status:<id>" or "text:sha256:<hex>"
    idempotencyKey: text("idempotency_key").notNull(), // "tg:<chat_id>:<message_id>"
    acceptedAt: timestamp("accepted_at", { withTimezone: true }).notNull(),
    capture: jsonb("capture").notNull(),
    evidenceHash: text("evidence_hash"),
    reentryOf: uuid("reentry_of").references((): AnyPgColumn => rewardIntakes.id),
  },
  (t) => [
    uniqueIndex("reward_intakes_contribution").on(t.contributionId),
    uniqueIndex("reward_intakes_community_artifact")
      .on(t.communityId, t.artifactKey)
      .where(sql`${t.reentryOf} is null`),
    uniqueIndex("reward_intakes_epoch_artifact").on(t.epochId, t.artifactKey),
    uniqueIndex("reward_intakes_community_idempotency").on(t.communityId, t.idempotencyKey),
    index("reward_intakes_epoch_member").on(t.epochId, t.memberId),
    check("reward_intakes_hash_format", sql`${t.evidenceHash} ~ '^[0-9a-f]{64}$'`),
  ],
);

// Effort slots (O2). One row per (epoch, member, ordinal); counters only ever grow, and the
// generation is the fence a dispatch must still hold to complete.
export const rewardSlotState = pgEnum("reward_slot_state", ["open", "reserved", "consumed"]);

export const rewardSlots = pgTable(
  "reward_slots",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id),
    epochId: uuid("epoch_id")
      .notNull()
      .references(() => epochs.id),
    ordinal: integer("ordinal").notNull(),
    state: rewardSlotState("state").notNull().default("open"),
    generation: integer("generation").notNull().default(0),
    candidatesUsed: integer("candidates_used").notNull().default(0),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    consumedDecisionId: uuid("consumed_decision_id").references(
      (): AnyPgColumn => rewardDecisions.id,
    ),
  },
  (t) => [
    uniqueIndex("reward_slots_epoch_member_ordinal").on(t.epochId, t.memberId, t.ordinal),
    check("reward_slots_ordinal_positive", sql`${t.ordinal} >= 1`),
    check("reward_slots_candidates_bound", sql`${t.candidatesUsed} between 0 and 3`),
  ],
);

export const rewardNominationKind = pgEnum("reward_nomination_kind", ["new_work", "upgrade"]);
export const rewardNominationState = pgEnum("reward_nomination_state", [
  "pending_evidence",
  "ready",
  "evaluating",
  "pending_reconciliation",
  "completed_eligible",
  "completed_ineligible",
  "withdrawn",
  "expired_at_close",
  "completed_after_cutoff",
]);

// Explicit effort nominations (O2): the candidates of a slot.
export const rewardNominations = pgTable(
  "reward_nominations",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id),
    epochId: uuid("epoch_id")
      .notNull()
      .references(() => epochs.id),
    slotId: uuid("slot_id")
      .notNull()
      .references(() => rewardSlots.id),
    candidateOrdinal: integer("candidate_ordinal").notNull(),
    contributionId: uuid("contribution_id")
      .notNull()
      .references(() => contributions.id),
    intakeId: uuid("intake_id")
      .notNull()
      .references(() => rewardIntakes.id),
    kind: rewardNominationKind("kind").notNull(),
    state: rewardNominationState("state").notNull(),
    pendingReason: text("pending_reason"),
    idempotencyKey: text("idempotency_key").notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("reward_nominations_slot_candidate").on(t.slotId, t.candidateOrdinal),
    uniqueIndex("reward_nominations_community_idempotency").on(t.communityId, t.idempotencyKey),
    uniqueIndex("reward_nominations_one_live")
      .on(t.contributionId)
      .where(sql`${t.state} <> 'withdrawn'`),
    check("reward_nominations_candidate_bound", sql`${t.candidateOrdinal} between 1 and 3`),
  ],
);

// Free evidence retrieval rounds per artifact and epoch (O2). Round 1 is the admission capture.
export const rewardRetrievals = pgTable(
  "reward_retrievals",
  {
    id: id(),
    contributionId: uuid("contribution_id")
      .notNull()
      .references(() => contributions.id),
    epochId: uuid("epoch_id")
      .notNull()
      .references(() => epochs.id),
    round: integer("round").notNull(),
    outcome: text("outcome").notNull(), // "complete" or the essential gap
    limitations: jsonb("limitations").$type<string[]>().notNull(),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("reward_retrievals_contribution_epoch_round").on(
      t.contributionId,
      t.epochId,
      t.round,
    ),
    check("reward_retrievals_round_bound", sql`${t.round} between 1 and 3`),
  ],
);

export const rewardDispatchPurpose = pgEnum("reward_dispatch_purpose", [
  "quality",
  "quality_effort",
  "effort",
]);
export const rewardDispatchState = pgEnum("reward_dispatch_state", [
  "dispatched",
  "completed",
  "pending_reconciliation",
  "not_sent_proven",
]);

// Possibly billable model calls (O2). The row is committed before the call, so its existence
// means "may have been sent"; only an operator record of proven non-dispatch frees the budget.
export const rewardDispatches = pgTable(
  "reward_dispatches",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    contributionId: uuid("contribution_id")
      .notNull()
      .references(() => contributions.id),
    nominationId: uuid("nomination_id").references(() => rewardNominations.id),
    slotId: uuid("slot_id").references(() => rewardSlots.id),
    purpose: rewardDispatchPurpose("purpose").notNull(),
    fence: integer("fence").notNull(),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    state: rewardDispatchState("state").notNull(),
    model: text("model").notNull(),
    promptVersion: text("prompt_version").notNull(),
    promptHash: text("prompt_hash").notNull(),
    inputHash: text("input_hash").notNull(),
    input: jsonb("input").notNull(),
    output: jsonb("output"),
    outputHash: text("output_hash"),
    latencyMs: integer("latency_ms"),
    costMicroUsd: integer("cost_micro_usd"),
    error: text("error"),
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true }).notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    reconcileReason: text("reconcile_reason"),
  },
  (t) => [
    uniqueIndex("reward_dispatches_one_per_slot")
      .on(t.slotId)
      .where(sql`${t.state} <> 'not_sent_proven'`),
    uniqueIndex("reward_dispatches_one_quality")
      .on(t.contributionId)
      .where(sql`${t.purpose} = 'quality' and ${t.state} <> 'not_sent_proven'`),
  ],
);

export const rewardEffort = pgEnum("reward_effort", ["eligible", "ineligible", "not_nominated"]);

// Completed reward decisions (O6). A linear lineage per contribution: revision 1 has no
// predecessor, each later revision names exactly one, and no predecessor has two successors.
export const rewardDecisions = pgTable(
  "reward_decisions",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    contributionId: uuid("contribution_id")
      .notNull()
      .references(() => contributions.id),
    epochId: uuid("epoch_id")
      .notNull()
      .references(() => epochs.id),
    configId: uuid("config_id")
      .notNull()
      .references(() => rewardConfigs.id),
    revision: integer("revision").notNull(),
    predecessorId: uuid("predecessor_id").references((): AnyPgColumn => rewardDecisions.id),
    decisionHash: text("decision_hash"),
    dispatchId: uuid("dispatch_id").references(() => rewardDispatches.id),
    nominationId: uuid("nomination_id").references(() => rewardNominations.id),
    rawQuality: integer("raw_quality").notNull(),
    creditedQuality: integer("credited_quality").notNull(),
    flags: jsonb("flags").notNull(),
    effort: rewardEffort("effort").notNull(),
    effortCriteria: jsonb("effort_criteria"),
    timingBps: integer("timing_bps").notNull(),
    multiplierBps: integer("multiplier_bps").notNull(),
    pointUnits: bigint("point_units", { mode: "bigint" }).notNull(),
    explanation: text("explanation").notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }).notNull(),
    // accepted_at < the origin epoch's closesAt, decided under the community lock (O3).
    affectsAllocation: boolean("affects_allocation").notNull(),
    // Set after Telegram accepts the member's message; null past the grace means it was lost.
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
    // Operator correction audit (O6): all three set on a correction row, all null otherwise.
    correctionActor: text("correction_actor"),
    correctionReason: text("correction_reason"),
    correctionEvidence: jsonb("correction_evidence").$type<string[]>(),
    idempotencyKey: text("idempotency_key"),
  },
  (t) => [
    uniqueIndex("reward_decisions_contribution_revision").on(t.contributionId, t.revision),
    // A post's latest revision that counts toward its week in one probe: the daily-post copy check
    // reads it for each earlier post it walks (apps/api rewards/copy.ts scanEarlier).
    index("reward_decisions_allocation_revision")
      .on(t.contributionId, t.revision)
      .where(sql`${t.affectsAllocation}`),
    uniqueIndex("reward_decisions_predecessor").on(t.predecessorId),
    uniqueIndex("reward_decisions_community_idempotency")
      .on(t.communityId, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} is not null`),
    check("reward_decisions_revision_positive", sql`${t.revision} >= 1`),
    check("reward_decisions_hash_format", sql`${t.decisionHash} ~ '^[0-9a-f]{64}$'`),
    check(
      "reward_decisions_correction_complete",
      sql`(${t.correctionActor} is null) = (${t.correctionReason} is null) and (${t.correctionActor} is null) = (${t.correctionEvidence} is null)`,
    ),
    // A correction has a predecessor and no model dispatch of its own.
    check(
      "reward_decisions_correction_shape",
      sql`${t.correctionActor} is null or (${t.predecessorId} is not null and ${t.dispatchId} is null)`,
    ),
  ],
);

// The frozen close of one epoch (O3/O6). Insert-only; written once, under the community lock.
export const rewardEpochSnapshots = pgTable("reward_epoch_snapshots", {
  id: id(),
  communityId: uuid("community_id")
    .notNull()
    .references(() => communities.id),
  epochId: uuid("epoch_id")
    .notNull()
    .unique()
    .references(() => epochs.id),
  // The scheduled cutoff; the close itself may run later.
  closesAt: timestamp("closes_at", { withTimezone: true }).notNull(),
  closedAt: timestamp("closed_at", { withTimezone: true }).notNull(),
  cutoffAssumption: text("cutoff_assumption").notNull(),
});

export const rewardSnapshotReason = pgEnum("reward_snapshot_reason", [
  "pending_at_close",
  "pending_reconciliation",
  "excluded",
]);

// Every admitted contribution of the epoch: its selected decision, or why it has none.
export const rewardSnapshotEntries = pgTable(
  "reward_snapshot_entries",
  {
    id: id(),
    snapshotId: uuid("snapshot_id")
      .notNull()
      .references(() => rewardEpochSnapshots.id),
    contributionId: uuid("contribution_id")
      .notNull()
      .references(() => contributions.id),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id),
    decisionId: uuid("decision_id").references(() => rewardDecisions.id),
    decisionHash: text("decision_hash"),
    revision: integer("revision"),
    reason: rewardSnapshotReason("reason"),
    pointUnits: bigint("point_units", { mode: "bigint" }).notNull(),
  },
  (t) => [
    uniqueIndex("reward_snapshot_entries_snapshot_contribution").on(t.snapshotId, t.contributionId),
    index("reward_snapshot_entries_contribution").on(t.contributionId),
    check("reward_snapshot_entries_hash_format", sql`${t.decisionHash} ~ '^[0-9a-f]{64}$'`),
    check(
      "reward_snapshot_entries_hash_selected",
      sql`${t.decisionId} is not null or ${t.decisionHash} is null`,
    ),
    check(
      "reward_snapshot_entries_selected_or_reason",
      sql`(${t.decisionId} is null) = (${t.revision} is null) and (${t.decisionId} is null) <> (${t.reason} is null) and (${t.reason} is null or ${t.pointUnits} = 0)`,
    ),
  ],
);

// Per-member totals (O5): exact units summed, whole points rounded once after aggregation.
export const rewardSnapshotMembers = pgTable(
  "reward_snapshot_members",
  {
    id: id(),
    snapshotId: uuid("snapshot_id")
      .notNull()
      .references(() => rewardEpochSnapshots.id),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id),
    pointUnits: bigint("point_units", { mode: "bigint" }).notNull(),
    wholePoints: bigint("whole_points", { mode: "bigint" }).notNull(),
  },
  (t) => [
    uniqueIndex("reward_snapshot_members_snapshot_member").on(t.snapshotId, t.memberId),
    index("reward_snapshot_members_member").on(t.memberId),
    check(
      "reward_snapshot_members_nonnegative",
      sql`${t.pointUnits} >= 0 and ${t.wholePoints} >= 0`,
    ),
    // O5 half-up rounding at 10^8 units per point, as wholePoints() computes it.
    check(
      "reward_snapshot_members_whole_points",
      sql`${t.wholePoints} = (${t.pointUnits} + 50000000) / 100000000`,
    ),
  ],
);

// Single-use, 15-minute handle a member receives in a private chat. Only the token digest is stored.
export const linkSessions = pgTable(
  "link_sessions",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    telegramUserId: bigint("telegram_user_id", { mode: "bigint" }).notNull(),
    telegramUsername: text("telegram_username"),
    tokenDigest: text("token_digest").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true, precision: 3 }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true, precision: 3 }),
    createdAt: createdAt(),
  },
  (t) => [index("link_sessions_community_user").on(t.communityId, t.telegramUserId)],
);

export const walletProofStatus = pgEnum("wallet_proof_status", ["pending", "consumed"]);

// One SDK proof request; the columns mirror the snapshot the SDK verifies against.
export const walletProofRequests = pgTable(
  "wallet_proof_requests",
  {
    requestId: uuid("request_id").primaryKey(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    linkSessionId: uuid("link_session_id")
      .notNull()
      .references(() => linkSessions.id),
    telegramUserId: text("telegram_user_id").notNull(),
    walletAddress: text("wallet_address").notNull(),
    nonceHash: text("nonce_hash").notNull(), // hex SHA-256
    origin: text("origin").notNull(),
    chain: text("chain").notNull(),
    issuedAt: timestamp("issued_at", { withTimezone: true, precision: 3 }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, precision: 3 }).notNull(),
    status: walletProofStatus("status").notNull().default("pending"),
    consumedAt: timestamp("consumed_at", { withTimezone: true, precision: 3 }),
  },
  (t) => [
    check("wallet_proof_lifetime", sql`${t.expiresAt} = ${t.issuedAt} + interval '5 minutes'`),
    index("wallet_proof_requests_session").on(t.linkSessionId),
  ],
);

// Append-only wallet history. members.wallet is the current value; a payout reads the link valid
// at the epoch's closesAt (D3), so a relink never retargets a closed epoch.
export const memberWalletLinks = pgTable(
  "member_wallet_links",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id),
    wallet: text("wallet").notNull(),
    method: linkMethod("method").notNull(),
    proofRequestId: uuid("proof_request_id").references(() => walletProofRequests.requestId),
    validFrom: timestamp("valid_from", { withTimezone: true, precision: 3 }).notNull(),
    validTo: timestamp("valid_to", { withTimezone: true, precision: 3 }),
  },
  (t) => [
    uniqueIndex("member_wallet_links_one_current").on(t.memberId).where(sql`${t.validTo} is null`),
    index("member_wallet_links_member_from").on(t.memberId, t.validFrom),
    // The public wallet record looks links up by wallet alone.
    index("member_wallet_links_wallet").on(t.wallet),
    check(
      "member_wallet_links_signature_has_proof",
      sql`${t.method} <> 'signature' or ${t.proofRequestId} is not null`,
    ),
    check(
      "member_wallet_links_interval",
      sql`${t.validTo} is null or ${t.validTo} > ${t.validFrom}`,
    ),
  ],
);

// Insert-only. The first 6/6 pass of one rules test by one member (P9); failed attempts are not kept.
export const rulesTestPasses = pgTable(
  "rules_test_passes",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id),
    testId: text("test_id").notNull(),
    // Microseconds: a millisecond column would round a pass just before closes_at up onto it.
    passedAt: timestamp("passed_at", { withTimezone: true }).notNull(),
  },
  (t) => [uniqueIndex("rules_test_passes_member_test").on(t.memberId, t.testId)],
);

// Insert-only. A member who shares a bound X handle with another member of the community is not
// paid for an epoch until an admin clears them for it (ruled 2026-10-21).
export const sharedHandleClearances = pgTable(
  "shared_handle_clearances",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    epochId: uuid("epoch_id")
      .notNull()
      .references(() => epochs.id),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id),
    note: text("note").notNull(),
    clearedAt: timestamp("cleared_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("shared_handle_clearances_epoch_member").on(t.epochId, t.memberId)],
);

export const holdCheckStatus = pgEnum("hold_check_status", [
  "pending",
  "holder",
  "below",
  "uncertain",
]);

// One logical hold check per member and paid epoch (P16). checkRound is reused on every retry;
// holder and below are final, pending and uncertain are retried. Token amounts and slots are u64.
export const holdChecks = pgTable(
  "hold_checks",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    epochId: uuid("epoch_id")
      .notNull()
      .references(() => epochs.id),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id),
    wallet: text("wallet").notNull(),
    mint: text("mint").notNull(),
    thresholdRaw: numeric("threshold_raw", { precision: 20, scale: 0 }).notNull(),
    checkRound: uuid("check_round").notNull(),
    status: holdCheckStatus("status").notNull().default("pending"),
    reason: text("reason"),
    attempts: integer("attempts").notNull().default(0),
    rawAmount: numeric("raw_amount", { precision: 20, scale: 0 }),
    decimals: integer("decimals"),
    provider: text("provider"),
    slot: numeric("slot", { precision: 20, scale: 0 }),
    observedAt: timestamp("observed_at", { withTimezone: true, precision: 3 }),
    checkedAt: timestamp("checked_at", { withTimezone: true, precision: 3 }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("hold_checks_epoch_member").on(t.epochId, t.memberId),
    check("hold_checks_threshold_positive", sql`${t.thresholdRaw} > 0`),
    // A confirmed result carries its whole observation; nothing else does.
    check(
      "hold_checks_observation",
      sql`(${t.status} in ('holder', 'below')) = (${t.rawAmount} is not null and ${t.decimals} is not null and ${t.provider} is not null and ${t.slot} is not null and ${t.observedAt} is not null)`,
    ),
  ],
);

// Insert-only. A recorded ruling, member by member, for a hold read that never completed in its
// window (ruled 2026-11-03 for MYCEL epoch 5, after a provider outage): the member is not payable
// for that epoch. The gate applies it only to a check still pending or uncertain once the window
// is over, so it can never override a holder or below observation.
export const holdRulings = pgTable(
  "hold_rulings",
  {
    id: id(),
    epochId: uuid("epoch_id")
      .notNull()
      .references(() => epochs.id),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id),
    verdict: text("verdict").notNull(),
    reason: text("reason").notNull(),
    actor: text("actor").notNull(),
    ruledAt: timestamp("ruled_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("hold_rulings_epoch_member").on(t.epochId, t.memberId),
    check("hold_rulings_verdict", sql`${t.verdict} = 'not_payable'`),
    check("hold_rulings_reason_actor", sql`btrim(${t.reason}) <> '' and btrim(${t.actor}) <> ''`),
  ],
);

// Raids posted by Organic's server through the signed integration route (contract 2026-10-30 §7).
// One row per community and idempotency key: the hash of the request it answers, the signing key
// and the actor Organic vouched for (kept for audit), and the first answer, which a repeat of the
// same request receives again. `announcing` until the raid's Telegram announcement is bound to it.
export const integrationRaidRequests = pgTable(
  "integration_raid_requests",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    idempotencyKey: uuid("idempotency_key").notNull(),
    requestHash: text("request_hash").notNull(),
    keyId: text("key_id").notNull(),
    actorOrganicUserId: text("actor_organic_user_id").notNull(),
    actorRole: text("actor_role").$type<"admin" | "steward">().notNull(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id),
    state: text("state").$type<"announcing" | "created">().notNull(),
    response: jsonb("response"),
    createdAt: createdAt(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("integration_raid_requests_key").on(t.communityId, t.idempotencyKey),
    uniqueIndex("integration_raid_requests_task").on(t.taskId),
    check("integration_raid_requests_role", sql`${t.actorRole} in ('admin', 'steward')`),
    check("integration_raid_requests_hash", sql`${t.requestHash} ~ '^[0-9a-f]{64}$'`),
    check(
      "integration_raid_requests_state",
      sql`(${t.state} = 'announcing' and ${t.response} is null and ${t.completedAt} is null) or (${t.state} = 'created' and ${t.response} is not null and ${t.completedAt} is not null)`,
    ),
  ],
);

// Automatic payout with a volume threshold and rollover (Organic design 2026-11-03, §7 and §10).
// The settings of one community, in force from an epoch index: the row with the greatest
// effective_from_index at or below an epoch's index decides that epoch. A community without a
// row keeps the operator's single-epoch publish path.
export const payoutPolicies = pgTable(
  "payout_policies",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    effectiveFromIndex: integer("effective_from_index").notNull(),
    // The minimum trading volume, in lamports of SOL.
    thresholdVolumeLamports: bigint("threshold_volume_lamports", { mode: "bigint" }).notNull(),
    // cumulative: the pending epochs' volume together; per_epoch: the latest epoch's alone.
    basis: text("basis").notNull(),
    // fee_derived volume: the share of each traded lamport that reaches the vault. Null makes
    // every volume unknown, so every epoch rolls over.
    rewardBpsOfVolume: integer("reward_bps_of_volume"),
    // Publish without a human when the worker holds the community's admin key.
    autoPublish: boolean("auto_publish").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("payout_policies_community_from").on(t.communityId, t.effectiveFromIndex),
    check("payout_policies_from_positive", sql`${t.effectiveFromIndex} >= 1`),
    check("payout_policies_threshold_positive", sql`${t.thresholdVolumeLamports} > 0`),
    check("payout_policies_basis", sql`${t.basis} in ('cumulative', 'per_epoch')`),
    check(
      "payout_policies_reward_bps",
      sql`${t.rewardBpsOfVolume} is null or ${t.rewardBpsOfVolume} between 1 and 10000`,
    ),
  ],
);

// One row per decided epoch, written once when the epoch's gate is final. A rolled-over epoch
// waits for a distribution; distribution_planned names the epoch whose index the stored intent
// publishes under; distributed names the epoch it was paid in.
export const epochPayoutDecisions = pgTable(
  "epoch_payout_decisions",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    epochId: uuid("epoch_id")
      .notNull()
      .references(() => epochs.id),
    policyId: uuid("policy_id")
      .notNull()
      .references(() => payoutPolicies.id),
    // The vault's free balance read at the decision; null when it could not be read. Free and
    // accrual are on-chain amounts; a Postgres bigint is signed, so these columns end at 2^63 − 1,
    // short of u64. Unreachable in practice (the whole SOL supply is about 5.8e17 lamports), and
    // the settle loop refuses a larger value before the insert (review round 2, P2).
    freeLamports: bigint("free_lamports", { mode: "bigint" }),
    accrualLamports: bigint("accrual_lamports", { mode: "bigint" }).notNull(),
    // Null when the volume was unknown, which never meets the threshold. Off-chain and unbounded:
    // a small reward share scales an accrual past a signed 64-bit integer, which must not block
    // the decision (review 2026-11-03, P2). Exact: numeric in Postgres, BigInt in code.
    volumeLamports: numeric("volume_lamports", { mode: "bigint" }),
    outcome: text("outcome").notNull(),
    reason: text("reason"),
    distributionEpochId: uuid("distribution_epoch_id").references(() => epochs.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("epoch_payout_decisions_epoch").on(t.epochId),
    index("epoch_payout_decisions_community").on(t.communityId),
    check(
      "epoch_payout_decisions_free_nonnegative",
      sql`${t.freeLamports} is null or ${t.freeLamports} >= 0`,
    ),
    check("epoch_payout_decisions_accrual_nonnegative", sql`${t.accrualLamports} >= 0`),
    check(
      "epoch_payout_decisions_volume_whole",
      sql`${t.volumeLamports} is null or (${t.volumeLamports} >= 0 and ${t.volumeLamports} = trunc(${t.volumeLamports}))`,
    ),
    check(
      "epoch_payout_decisions_outcome",
      sql`${t.outcome} in ('rolled_over', 'distribution_planned', 'distributed')`,
    ),
    check(
      "epoch_payout_decisions_distribution",
      sql`(${t.outcome} = 'rolled_over') = (${t.distributionEpochId} is null)`,
    ),
  ],
);

// The distribution intent (B11): stored before any send, never updated, like epoch_publications.
// epoch_id is the on-chain index epoch, the latest of the epochs the distribution pays.
export const distributionPublications = pgTable(
  "distribution_publications",
  {
    id: id(),
    epochId: uuid("epoch_id")
      .notNull()
      .references(() => epochs.id),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    communityAddress: text("community_address").notNull(),
    root: text("root").notNull(),
    auditHash: text("audit_hash").notNull(),
    auditManifest: text("audit_manifest").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("distribution_publications_epoch").on(t.epochId),
    check("distribution_publications_root_format", sql`${t.root} ~ '^[0-9a-f]{64}$'`),
    check(
      "distribution_publications_audit_hash",
      sql`${t.auditHash} = ${taggedHashSql("hyphae/distribution-audit/v1", t.auditManifest)}`,
    ),
  ],
);

// Every member-distribution manifest of an intent, byte for byte (B10); its hash is the leaf's
// evidence.
export const distributionPublicationMembers = pgTable(
  "distribution_publication_members",
  {
    id: id(),
    publicationId: uuid("publication_id")
      .notNull()
      .references(() => distributionPublications.id),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id),
    manifestHash: text("manifest_hash").notNull(),
    manifest: text("manifest").notNull(),
  },
  (t) => [
    uniqueIndex("distribution_publication_members_publication_member").on(
      t.publicationId,
      t.memberId,
    ),
    check(
      "distribution_publication_members_hash",
      sql`${t.manifestHash} = ${taggedHashSql("hyphae/member-distribution/v1", t.manifest)}`,
    ),
  ],
);

// Every member-epoch manifest (B7) of every epoch a distribution pays, byte for byte: the B10
// parts and the B11 audit commit to these hashes, so the bytes behind a leaf stay readable
// without a rebuild. epoch_id is the pending epoch the manifest describes, not the index epoch.
export const distributionPublicationEpochMembers = pgTable(
  "distribution_publication_epoch_members",
  {
    id: id(),
    publicationId: uuid("publication_id")
      .notNull()
      .references(() => distributionPublications.id),
    epochId: uuid("epoch_id")
      .notNull()
      .references(() => epochs.id),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id),
    manifestHash: text("manifest_hash").notNull(),
    manifest: text("manifest").notNull(),
  },
  (t) => [
    uniqueIndex("distribution_publication_epoch_members_publication_epoch_member").on(
      t.publicationId,
      t.epochId,
      t.memberId,
    ),
    check(
      "distribution_publication_epoch_members_hash",
      sql`${t.manifestHash} = ${taggedHashSql("hyphae/member-epoch/v1", t.manifest)}`,
    ),
  ],
);

// A member's daily post that Organic checked and forwarded (contract addendum 2026-12-17). One row
// per admitted post, written in the transaction that admits its contribution; later only the
// copy check's answer and progress and Organic's retraction are set on it. Organic answers for
// the checks; Hyphae keeps what it was told, keyed for the limits: one post per member and day
// (Organic's local date), one admission per X post, one member per X account (checked under the
// community lock).
export const dailyPosts = pgTable(
  "daily_posts",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id),
    contributionId: uuid("contribution_id")
      .notNull()
      .references(() => contributions.id),
    // The community's open task for the UTC day of admission, for display only.
    taskId: uuid("task_id").references(() => tasks.id),
    idempotencyKey: uuid("idempotency_key").notNull(),
    requestHash: text("request_hash").notNull(),
    keyId: text("key_id").notNull(),
    organicUserId: uuid("organic_user_id").notNull(),
    localDate: date("local_date", { mode: "string" }).notNull(),
    xPostId: text("x_post_id").notNull(),
    xAuthorId: text("x_author_id").notNull(),
    xHandle: text("x_handle").notNull(),
    postedAt: timestamp("posted_at", { withTimezone: true }).notNull(),
    // The first answer, returned again for the same request.
    response: jsonb("response").notNull(),
    // The text's length as the copy rule compares it (core copy-match.ts copyKey), so a later
    // week's post is compared only with earlier posts whose length could make it their copy.
    copyLength: integer("copy_length").notNull(),
    // The earlier week's earning daily post this one repeats, decided once by the copy-check job
    // (rewards/copy.ts runCopyCheck): those weeks are closed, so the answer never changes. Null
    // with no checked_at: not checked yet.
    earlierCopyOf: uuid("earlier_copy_of").references(() => contributions.id),
    earlierCopyCheckedAt: timestamp("earlier_copy_checked_at", {
      withTimezone: true,
      precision: 3,
    }),
    // How far the copy check has read the earlier weeks, in submission order (the community's
    // contributions by submitted_at, then id): the last contribution it read. Each job reads a
    // bounded part and the next one resumes here.
    earlierCopyScannedTo: uuid("earlier_copy_scanned_to").references(() => contributions.id),
    // Organic's retraction (the post was deleted, or Organic withdrew it), recorded only before
    // the post's scoring began: a retracted post is never scored, so it earns nothing.
    retractedAt: timestamp("retracted_at", { withTimezone: true, precision: 3 }),
    retractionReason: text("retraction_reason"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("daily_posts_key").on(t.communityId, t.idempotencyKey),
    uniqueIndex("daily_posts_contribution").on(t.contributionId),
    uniqueIndex("daily_posts_member_day").on(t.memberId, t.localDate),
    uniqueIndex("daily_posts_x_post").on(t.communityId, t.xPostId),
    index("daily_posts_x_author").on(t.communityId, t.xAuthorId),
    check("daily_posts_hash", sql`${t.requestHash} ~ '^[0-9a-f]{64}$'`),
    check(
      "daily_posts_x_ids",
      sql`${t.xPostId} ~ '^[1-9][0-9]{0,24}$' and ${t.xAuthorId} ~ '^[1-9][0-9]{0,24}$'`,
    ),
    check("daily_posts_copy_length", sql`${t.copyLength} >= 0`),
    check(
      "daily_posts_earlier_copy",
      sql`${t.earlierCopyOf} is null or ${t.earlierCopyCheckedAt} is not null`,
    ),
    check(
      "daily_posts_retraction",
      sql`(${t.retractedAt} is null) = (${t.retractionReason} is null) and (${t.retractionReason} is null or ${t.retractionReason} in ('deleted', 'withdrawn'))`,
    ),
  ],
);

// Reach snapshots of a daily post, as Organic read them from X. Insert-only: the latest
// measured_at among those received before the post's first decision sets its reach bonus; later
// ones are shown only. before_score is decided under the community lock when the row is written.
export const dailyPostReach = pgTable(
  "daily_post_reach",
  {
    id: id(),
    dailyPostId: uuid("daily_post_id")
      .notNull()
      .references(() => dailyPosts.id),
    impressions: bigint("impressions", { mode: "bigint" }).notNull(),
    likes: bigint("likes", { mode: "bigint" }).notNull(),
    reposts: bigint("reposts", { mode: "bigint" }).notNull(),
    replies: bigint("replies", { mode: "bigint" }).notNull(),
    measuredAt: timestamp("measured_at", { withTimezone: true, precision: 3 }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
    beforeScore: boolean("before_score").notNull(),
  },
  (t) => [
    uniqueIndex("daily_post_reach_measured").on(t.dailyPostId, t.measuredAt),
    check(
      "daily_post_reach_counts",
      sql`${t.impressions} >= 0 and ${t.likes} >= 0 and ${t.reposts} >= 0 and ${t.replies} >= 0`,
    ),
  ],
);
