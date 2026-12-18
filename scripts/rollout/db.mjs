// Production checks and one pinned migration release. Current release: migration 0024 for the
// daily posts Organic forwards (daily_posts, daily_post_reach, organic_members; members without a
// Telegram id and contributions without a Telegram message; the reward_decisions index the copy
// check reads; one open daily task per community and UTC day), pinned on 2026-12-18. Its three
// tables must be empty after it: the daily-post switch stays off until the postcheck passes. The
// 0023 release (the automatic payout, 2026-11-03) used it before, the 0022 release (Organic's
// signed raid route, 2026-11-02), the 0021 release (shared-handle clearances, 2026-10-26), the
// raid cards release for 0020, the 2026-10-11 release for 0018+0019, the Jev live scorer release
// for 0017, the pilot amendment release for 0016, the earn-first release for 0015 and the
// 2026-10-05 API rollout for 0013+0014 (see those plans and git history).
//
// Run from the exact-source worktree's packages/db, so the migrations folder and drivers are the
// ones the image was built from, in this order (the release plan has the rest):
//   node --env-file=<repo>/.env <repo>/scripts/rollout/db.mjs precheck > pre.json
//     (the worker running), then stop the worker and wait until a reward-recovery job has sat
//     unclaimed for WORKER_IDLE_MINUTES;
//   node --env-file=<repo>/.env <repo>/scripts/rollout/db.mjs migrate pre.json
//     (the worker stopped), then start the worker and wait for its next reward-recovery;
//   node --env-file=<repo>/.env <repo>/scripts/rollout/db.mjs postcheck pre.json
//
// The URL is read from DATABASE_URL and never printed. The Neon "-pooler" host is swapped for the
// direct host and lock_timeout=3s is sent as a startup option, so a migration that cannot get its
// locks fails fast instead of queueing member writes behind it.
//
// Matching public data only shows consistency: a recent Neon branch or copy would match too. The
// identity proof is liveness: migrate and postcheck require a reward-recovery completion newer
// than the precheck's, which only the database the live worker writes to can show.
//
// The worker is the one process that scores, checks copies and settles; migrate refuses while it
// runs. The script cannot see processes, only the queue they share: the worker is taken as
// stopped when no job is active, none started in the last WORKER_IDLE_MINUTES and a
// reward-recovery job (queued every 5 minutes by the API's scheduler as well as the worker's)
// has waited unclaimed past its start for that long. A worker that is up claims such a job
// within seconds. Jobs of pg-boss's own scheduler queue (__pgboss__*), which the API works too,
// are left out. While it is stopped, nothing writes reward_decisions, whose new index 0024
// builds without CONCURRENTLY, blocking writes to that table while it builds.
//
// This release pins no production digest: what production held when it was written could not be
// read from here. It pins the migration, every earlier migration's exact shape, the history that
// cannot change (the windows of epochs 1 to 6; epochs 2 and 3 published), and what must hold for
// any week (one open epoch, every earlier one closed with its snapshot, nothing planned or
// checked for the open one). Between the precheck and each later step, the community's rules and
// every epoch row, digests of its snapshot, hold checks and clearances included, must not move.
//
// Precheck and migrate refuse within RELEASE_AFTER_CLOSE_HOURS after the latest close (the hold
// checks and the payout decision of the week just closed run then) and once the database clock
// is past DEADLINE_MARGIN_HOURS before the open epoch's close, so the release cannot run into the
// close. The clock is read at the state read, again after the public reads, and inside the
// migration before every statement and the commit; a migration that crosses the deadline rolls
// back.
//
// 0024 also adds a unique index on one open daily task per community and opens_at; precheck and
// migrate refuse while tasks holds two such rows, so the migration never fails on it part way.
//
// Rehearsal: against a loopback database only, ROLLOUT_LIVE_FIXTURE=<json> replaces the live API
// reads with a file and ROLLOUT_DEADLINE=<ISO time> brings the deadline earlier, so a disposable
// Postgres can be checked and migrated. A non-loopback target always reads the live API and keeps
// the computed deadline. `pnpm test:rollout` (db.test.mjs, Docker) rehearses this release that
// way.
//
// Exit codes: 0 pass/applied, 1 fail or unexpected error (stop), 2 lock timeout (nothing applied).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

const MINT = "HudkzEWpcUnTYFZMMcbNdwk1S5Am26J2SyEh4NfFworg";
const PUBLIC_API = "https://hyphae-api.fly.dev";
// The migrations this release applies, in order, pinned by the SHA-256 of their SQL files.
const NEW_MIGRATIONS = {
  "0024_daily_posts": "5655a70915308e0deb062d7c3d2ce8a2d141cf1dd4cf7235d43e173f7518ad47",
};
// The windows of the first six epochs to the microsecond, as read on 2026-11-02 (pg's Date keeps
// milliseconds). Closed weeks never move.
const EPOCH_TIMES = {
  1: ["2026-09-25T00:00:00.000000", "2026-10-02T00:00:00.000000"],
  2: ["2026-10-02T00:00:00.000000", "2026-10-10T00:00:00.000000"],
  3: ["2026-10-10T00:00:00.000000", "2026-10-17T00:00:00.000000"],
  4: ["2026-10-17T00:00:00.000000", "2026-10-24T00:00:00.000000"],
  5: ["2026-10-24T00:00:00.000000", "2026-10-31T00:00:00.000000"],
  6: ["2026-10-31T00:00:00.000000", "2026-11-07T00:00:00.000000"],
};
// Schema-qualified so no function in the session's search_path can stand in for the clock.
const CLOCK = "select pg_catalog.clock_timestamp() as at";
// Microsecond-exact UTC text: pg's JS Date would round a timestamp to milliseconds.
const TS_US = `'YYYY-MM-DD"T"HH24:MI:SS.US'`;
const PAST_DEADLINE = "PAST_DEADLINE";
// payout/gate.ts HOLD_WINDOW_MS: a balance counts only if read within this long after the close.
const HOLD_WINDOW_HOURS = 24;
// The release waits out the hold window after the latest close, and two hours more.
const RELEASE_AFTER_CLOSE_HOURS = HOLD_WINDOW_HOURS + 2;
// The release ends this long before the open epoch's close.
const DEADLINE_MARGIN_HOURS = 2;
// How long the queue must show no worker before migrate runs, and how long a live worker may
// leave a due reward-recovery job unclaimed before the precheck and postcheck call it down.
const WORKER_IDLE_MINUTES = 2;
// 0015 is applied before and after: the three member columns are nullable and the check exists.
const NULLABLE_COLUMNS = ["wallet", "link_method", "linked_at"];
const MEMBERS_CHECK = "members_wallet_link_together";
// 0017 is applied before and after: the amendments table keeps its three checks and its unique
// index per (epoch, from config).
const AMENDMENTS_TABLE = "reward_config_amendments";
const AMENDMENTS_CHECKS = [
  "reward_config_amendments_future",
  "reward_config_amendments_changes",
  "reward_config_amendments_hash_format",
];
const AMENDMENTS_INDEXES = ["reward_config_amendments_epoch_from(epoch_id,from_config_id)"];
// 0019 reuses 0013's enum for a recap's delivery state.
const RAID_STATUS_LABELS = ["pending", "sending", "sent", "skipped", "failed", "uncertain"];
// 0018 and 0019 are applied before and after: exactly the index and the table they create, read
// from the catalog. Types and referenced tables are schema-qualified, so the comparison does not
// depend on the session's search_path.
const WALLET_INDEX = "member_wallet_links_wallet";
const WALLET_INDEX_SHAPE = {
  table: "member_wallet_links",
  method: "btree",
  columns: "wallet",
  attributes: 1,
  key_attributes: 1,
  expressions: false,
  unique: false,
  partial: false,
  valid: true,
  predicate: null,
};
// Every table this script checks is permanent, owned like members, with no row security, policy,
// trigger or rule.
const PERMANENT_PLAIN_TABLE = {
  persistence: "p",
  row_security: false,
  force_row_security: false,
  owner_is_members_owner: true,
  triggers: [],
  rules: [],
  policies: [],
};
const RAID_RECAPS = "raid_recaps";
const RAID_RECAPS_SHAPE = {
  relation: PERMANENT_PLAIN_TABLE,
  columns: [
    "task_id pg_catalog.uuid not null",
    "community_id pg_catalog.uuid not null",
    "status public.raid_delivery_status not null",
    "next_attempt_at pg_catalog.timestamptz not null",
    "retry_used pg_catalog.bool not null default false",
    "attempted_at pg_catalog.timestamptz not null",
    "sent_at pg_catalog.timestamptz null",
    "telegram_message_id pg_catalog.int4 null",
    "reason pg_catalog.text null",
  ],
  constraints: [
    "raid_recaps_community_id_communities_id_fk f (community_id) -> public.communities(id) a/a",
    "raid_recaps_pkey p (task_id)",
    "raid_recaps_task_id_tasks_id_fk f (task_id) -> public.tasks(id) a/a",
  ],
  indexes: ["raid_recaps_pkey"],
};
// 0020 is applied before and after: exactly its two enums, table and index.
const CARD_ENUMS = {
  raid_card_format: ["photo", "text"],
  raid_card_state: ["open", "ended", "cancelled", "gone"],
};
const RAID_CARDS = "raid_cards";
const RAID_CARDS_SHAPE = {
  relation: PERMANENT_PLAIN_TABLE,
  columns: [
    "task_id pg_catalog.uuid not null",
    "community_id pg_catalog.uuid not null",
    "telegram_chat_id pg_catalog.int8 not null",
    "telegram_message_id pg_catalog.int4 not null",
    "format public.raid_card_format not null",
    "state public.raid_card_state not null",
    "rendered_hash pg_catalog.text not null",
    "next_refresh_at pg_catalog.timestamptz null",
    "hold_until pg_catalog.timestamptz null",
    "pinned_at pg_catalog.timestamptz null",
    "unpinned_at pg_catalog.timestamptz null",
    "pin_error pg_catalog.text null",
    "results_message_id pg_catalog.int4 null",
    "created_at pg_catalog.timestamptz not null default now()",
  ],
  constraints: [
    "raid_cards_community_id_communities_id_fk f (community_id) -> public.communities(id) a/a",
    "raid_cards_pkey p (task_id)",
    "raid_cards_task_id_tasks_id_fk f (task_id) -> public.tasks(id) a/a",
  ],
  indexes: ["raid_cards_due", "raid_cards_pkey"],
};
const CARDS_INDEX = "raid_cards_due";
const CARDS_INDEX_SHAPE = {
  table: RAID_CARDS,
  method: "btree",
  columns: "next_refresh_at",
  attributes: 1,
  key_attributes: 1,
  expressions: false,
  unique: false,
  partial: false,
  valid: true,
  predicate: null,
};
// 0021 is applied before and after: exactly its table and unique index.
const SHARED = "shared_handle_clearances";
const SHARED_SHAPE = {
  relation: PERMANENT_PLAIN_TABLE,
  columns: [
    "id pg_catalog.uuid not null default gen_random_uuid()",
    "community_id pg_catalog.uuid not null",
    "epoch_id pg_catalog.uuid not null",
    "member_id pg_catalog.uuid not null",
    "note pg_catalog.text not null",
    "cleared_at pg_catalog.timestamptz not null default now()",
  ],
  constraints: [
    "shared_handle_clearances_community_id_communities_id_fk f (community_id) -> public.communities(id) a/a",
    "shared_handle_clearances_epoch_id_epochs_id_fk f (epoch_id) -> public.epochs(id) a/a",
    "shared_handle_clearances_member_id_members_id_fk f (member_id) -> public.members(id) a/a",
    "shared_handle_clearances_pkey p (id)",
  ],
  indexes: ["shared_handle_clearances_epoch_member", "shared_handle_clearances_pkey"],
};
const SHARED_INDEX = "shared_handle_clearances_epoch_member";
const SHARED_INDEX_SHAPE = {
  table: SHARED,
  method: "btree",
  columns: "epoch_id,member_id",
  attributes: 2,
  key_attributes: 2,
  expressions: false,
  unique: true,
  partial: false,
  valid: true,
  predicate: null,
};
// 0022 is applied before and after: exactly its table and two unique indexes. Its checks are
// compared with their definitions, so a weaker check differs.
const INTEGRATION = "integration_raid_requests";
const INTEGRATION_SHAPE = {
  relation: PERMANENT_PLAIN_TABLE,
  columns: [
    "id pg_catalog.uuid not null default gen_random_uuid()",
    "community_id pg_catalog.uuid not null",
    "idempotency_key pg_catalog.uuid not null",
    "request_hash pg_catalog.text not null",
    "key_id pg_catalog.text not null",
    "actor_organic_user_id pg_catalog.text not null",
    "actor_role pg_catalog.text not null",
    "task_id pg_catalog.uuid not null",
    "state pg_catalog.text not null",
    "response pg_catalog.jsonb null",
    "created_at pg_catalog.timestamptz not null default now()",
    "completed_at pg_catalog.timestamptz null",
  ],
  constraints: [
    "integration_raid_requests_community_id_communities_id_fk f (community_id) -> public.communities(id) a/a",
    "integration_raid_requests_hash c (request_hash) CHECK ((request_hash ~ '^[0-9a-f]{64}$'::text))",
    "integration_raid_requests_pkey p (id)",
    "integration_raid_requests_role c (actor_role) CHECK ((actor_role = ANY (ARRAY['admin'::text, 'steward'::text])))",
    "integration_raid_requests_state c (state,response,completed_at) CHECK ((((state = 'announcing'::text) AND (response IS NULL) AND (completed_at IS NULL)) OR ((state = 'created'::text) AND (response IS NOT NULL) AND (completed_at IS NOT NULL))))",
    "integration_raid_requests_task_id_tasks_id_fk f (task_id) -> public.tasks(id) a/a",
  ],
  indexes: [
    "integration_raid_requests_key",
    "integration_raid_requests_pkey",
    "integration_raid_requests_task",
  ],
};
const INTEGRATION_INDEXES = {
  integration_raid_requests_key: {
    table: INTEGRATION,
    method: "btree",
    columns: "community_id,idempotency_key",
    attributes: 2,
    key_attributes: 2,
    expressions: false,
    unique: true,
    partial: false,
    valid: true,
    predicate: null,
  },
  integration_raid_requests_task: {
    table: INTEGRATION,
    method: "btree",
    columns: "task_id",
    attributes: 1,
    key_attributes: 1,
    expressions: false,
    unique: true,
    partial: false,
    valid: true,
    predicate: null,
  },
};
// 0023 is applied before and after: exactly its six tables, their checks compared with their
// definitions, and seven indexes besides the primary keys. They may hold rows now; none may
// change while the release runs.
const PAYOUT_TABLES = {
  distribution_publication_epoch_members: {
    relation: PERMANENT_PLAIN_TABLE,
    columns: [
      "id pg_catalog.uuid not null default gen_random_uuid()",
      "publication_id pg_catalog.uuid not null",
      "epoch_id pg_catalog.uuid not null",
      "member_id pg_catalog.uuid not null",
      "manifest_hash pg_catalog.text not null",
      "manifest pg_catalog.text not null",
    ],
    constraints: [
      "distribution_publication_epoch_members_epoch_id_epochs_id_fk f (epoch_id) -> public.epochs(id) a/a",
      "distribution_publication_epoch_members_hash c (manifest_hash,manifest) CHECK ((manifest_hash = encode(sha256(((convert_to('hyphae/member-epoch/v1'::text, 'UTF8'::name) || '\\x00'::bytea) || convert_to(manifest, 'UTF8'::name))), 'hex'::text)))",
      "distribution_publication_epoch_members_member_id_members_id_fk f (member_id) -> public.members(id) a/a",
      "distribution_publication_epoch_members_pkey p (id)",
      "distribution_publication_epoch_members_publication_id_distribut f (publication_id) -> public.distribution_publications(id) a/a",
    ],
    indexes: [
      "distribution_publication_epoch_members_pkey",
      "distribution_publication_epoch_members_publication_epoch_member",
    ],
  },
  distribution_publication_members: {
    relation: PERMANENT_PLAIN_TABLE,
    columns: [
      "id pg_catalog.uuid not null default gen_random_uuid()",
      "publication_id pg_catalog.uuid not null",
      "member_id pg_catalog.uuid not null",
      "manifest_hash pg_catalog.text not null",
      "manifest pg_catalog.text not null",
    ],
    constraints: [
      "distribution_publication_members_hash c (manifest_hash,manifest) CHECK ((manifest_hash = encode(sha256(((convert_to('hyphae/member-distribution/v1'::text, 'UTF8'::name) || '\\x00'::bytea) || convert_to(manifest, 'UTF8'::name))), 'hex'::text)))",
      "distribution_publication_members_member_id_members_id_fk f (member_id) -> public.members(id) a/a",
      "distribution_publication_members_pkey p (id)",
      "distribution_publication_members_publication_id_distribution_pu f (publication_id) -> public.distribution_publications(id) a/a",
    ],
    indexes: [
      "distribution_publication_members_pkey",
      "distribution_publication_members_publication_member",
    ],
  },
  distribution_publications: {
    relation: PERMANENT_PLAIN_TABLE,
    columns: [
      "id pg_catalog.uuid not null default gen_random_uuid()",
      "epoch_id pg_catalog.uuid not null",
      "community_id pg_catalog.uuid not null",
      "community_address pg_catalog.text not null",
      "root pg_catalog.text not null",
      "audit_hash pg_catalog.text not null",
      "audit_manifest pg_catalog.text not null",
      "created_at pg_catalog.timestamptz not null default now()",
    ],
    constraints: [
      "distribution_publications_audit_hash c (audit_hash,audit_manifest) CHECK ((audit_hash = encode(sha256(((convert_to('hyphae/distribution-audit/v1'::text, 'UTF8'::name) || '\\x00'::bytea) || convert_to(audit_manifest, 'UTF8'::name))), 'hex'::text)))",
      "distribution_publications_community_id_communities_id_fk f (community_id) -> public.communities(id) a/a",
      "distribution_publications_epoch_id_epochs_id_fk f (epoch_id) -> public.epochs(id) a/a",
      "distribution_publications_pkey p (id)",
      "distribution_publications_root_format c (root) CHECK ((root ~ '^[0-9a-f]{64}$'::text))",
    ],
    indexes: ["distribution_publications_epoch", "distribution_publications_pkey"],
  },
  epoch_payout_decisions: {
    relation: PERMANENT_PLAIN_TABLE,
    columns: [
      "id pg_catalog.uuid not null default gen_random_uuid()",
      "community_id pg_catalog.uuid not null",
      "epoch_id pg_catalog.uuid not null",
      "policy_id pg_catalog.uuid not null",
      "free_lamports pg_catalog.int8 null",
      "accrual_lamports pg_catalog.int8 not null",
      "volume_lamports pg_catalog.numeric null",
      "outcome pg_catalog.text not null",
      "reason pg_catalog.text null",
      "distribution_epoch_id pg_catalog.uuid null",
      "decided_at pg_catalog.timestamptz not null default now()",
    ],
    constraints: [
      "epoch_payout_decisions_accrual_nonnegative c (accrual_lamports) CHECK ((accrual_lamports >= 0))",
      "epoch_payout_decisions_community_id_communities_id_fk f (community_id) -> public.communities(id) a/a",
      "epoch_payout_decisions_distribution c (outcome,distribution_epoch_id) CHECK (((outcome = 'rolled_over'::text) = (distribution_epoch_id IS NULL)))",
      "epoch_payout_decisions_distribution_epoch_id_epochs_id_fk f (distribution_epoch_id) -> public.epochs(id) a/a",
      "epoch_payout_decisions_epoch_id_epochs_id_fk f (epoch_id) -> public.epochs(id) a/a",
      "epoch_payout_decisions_free_nonnegative c (free_lamports) CHECK (((free_lamports IS NULL) OR (free_lamports >= 0)))",
      "epoch_payout_decisions_outcome c (outcome) CHECK ((outcome = ANY (ARRAY['rolled_over'::text, 'distribution_planned'::text, 'distributed'::text])))",
      "epoch_payout_decisions_pkey p (id)",
      "epoch_payout_decisions_policy_id_payout_policies_id_fk f (policy_id) -> public.payout_policies(id) a/a",
      "epoch_payout_decisions_volume_whole c (volume_lamports) CHECK (((volume_lamports IS NULL) OR ((volume_lamports >= (0)::numeric) AND (volume_lamports = trunc(volume_lamports)))))",
    ],
    indexes: [
      "epoch_payout_decisions_community",
      "epoch_payout_decisions_epoch",
      "epoch_payout_decisions_pkey",
    ],
  },
  hold_rulings: {
    relation: PERMANENT_PLAIN_TABLE,
    columns: [
      "id pg_catalog.uuid not null default gen_random_uuid()",
      "epoch_id pg_catalog.uuid not null",
      "member_id pg_catalog.uuid not null",
      "verdict pg_catalog.text not null",
      "reason pg_catalog.text not null",
      "actor pg_catalog.text not null",
      "ruled_at pg_catalog.timestamptz not null default now()",
    ],
    constraints: [
      "hold_rulings_epoch_id_epochs_id_fk f (epoch_id) -> public.epochs(id) a/a",
      "hold_rulings_member_id_members_id_fk f (member_id) -> public.members(id) a/a",
      "hold_rulings_pkey p (id)",
      "hold_rulings_reason_actor c (reason,actor) CHECK (((btrim(reason) <> ''::text) AND (btrim(actor) <> ''::text)))",
      "hold_rulings_verdict c (verdict) CHECK ((verdict = 'not_payable'::text))",
    ],
    indexes: ["hold_rulings_epoch_member", "hold_rulings_pkey"],
  },
  payout_policies: {
    relation: PERMANENT_PLAIN_TABLE,
    columns: [
      "id pg_catalog.uuid not null default gen_random_uuid()",
      "community_id pg_catalog.uuid not null",
      "effective_from_index pg_catalog.int4 not null",
      "threshold_volume_lamports pg_catalog.int8 not null",
      "basis pg_catalog.text not null",
      "reward_bps_of_volume pg_catalog.int4 null",
      "auto_publish pg_catalog.bool not null default false",
      "created_at pg_catalog.timestamptz not null default now()",
    ],
    constraints: [
      "payout_policies_basis c (basis) CHECK ((basis = ANY (ARRAY['cumulative'::text, 'per_epoch'::text])))",
      "payout_policies_community_id_communities_id_fk f (community_id) -> public.communities(id) a/a",
      "payout_policies_from_positive c (effective_from_index) CHECK ((effective_from_index >= 1))",
      "payout_policies_pkey p (id)",
      "payout_policies_reward_bps c (reward_bps_of_volume) CHECK (((reward_bps_of_volume IS NULL) OR ((reward_bps_of_volume >= 1) AND (reward_bps_of_volume <= 10000))))",
      "payout_policies_threshold_positive c (threshold_volume_lamports) CHECK ((threshold_volume_lamports > 0))",
    ],
    indexes: ["payout_policies_community_from", "payout_policies_pkey"],
  },
};
const PAYOUT_INDEXES = {
  distribution_publication_epoch_members_publication_epoch_member: {
    table: "distribution_publication_epoch_members",
    method: "btree",
    columns: "publication_id,epoch_id,member_id",
    attributes: 3,
    key_attributes: 3,
    expressions: false,
    unique: true,
    partial: false,
    valid: true,
    predicate: null,
  },
  distribution_publication_members_publication_member: {
    table: "distribution_publication_members",
    method: "btree",
    columns: "publication_id,member_id",
    attributes: 2,
    key_attributes: 2,
    expressions: false,
    unique: true,
    partial: false,
    valid: true,
    predicate: null,
  },
  distribution_publications_epoch: {
    table: "distribution_publications",
    method: "btree",
    columns: "epoch_id",
    attributes: 1,
    key_attributes: 1,
    expressions: false,
    unique: true,
    partial: false,
    valid: true,
    predicate: null,
  },
  epoch_payout_decisions_community: {
    table: "epoch_payout_decisions",
    method: "btree",
    columns: "community_id",
    attributes: 1,
    key_attributes: 1,
    expressions: false,
    unique: false,
    partial: false,
    valid: true,
    predicate: null,
  },
  epoch_payout_decisions_epoch: {
    table: "epoch_payout_decisions",
    method: "btree",
    columns: "epoch_id",
    attributes: 1,
    key_attributes: 1,
    expressions: false,
    unique: true,
    partial: false,
    valid: true,
    predicate: null,
  },
  hold_rulings_epoch_member: {
    table: "hold_rulings",
    method: "btree",
    columns: "epoch_id,member_id",
    attributes: 2,
    key_attributes: 2,
    expressions: false,
    unique: true,
    partial: false,
    valid: true,
    predicate: null,
  },
  payout_policies_community_from: {
    table: "payout_policies",
    method: "btree",
    columns: "community_id,effective_from_index",
    attributes: 2,
    key_attributes: 2,
    expressions: false,
    unique: true,
    partial: false,
    valid: true,
    predicate: null,
  },
};
// What 0024 creates: three tables, their checks compared with their definitions, and ten
// indexes besides the primary keys, two of them partial (their predicates compared too).
const DAILY_TABLES = {
  daily_post_reach: {
    relation: PERMANENT_PLAIN_TABLE,
    columns: [
      "id pg_catalog.uuid not null default gen_random_uuid()",
      "daily_post_id pg_catalog.uuid not null",
      "impressions pg_catalog.int8 not null",
      "likes pg_catalog.int8 not null",
      "reposts pg_catalog.int8 not null",
      "replies pg_catalog.int8 not null",
      "measured_at pg_catalog.timestamptz(3) not null",
      "received_at pg_catalog.timestamptz not null",
      "before_score pg_catalog.bool not null",
    ],
    constraints: [
      "daily_post_reach_counts c (impressions,likes,reposts,replies) CHECK (((impressions >= 0) AND (likes >= 0) AND (reposts >= 0) AND (replies >= 0)))",
      "daily_post_reach_daily_post_id_daily_posts_id_fk f (daily_post_id) -> public.daily_posts(id) a/a",
      "daily_post_reach_pkey p (id)",
    ],
    indexes: ["daily_post_reach_measured", "daily_post_reach_pkey"],
  },
  daily_posts: {
    relation: PERMANENT_PLAIN_TABLE,
    columns: [
      "id pg_catalog.uuid not null default gen_random_uuid()",
      "community_id pg_catalog.uuid not null",
      "member_id pg_catalog.uuid not null",
      "contribution_id pg_catalog.uuid not null",
      "task_id pg_catalog.uuid null",
      "idempotency_key pg_catalog.uuid not null",
      "request_hash pg_catalog.text not null",
      "key_id pg_catalog.text not null",
      "organic_user_id pg_catalog.uuid not null",
      "local_date pg_catalog.date not null",
      "x_post_id pg_catalog.text not null",
      "x_author_id pg_catalog.text not null",
      "x_handle pg_catalog.text not null",
      "posted_at pg_catalog.timestamptz not null",
      "response pg_catalog.jsonb not null",
      "copy_length pg_catalog.int4 not null",
      "earlier_copy_of pg_catalog.uuid null",
      "earlier_copy_checked_at pg_catalog.timestamptz(3) null",
      "earlier_copy_scanned_to pg_catalog.uuid null",
      "retracted_at pg_catalog.timestamptz(3) null",
      "retraction_reason pg_catalog.text null",
      "created_at pg_catalog.timestamptz not null default now()",
    ],
    constraints: [
      "daily_posts_community_id_communities_id_fk f (community_id) -> public.communities(id) a/a",
      "daily_posts_contribution_id_contributions_id_fk f (contribution_id) -> public.contributions(id) a/a",
      "daily_posts_copy_length c (copy_length) CHECK ((copy_length >= 0))",
      "daily_posts_earlier_copy c (earlier_copy_of,earlier_copy_checked_at) CHECK (((earlier_copy_of IS NULL) OR (earlier_copy_checked_at IS NOT NULL)))",
      "daily_posts_earlier_copy_of_contributions_id_fk f (earlier_copy_of) -> public.contributions(id) a/a",
      "daily_posts_earlier_copy_scanned_to_contributions_id_fk f (earlier_copy_scanned_to) -> public.contributions(id) a/a",
      "daily_posts_hash c (request_hash) CHECK ((request_hash ~ '^[0-9a-f]{64}$'::text))",
      "daily_posts_member_id_members_id_fk f (member_id) -> public.members(id) a/a",
      "daily_posts_pkey p (id)",
      "daily_posts_retraction c (retracted_at,retraction_reason) CHECK ((((retracted_at IS NULL) = (retraction_reason IS NULL)) AND ((retraction_reason IS NULL) OR (retraction_reason = ANY (ARRAY['deleted'::text, 'withdrawn'::text])))))",
      "daily_posts_task_id_tasks_id_fk f (task_id) -> public.tasks(id) a/a",
      "daily_posts_x_ids c (x_post_id,x_author_id) CHECK (((x_post_id ~ '^[1-9][0-9]{0,24}$'::text) AND (x_author_id ~ '^[1-9][0-9]{0,24}$'::text)))",
    ],
    indexes: [
      "daily_posts_contribution",
      "daily_posts_key",
      "daily_posts_member_day",
      "daily_posts_pkey",
      "daily_posts_x_author",
      "daily_posts_x_post",
    ],
  },
  organic_members: {
    relation: PERMANENT_PLAIN_TABLE,
    columns: [
      "id pg_catalog.uuid not null default gen_random_uuid()",
      "community_id pg_catalog.uuid not null",
      "organic_user_id pg_catalog.uuid not null",
      "member_id pg_catalog.uuid not null",
      "created_at pg_catalog.timestamptz not null default now()",
    ],
    constraints: [
      "organic_members_community_id_communities_id_fk f (community_id) -> public.communities(id) a/a",
      "organic_members_member_id_members_id_fk f (member_id) -> public.members(id) a/a",
      "organic_members_pkey p (id)",
    ],
    indexes: ["organic_members_member", "organic_members_pkey", "organic_members_user"],
  },
};
const DAILY_INDEXES = {
  daily_post_reach_measured: {
    table: "daily_post_reach",
    method: "btree",
    columns: "daily_post_id,measured_at",
    attributes: 2,
    key_attributes: 2,
    expressions: false,
    unique: true,
    partial: false,
    valid: true,
    predicate: null,
  },
  daily_posts_contribution: {
    table: "daily_posts",
    method: "btree",
    columns: "contribution_id",
    attributes: 1,
    key_attributes: 1,
    expressions: false,
    unique: true,
    partial: false,
    valid: true,
    predicate: null,
  },
  daily_posts_key: {
    table: "daily_posts",
    method: "btree",
    columns: "community_id,idempotency_key",
    attributes: 2,
    key_attributes: 2,
    expressions: false,
    unique: true,
    partial: false,
    valid: true,
    predicate: null,
  },
  daily_posts_member_day: {
    table: "daily_posts",
    method: "btree",
    columns: "member_id,local_date",
    attributes: 2,
    key_attributes: 2,
    expressions: false,
    unique: true,
    partial: false,
    valid: true,
    predicate: null,
  },
  daily_posts_x_author: {
    table: "daily_posts",
    method: "btree",
    columns: "community_id,x_author_id",
    attributes: 2,
    key_attributes: 2,
    expressions: false,
    unique: false,
    partial: false,
    valid: true,
    predicate: null,
  },
  daily_posts_x_post: {
    table: "daily_posts",
    method: "btree",
    columns: "community_id,x_post_id",
    attributes: 2,
    key_attributes: 2,
    expressions: false,
    unique: true,
    partial: false,
    valid: true,
    predicate: null,
  },
  organic_members_member: {
    table: "organic_members",
    method: "btree",
    columns: "member_id",
    attributes: 1,
    key_attributes: 1,
    expressions: false,
    unique: true,
    partial: false,
    valid: true,
    predicate: null,
  },
  organic_members_user: {
    table: "organic_members",
    method: "btree",
    columns: "community_id,organic_user_id",
    attributes: 2,
    key_attributes: 2,
    expressions: false,
    unique: true,
    partial: false,
    valid: true,
    predicate: null,
  },
  reward_decisions_allocation_revision: {
    table: "reward_decisions",
    method: "btree",
    columns: "contribution_id,revision",
    attributes: 2,
    key_attributes: 2,
    expressions: false,
    unique: false,
    partial: true,
    valid: true,
    predicate: "affects_allocation",
  },
  tasks_daily_post_day: {
    table: "tasks",
    method: "btree",
    columns: "community_id,opens_at",
    attributes: 2,
    key_attributes: 2,
    expressions: false,
    unique: true,
    partial: true,
    valid: true,
    predicate:
      "((kind = 'open'::task_kind) AND (target_url IS NULL) AND (telegram_message_id IS NULL))",
  },
};
// 0024 drops NOT NULL from these two: a member Organic forwards has no Telegram id, and a daily
// post no Telegram message.
const TELEGRAM_COLUMNS = ["members.telegram_user_id", "contributions.telegram_message_id"];
// Every table and view in the public schema once 0023 is applied, as the migrations create them.
// 0024 adds exactly its three tables; anything else there, before or after, is refused.
const PUBLIC_TABLES_BEFORE = [
  "communities",
  "contributions",
  "distribution_publication_epoch_members",
  "distribution_publication_members",
  "distribution_publications",
  "epoch_payout_decisions",
  "epoch_publication_members",
  "epoch_publications",
  "epochs",
  "hold_checks",
  "hold_rulings",
  "integration_raid_requests",
  "leaves",
  "link_sessions",
  "member_wallet_links",
  "members",
  "payout_policies",
  "raid_announcements",
  "raid_cards",
  "raid_deliveries",
  "raid_lifecycle_events",
  "raid_recaps",
  "raid_submission_receipts",
  "raid_submission_sessions",
  "raid_subscriptions",
  "reward_config_amendments",
  "reward_config_proposals",
  "reward_configs",
  "reward_decisions",
  "reward_dispatches",
  "reward_epoch_snapshots",
  "reward_intakes",
  "reward_nominations",
  "reward_retrievals",
  "reward_slots",
  "reward_snapshot_entries",
  "reward_snapshot_members",
  "rules_test_passes",
  "scoring_runs",
  "shared_handle_clearances",
  "submission_issues",
  "tasks",
  "wallet_proof_requests",
];
const PUBLIC_TABLES_AFTER = [...PUBLIC_TABLES_BEFORE, ...Object.keys(DAILY_TABLES)].sort();
const COUNTED_TABLES = [
  "members",
  "contributions",
  "reward_intakes",
  "reward_decisions",
  "epochs",
  "tasks",
  "reward_config_amendments",
  "reward_snapshot_entries",
  "leaves",
  "epoch_publications",
  "hold_checks",
  RAID_RECAPS,
  RAID_CARDS,
  SHARED,
  INTEGRATION,
  ...Object.keys(PAYOUT_TABLES),
  ...Object.keys(DAILY_TABLES),
];
// Any other query parameter (host, hostaddr, port, options, ...) could redirect the connection
// away from the host this script reports, so it is refused.
const ALLOWED_URL_PARAMS = new Set(["sslmode", "channel_binding"]);
const BASELINE_MAX_AGE_MS = 2 * 60 * 60_000;

const dbDir = process.cwd();
const migrationsFolder = join(dbDir, "drizzle");
// pg is a peer of drizzle-orm, not a dependency of packages/db, so it resolves from drizzle-orm's
// own location. This is the same driver and migrator that `drizzle-kit migrate` picks first.
const requireOrm = createRequire(createRequire(join(dbDir, "package.json")).resolve("drizzle-orm"));
const pg = requireOrm("pg");
const { drizzle } = requireOrm("drizzle-orm/node-postgres");
const { migrate } = requireOrm("drizzle-orm/node-postgres/migrator");

// pg 8.23 treats channel binding as a preference and ignores channel_binding=require. This client
// refuses any authentication that cannot bind the TLS channel, and refuses to become ready unless
// a SCRAM-SHA-256-PLUS exchange was verified (a trust login would otherwise skip SASL entirely).
class ChannelBoundClient extends pg.Client {
  _handleAuthSASL(msg) {
    if (!msg.mechanisms.includes("SCRAM-SHA-256-PLUS")) {
      this.connection.emit("error", new Error("channel_binding=require: server offered no -PLUS"));
      return;
    }
    super._handleAuthSASL(msg);
  }
  _handleAuthSASLFinal(msg) {
    const plus = this.saslSession?.mechanism === "SCRAM-SHA-256-PLUS";
    super._handleAuthSASLFinal(msg);
    // pg clears the session only after the server signature verifies.
    if (plus && this.saslSession === null) this.channelBound = true;
  }
  _handleReadyForQuery(msg) {
    if (this._connecting && !this.channelBound) {
      this.connection.emit("error", new Error("channel_binding=require: no verified -PLUS login"));
      return;
    }
    super._handleReadyForQuery(msg);
  }
  _handleAuthCleartextPassword() {
    this.connection.emit("error", new Error("channel_binding=require: password auth refused"));
  }
  _handleAuthMD5Password() {
    this.connection.emit("error", new Error("channel_binding=require: md5 auth refused"));
  }
}

// Every mode refuses a migrations folder that does not end with exactly this release's migrations,
// in order, at their pinned hashes.
function expectedJournal() {
  const journal = JSON.parse(readFileSync(join(migrationsFolder, "meta/_journal.json"), "utf8"));
  const entries = journal.entries.map((e) => ({
    tag: e.tag,
    created_at: String(e.when),
    hash: createHash("sha256")
      .update(readFileSync(join(migrationsFolder, `${e.tag}.sql`)))
      .digest("hex"),
  }));
  const tail = entries.slice(-Object.keys(NEW_MIGRATIONS).length);
  if (
    !isDeepStrictEqual(
      tail.map((e) => [e.tag, e.hash]),
      Object.entries(NEW_MIGRATIONS),
    )
  )
    throw new Error(
      `the migrations folder does not end with this release's pinned migrations: it ends with ${tail
        .map((e) => `${e.tag} sha256 ${e.hash}`)
        .join(", ")}`,
    );
  return entries;
}

function connectionTarget() {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error("DATABASE_URL is not set (pass the .env with node --env-file)");
  const url = new URL(raw);
  for (const key of url.searchParams.keys()) {
    if (!ALLOWED_URL_PARAMS.has(key)) throw new Error(`DATABASE_URL has unsupported param ${key}`);
  }
  const pooledHost = url.hostname;
  url.hostname = url.hostname.replace("-pooler.", ".");
  url.searchParams.set("options", "-c lock_timeout=3000");
  const channelBinding = url.searchParams.get("channel_binding") === "require";
  const config = {
    connectionString: url.toString(),
    enableChannelBinding: channelBinding,
    ...(channelBinding ? { Client: ChannelBoundClient } : {}),
  };
  const target = {
    host: url.hostname,
    port: Number(url.port || 5432),
    database: decodeURIComponent(url.pathname.slice(1)),
    pooledHostGiven: url.hostname !== pooledHost,
    sslmode: url.searchParams.get("sslmode"),
    channelBinding,
  };
  // What pg will actually connect to must be what this script reports.
  const effective = new pg.Client(config);
  if (
    effective.host !== target.host ||
    effective.port !== target.port ||
    effective.database !== target.database
  )
    throw new Error("pg's effective connection target differs from the reported one");
  return { config, target };
}

function newClient({ config }) {
  const Client = config.Client ?? pg.Client;
  return new Client(config);
}

async function readJournal(client) {
  return (
    await client.query(
      "select hash, created_at::text as created_at from drizzle.__drizzle_migrations order by created_at",
    )
  ).rows.map((r) => ({ created_at: r.created_at, hash: r.hash }));
}

const journalMatches = (rows, expected) =>
  isDeepStrictEqual(
    rows,
    expected.map(({ created_at, hash }) => ({ created_at, hash })),
  );

async function lastRecovery(client) {
  const [{ boss }] = (await client.query("select to_regclass('pgboss.job') is not null as boss"))
    .rows;
  if (!boss) return null;
  return (
    await client.query(
      "select max(completed_on) as at from pgboss.job where name = 'reward-recovery' and state = 'completed'",
    )
  ).rows[0].at;
}

async function readShape(client) {
  const nullable = {};
  for (const { column_name, is_nullable } of (
    await client.query(
      `select column_name, is_nullable from information_schema.columns
        where table_schema = 'public' and table_name = 'members' and column_name = any($1)`,
      [NULLABLE_COLUMNS],
    )
  ).rows)
    nullable[column_name] = is_nullable === "YES";
  const check = (
    await client.query(
      `select count(*)::int as n from pg_constraint
        where conname = $1 and conrelid = 'public.members'::regclass and contype = 'c'
          and convalidated`,
      [MEMBERS_CHECK],
    )
  ).rows[0].n;
  const exists = async (name) =>
    (await client.query("select to_regclass($1) is not null as e", [`public.${name}`])).rows[0].e;
  const rows = async (text, name) =>
    (await client.query(text, [`public.${name}`])).rows.map((r) => r.v);
  const amendments = (await exists(AMENDMENTS_TABLE))
    ? {
        checks: await rows(
          `select conname || ${constraintFlags("pg_constraint")} as v from pg_constraint
            where conrelid = $1::regclass and contype = 'c' order by conname`,
          AMENDMENTS_TABLE,
        ),
        // Every unique index on the table with its column list, so a change is seen exactly.
        unique_indexes: await rows(
          `select c.relname || '(' || ${columnList("x.indkey", "x.indrelid")} || ')' as v
             from pg_index x join pg_class c on c.oid = x.indexrelid
            where x.indrelid = $1::regclass and x.indisunique and not x.indisprimary
            order by c.relname`,
          AMENDMENTS_TABLE,
        ),
        rows: (await client.query(`select count(*)::int as n from public.${AMENDMENTS_TABLE}`))
          .rows[0].n,
      }
    : null;
  // Null when the enum does not exist.
  const enumLabels = async (name) =>
    (
      await client.query(
        `select array_agg(e.enumlabel::text order by e.enumsortorder) as labels
           from pg_enum e join pg_type t on t.oid = e.enumtypid
           join pg_namespace n on n.oid = t.typnamespace
          where n.nspname = 'public' and t.typname = $1`,
        [name],
      )
    ).rows[0].labels;
  const indexShape = async (name) =>
    (await exists(name))
      ? ((
          await client.query(
            `select t.relname as table, am.amname as method,
                    ${columnList("x.indkey", "x.indrelid")} as columns,
                    x.indnatts as attributes, x.indnkeyatts as key_attributes,
                    x.indexprs is not null as expressions,
                    x.indisunique as unique, x.indpred is not null as partial, x.indisvalid as valid,
                    pg_get_expr(x.indpred, x.indrelid) as predicate
               from pg_index x join pg_class c on c.oid = x.indexrelid
               join pg_class t on t.oid = x.indrelid join pg_am am on am.oid = c.relam
              where x.indexrelid = $1::regclass`,
            [`public.${name}`],
          )
        ).rows[0] ?? { not_an_index: true })
      : null;
  const tableShape = async (name) =>
    (await exists(name))
      ? {
          // Table-level settings that change what the app can write or read without touching a
          // column: an unlogged table is emptied after a crash; row security, a policy, a
          // trigger or a rule can hide, block or rewrite rows; another owner changes who may
          // write.
          relation: (
            await client.query(
              `select c.relpersistence::text as persistence, c.relrowsecurity as row_security,
                      c.relforcerowsecurity as force_row_security,
                      c.relowner = m.relowner as owner_is_members_owner,
                      array(select g.tgname::text from pg_trigger g
                             where g.tgrelid = c.oid and not g.tgisinternal order by 1) as triggers,
                      array(select w.rulename::text from pg_rewrite w
                             where w.ev_class = c.oid order by 1) as rules,
                      array(select p.polname::text from pg_policy p
                             where p.polrelid = c.oid order by 1) as policies
                 from pg_class c, pg_class m
                where c.oid = $1::regclass and m.oid = 'public.members'::regclass`,
              [`public.${name}`],
            )
          ).rows[0],
          columns: await rows(
            `select a.attname || ' ' || tn.nspname || '.' || t.typname
                    || case when a.atttypmod <> -1 then '(' || a.atttypmod::text || ')' else '' end
                    || case when a.attndims > 0 then '[]' else '' end
                    || case when a.attnotnull then ' not null' else ' null' end
                    || coalesce(' default ' || pg_get_expr(d.adbin, d.adrelid), '') as v
               from pg_attribute a join pg_type t on t.oid = a.atttypid
               join pg_namespace tn on tn.oid = t.typnamespace
               left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
              where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped
              order by a.attnum`,
            name,
          ),
          // Not-null is read from the columns: Postgres 18 also lists it here as contype 'n'.
          constraints: await rows(
            `select k.conname || ' ' || k.contype::text
                    || ' (' || ${columnList("k.conkey", "k.conrelid")} || ')'
                    || case when k.contype = 'f'
                         then ' -> ' || rn.nspname || '.' || r.relname
                              || '(' || ${columnList("k.confkey", "k.confrelid")} || ') '
                              || k.confupdtype::text || '/' || k.confdeltype::text
                         else '' end
                    || case when k.contype = 'c' then ' ' || pg_get_constraintdef(k.oid) else '' end
                    || ${constraintFlags("k")} as v
               from pg_constraint k left join pg_class r on r.oid = k.confrelid
               left join pg_namespace rn on rn.oid = r.relnamespace
              where k.conrelid = $1::regclass and k.contype in ('c', 'f', 'p', 'u', 'x')
              order by k.conname`,
            name,
          ),
          indexes: await rows(
            `select c.relname as v from pg_index x join pg_class c on c.oid = x.indexrelid
              where x.indrelid = $1::regclass order by c.relname`,
            name,
          ),
        }
      : null;
  const cardEnums = {};
  for (const name of Object.keys(CARD_ENUMS)) cardEnums[name] = await enumLabels(name);
  const telegram = {};
  for (const column of TELEGRAM_COLUMNS) {
    const [table, name] = column.split(".");
    telegram[column] =
      (
        await client.query(
          `select a.attnotnull as not_null from pg_attribute a
            where a.attrelid = $1::regclass and a.attname = $2 and not a.attisdropped`,
          [`public.${table}`, name],
        )
      ).rows[0]?.not_null ?? null;
  }
  return {
    nullable,
    members_check_exists: check === 1,
    amendments_table: amendments,
    raid_delivery_status: await enumLabels("raid_delivery_status"),
    wallet_index: await indexShape(WALLET_INDEX),
    raid_recaps: await tableShape(RAID_RECAPS),
    card_enums: cardEnums,
    cards_index: await indexShape(CARDS_INDEX),
    raid_cards: await tableShape(RAID_CARDS),
    shared_index: await indexShape(SHARED_INDEX),
    shared: await tableShape(SHARED),
    integration_indexes: Object.fromEntries(
      await Promise.all(
        Object.keys(INTEGRATION_INDEXES).map(async (name) => [name, await indexShape(name)]),
      ),
    ),
    integration: await tableShape(INTEGRATION),
    payout_indexes: await byName(Object.keys(PAYOUT_INDEXES), indexShape),
    payout: await byName(Object.keys(PAYOUT_TABLES), tableShape),
    // True while the column is NOT NULL, null if it is missing.
    telegram_not_null: telegram,
    daily_indexes: await byName(Object.keys(DAILY_INDEXES), indexShape),
    daily: await byName(Object.keys(DAILY_TABLES), tableShape),
    // Tables, partitioned tables, views, materialized views and foreign tables.
    public_tables: (
      await client.query(
        `select c.relname::text as v from pg_class c
          where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f')
          order by c.relname`,
      )
    ).rows.map((r) => r.v),
  };
}

// One read per name, in turn on the one client.
async function byName(names, read) {
  const out = {};
  for (const name of names) out[name] = await read(name);
  return out;
}

// The columns of an index or constraint, by name and in key order. An expression key has
// attribute number 0 and no pg_attribute row, so it is named "(expression)", not dropped.
const columnList = (keys, rel) =>
  `(select string_agg(coalesce(col_att.attname, '(expression)'), ',' order by col_key.ord)
      from unnest(${keys}) with ordinality as col_key(attnum, ord)
      left join pg_attribute col_att
        on col_att.attrelid = ${rel} and col_att.attnum = col_key.attnum)`;

// A constraint that is NOT VALID or deferrable reads with that suffix, so it never equals the
// expected shape, which lists only validated, immediate constraints.
const constraintFlags = (k) =>
  `case when ${k}.convalidated then '' else ' not valid' end
   || case when ${k}.condeferrable then ' deferrable' else '' end
   || case when ${k}.condeferred then ' initially deferred' else '' end`;

// Before and after: 0015 and 0017 to 0023 applied. Before: nothing of 0024, and the two Telegram
// columns still NOT NULL. After: exactly 0024's three tables and nine indexes as well, those two
// columns nullable, and no other table.
function shapeProblems(shape, phase) {
  const problems = [];
  if (!NULLABLE_COLUMNS.every((c) => shape.nullable[c] === true) || !shape.members_check_exists)
    problems.push("members does not have 0015's shape");
  if (
    !isDeepStrictEqual(shape.amendments_table?.checks, [...AMENDMENTS_CHECKS].sort()) ||
    !isDeepStrictEqual(shape.amendments_table?.unique_indexes, AMENDMENTS_INDEXES)
  )
    problems.push(`${AMENDMENTS_TABLE} is not exactly 0017's table`);
  if (!isDeepStrictEqual(shape.raid_delivery_status, RAID_STATUS_LABELS))
    problems.push("enum raid_delivery_status is missing or its labels differ");
  if (!isDeepStrictEqual(shape.wallet_index, WALLET_INDEX_SHAPE))
    problems.push(`${WALLET_INDEX} is not exactly 0018's index`);
  if (!isDeepStrictEqual(shape.raid_recaps, RAID_RECAPS_SHAPE))
    problems.push(`${RAID_RECAPS} is not exactly 0019's table`);
  for (const [name, labels] of Object.entries(CARD_ENUMS)) {
    if (!isDeepStrictEqual(shape.card_enums[name], labels))
      problems.push(`enum ${name} is missing or its labels differ`);
  }
  if (!isDeepStrictEqual(shape.cards_index, CARDS_INDEX_SHAPE))
    problems.push(`${CARDS_INDEX} is not exactly 0020's index`);
  if (!isDeepStrictEqual(shape.raid_cards, RAID_CARDS_SHAPE))
    problems.push(`${RAID_CARDS} is not exactly 0020's table`);
  if (!isDeepStrictEqual(shape.shared_index, SHARED_INDEX_SHAPE))
    problems.push(`${SHARED_INDEX} is not exactly 0021's index`);
  if (!isDeepStrictEqual(shape.shared, SHARED_SHAPE))
    problems.push(`${SHARED} is not exactly 0021's table`);
  for (const [name, index] of Object.entries(INTEGRATION_INDEXES))
    if (!isDeepStrictEqual(shape.integration_indexes[name], index))
      problems.push(`${name} is not exactly 0022's index`);
  if (!isDeepStrictEqual(shape.integration, INTEGRATION_SHAPE))
    problems.push(`${INTEGRATION} is not exactly 0022's table`);
  for (const [name, index] of Object.entries(PAYOUT_INDEXES))
    if (!isDeepStrictEqual(shape.payout_indexes[name], index))
      problems.push(`${name} is not exactly 0023's index`);
  for (const [name, table] of Object.entries(PAYOUT_TABLES))
    if (!isDeepStrictEqual(shape.payout[name], table))
      problems.push(`${name} is not exactly 0023's table`);
  if (phase === "pre") {
    for (const column of TELEGRAM_COLUMNS)
      if (shape.telegram_not_null[column] !== true) problems.push(`${column} is not NOT NULL`);
    for (const [name, index] of Object.entries(shape.daily_indexes))
      if (index !== null) problems.push(`${name} already exists`);
    for (const [name, table] of Object.entries(shape.daily))
      if (table !== null) problems.push(`${name} already exists`);
  } else {
    for (const column of TELEGRAM_COLUMNS)
      if (shape.telegram_not_null[column] !== false) problems.push(`${column} is not nullable`);
    for (const [name, index] of Object.entries(DAILY_INDEXES))
      if (!isDeepStrictEqual(shape.daily_indexes[name], index))
        problems.push(`${name} is not exactly 0024's index`);
    for (const [name, table] of Object.entries(DAILY_TABLES))
      if (!isDeepStrictEqual(shape.daily[name], table))
        problems.push(`${name} is not exactly 0024's table`);
  }
  const tables = phase === "pre" ? PUBLIC_TABLES_BEFORE : PUBLIC_TABLES_AFTER;
  // Before the apply, a 0024 table that already exists is reported above, not again here.
  const extra = shape.public_tables.filter(
    (t) => !tables.includes(t) && !(phase === "pre" && t in DAILY_TABLES),
  );
  const missing = tables.filter((t) => !shape.public_tables.includes(t));
  if (extra.length)
    problems.push(`public has table(s) this release does not expect: ${extra.join(", ")}`);
  if (missing.length) problems.push(`public is missing table(s): ${missing.join(", ")}`);
  return problems;
}
const untouched = (shape) => shapeProblems(shape, "pre").length === 0;
const applied = (shape) => shapeProblems(shape, "post").length === 0;

async function readState(client) {
  const one = async (text, values) => (await client.query(text, values)).rows;
  const s = {};
  s.read_only = (await one("show transaction_read_only"))[0].transaction_read_only;
  s.lock_timeout = (await one("show lock_timeout"))[0].lock_timeout;
  s.server = (await one("select current_database() as db, version() as version"))[0];
  s.journal = await readJournal(client);
  s.shape = await readShape(client);
  s.communities = await one(
    `select id, mint, name, telegram_chat_id::text, admin_telegram_user_id::text, first_paid_epoch,
            reward_intake_paused_at,
            encode(sha256(convert_to(concat_ws(chr(10), quote_nullable(rubric_version),
                quote_nullable(rubric::text), quote_nullable(publisher_pubkey),
                quote_nullable(chain_address)), 'UTF8')), 'hex') as rules_digest
       from communities order by created_at`,
  );
  s.epochs = await one(
    `select e.index, e.status::text, e.opens_at, e.closes_at, e.reward_config_id, e.publish_tx,
            to_char(e.opens_at at time zone 'UTC', ${TS_US}) as opens_at_us,
            to_char(e.closes_at at time zone 'UTC', ${TS_US}) as closes_at_us,
            e.root is not null as has_root, e.pot_lamports is not null as has_pot,
            rc.payload->'scoring'->>'promptVersion' as prompt_version,
            (select count(*)::int from reward_epoch_snapshots r where r.epoch_id = e.id) as snapshots,
            (select r.closed_at from reward_epoch_snapshots r where r.epoch_id = e.id)
              as snapshot_closed_at,
            (select count(*)::int from reward_snapshot_entries x
               join reward_epoch_snapshots r on r.id = x.snapshot_id where r.epoch_id = e.id)
              as snapshot_entries,
            (select count(*)::int from reward_snapshot_members x
               join reward_epoch_snapshots r on r.id = x.snapshot_id where r.epoch_id = e.id)
              as snapshot_members,
            (select count(*)::int from epoch_publications p where p.epoch_id = e.id) as intents,
            (select count(*)::int from leaves l where l.epoch_id = e.id) as leaves,
            (select count(*)::int from hold_checks h where h.epoch_id = e.id) as hold_checks,
            (select count(*)::int from hold_checks h where h.epoch_id = e.id
                and h.status = 'holder') as hold_holder,
            (select count(*)::int from hold_checks h where h.epoch_id = e.id
                and h.observed_at >= e.closes_at
                and h.observed_at <= e.closes_at + make_interval(hours => ${HOLD_WINDOW_HOURS}))
              as hold_in_window,
            (select encode(sha256(convert_to(
                to_char(r.closes_at at time zone 'UTC', ${TS_US}) || chr(10) ||
                to_char(r.closed_at at time zone 'UTC', ${TS_US}) || chr(10) ||
                r.cutoff_assumption || chr(10) ||
                coalesce((select string_agg(
                    x.contribution_id::text || '|' || x.member_id::text || '|' ||
                    coalesce(x.decision_id::text, '') || '|' || coalesce(x.decision_hash, '') || '|' ||
                    coalesce(x.revision::text, '') || '|' || coalesce(x.reason::text, '') || '|' ||
                    x.point_units::text, chr(10) order by x.contribution_id)
                  from reward_snapshot_entries x where x.snapshot_id = r.id), '') || chr(10) ||
                coalesce((select string_agg(
                    m.member_id::text || '|' || m.point_units::text || '|' || m.whole_points::text,
                    chr(10) order by m.member_id)
                  from reward_snapshot_members m where m.snapshot_id = r.id), ''),
              'UTF8')), 'hex')
               from reward_epoch_snapshots r where r.epoch_id = e.id) as snapshot_digest,
            (select encode(sha256(convert_to(coalesce(string_agg(concat_ws('|',
                quote_nullable(h.id), quote_nullable(h.community_id), quote_nullable(h.member_id),
                quote_nullable(h.wallet), quote_nullable(h.mint), quote_nullable(h.threshold_raw),
                quote_nullable(h.check_round), quote_nullable(h.status), quote_nullable(h.reason),
                quote_nullable(h.attempts), quote_nullable(h.raw_amount),
                quote_nullable(h.decimals), quote_nullable(h.provider), quote_nullable(h.slot),
                quote_nullable(to_char(h.observed_at at time zone 'UTC', ${TS_US})),
                quote_nullable(to_char(h.checked_at at time zone 'UTC', ${TS_US})),
                quote_nullable(to_char(h.created_at at time zone 'UTC', ${TS_US}))),
                chr(10) order by h.member_id, h.id), ''), 'UTF8')), 'hex')
               from hold_checks h where h.epoch_id = e.id) as hold_digest,
            (select count(*)::int from shared_handle_clearances k where k.epoch_id = e.id)
              as clearances,
            (select coalesce(encode(sha256(convert_to(string_agg(
                k.member_id::text || '|' || k.community_id::text || '|' || k.note || '|' ||
                to_char(k.cleared_at at time zone 'UTC', ${TS_US}),
                chr(10) order by k.member_id), 'UTF8')), 'hex'), '')
               from shared_handle_clearances k where k.epoch_id = e.id) as clearance_digest,
            (select count(*)::int from reward_config_amendments a where a.epoch_id = e.id)
              as amendments,
            -- The whole config row, not only its id and prompt: the payout gate reads the
            -- payload (the hold threshold among it).
            encode(sha256(convert_to(concat_ws(chr(10), quote_nullable(rc.id),
                quote_nullable(rc.community_id), quote_nullable(rc.payload_version),
                quote_nullable(rc.payload::text), quote_nullable(rc.digest),
                quote_nullable(rc.config_hash),
                quote_nullable(to_char(rc.created_at at time zone 'UTC', ${TS_US}))), 'UTF8')), 'hex')
              as config_digest
       from epochs e join communities c on c.id = e.community_id
       left join reward_configs rc on rc.id = e.reward_config_id
      where c.mint = $1 order by e.index`,
    [MINT],
  );
  s.counts = {};
  for (const t of COUNTED_TABLES) {
    // Before 0024 its tables do not exist and hold no rows; the shape says whether they exist.
    s.counts[t] =
      t in DAILY_TABLES && s.shape.daily[t] === null
        ? 0
        : (await one(`select count(*)::int as n from public.${t}`))[0].n;
  }
  // 0024's unique index tasks_daily_post_day takes one such task per community and opens_at: two
  // would fail the migration part way, so they are found first.
  s.duplicate_daily_tasks = await one(
    `select community_id, opens_at, count(*)::int as n from tasks
      where kind = 'open' and target_url is null and telegram_message_id is null
      group by community_id, opens_at having count(*) > 1 order by community_id, opens_at`,
  );
  s.long_transactions = await one(
    `select pid, state, backend_type, pg_catalog.now() - xact_start as age from pg_stat_activity
      where xact_start < pg_catalog.now() - interval '5 seconds' and pid <> pg_backend_pid()
        and backend_type = 'client backend'`,
  );
  const last = await lastRecovery(client);
  s.queue =
    last === null
      ? null
      : {
          by_state: await one(
            `select name, state::text, count(*)::int as n, min(created_on) as oldest
               from pgboss.job group by name, state order by name, state`,
          ),
          // Jobs due over 10 minutes ago and still not taken.
          stale_pending: (
            await one(
              `select count(*)::int as n from pgboss.job
                where state in ('created', 'retry')
                  and start_after < pg_catalog.now() - interval '10 minutes'`,
            )
          )[0].n,
          last_reward_recovery_completed: last,
          // What says whether a worker is taking jobs (see the header). pg-boss's own scheduler
          // queue is worked by every process that schedules, the API too, so it says nothing.
          active: (
            await one(
              `select count(*)::int as n from pgboss.job
                where state = 'active' and left(name, 10) <> '__pgboss__'`,
            )
          )[0].n,
          last_started: (
            await one(
              `select max(started_on) as at from pgboss.job where left(name, 10) <> '__pgboss__'`,
            )
          )[0].at,
          // The oldest reward-recovery job due and not taken: a live worker leaves none for long.
          oldest_due_recovery: (
            await one(
              `select min(start_after) as at from pgboss.job
                where name = 'reward-recovery' and state in ('created', 'retry')
                  and start_after <= pg_catalog.now()`,
            )
          )[0].at,
        };
  s.reference = (
    await one("select pg_catalog.clock_timestamp() as at, pg_current_wal_lsn()::text as lsn")
  )[0];
  return s;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

const HOUR_MS = 60 * 60_000;

// The one open epoch of the state read, or none.
const openEpochOf = (state) => {
  const open = state.epochs.filter((e) => e.status === "open");
  return open.length === 1 ? open[0] : null;
};

// DEADLINE_MARGIN_HOURS before the open epoch's close, or null without exactly one open epoch
// (checkState then fails). The override can only bring the deadline earlier, so no target that
// merely looks local gets a later one.
function releaseDeadline(target, state) {
  const open = openEpochOf(state);
  const computed = open
    ? new Date(ms(open.closes_at) - DEADLINE_MARGIN_HOURS * HOUR_MS).toISOString()
    : null;
  const override = process.env.ROLLOUT_DEADLINE;
  if (!override) return computed;
  if (!LOOPBACK.has(target.host)) throw new Error("ROLLOUT_DEADLINE is for loopback only");
  const at = new Date(override).toISOString();
  return computed !== null && ms(at) < ms(computed) ? at : computed;
}

// Precheck and migrate wait out RELEASE_AFTER_CLOSE_HOURS after the latest close.
function windowProblems(state) {
  const closed = state.epochs.filter((e) => e.status !== "open").at(-1);
  if (!closed) return [];
  const opensAt = new Date(ms(closed.closes_at) + RELEASE_AFTER_CLOSE_HOURS * HOUR_MS);
  return ms(state.reference.at) >= ms(opensAt)
    ? []
    : [
        `the database clock ${new Date(state.reference.at).toISOString()} is within ${RELEASE_AFTER_CLOSE_HOURS} h after epoch ${closed.index}'s close: wait until ${opensAt.toISOString()}`,
      ];
}

// One problem when the database clock `at` is past the deadline, none otherwise.
const lateness = (at, deadline, when) =>
  ms(at) <= ms(deadline)
    ? []
    : [`${when}, the database clock ${new Date(at).toISOString()} is past ${deadline}`];

// The deadline at the state read, and again after the public reads, which can be slow.
async function deadlineProblems(conn, state, deadline) {
  if (deadline === null) return ["no deadline: there is not exactly one open epoch"];
  const after = await withReadOnly(conn, async (c) => (await c.query(CLOCK)).rows[0].at);
  return [
    ...lateness(state.reference.at, deadline, "at the state read"),
    ...lateness(after, deadline, "after the public reads"),
  ];
}

// The migration's connection reads the database clock before every statement the migrator sends,
// commit included, so a migration that crosses the deadline rolls back with nothing applied. The
// deadline holds to within one round trip. BEGIN is not checked: drizzle sends it outside its
// try/finally, so a throw there would never release the pool's client and pool.end() would hang;
// the first statement after it is checked instead.
const UNCHECKED = new Set(["begin", "rollback"]);
function deadlineClient(Client, deadline) {
  return class extends Client {
    query(config, values, callback) {
      if (typeof values === "function") return this.query(config, undefined, values);
      const text = typeof config === "string" ? config : config.text;
      const run = async () => {
        if (!UNCHECKED.has(text)) {
          const [{ at }] = (await super.query(CLOCK)).rows;
          const before = text.replace(/\s+/g, " ").trim().slice(0, 60);
          const late = lateness(at, deadline, `inside the migration, before "${before}"`);
          if (late.length) throw Object.assign(new Error(late[0]), { code: PAST_DEADLINE });
        }
        return super.query(config, values);
      };
      if (!callback) return run();
      run().then((res) => callback(null, res), callback);
    }
  };
}

async function publicReads(target) {
  const fixture = process.env.ROLLOUT_LIVE_FIXTURE;
  if (fixture) {
    if (!LOOPBACK.has(target.host)) throw new Error("ROLLOUT_LIVE_FIXTURE is for loopback only");
    return JSON.parse(readFileSync(fixture, "utf8"));
  }
  const get = async (path) => {
    const res = await fetch(`${PUBLIC_API}${path}`);
    if (!res.ok) throw new Error(`GET ${path} returned ${res.status}`);
    return res.json();
  };
  const community = await get(`/v1/communities/${MINT}`);
  // The epoch the API shows as open, read in detail; checkState compares it with the database's.
  const open = (community.epochs ?? []).filter((e) => e.status === "open");
  return {
    community,
    epoch3: await get(`/v1/communities/${MINT}/epochs/3`),
    open: open.length === 1 ? await get(`/v1/communities/${MINT}/epochs/${open[0].index}`) : null,
  };
}

const ms = (v) => new Date(v).getTime();

// The read API derives an epoch's status from its snapshot, so a published epoch reads as closed.
const publicStatus = (e) => (e.status === "open" ? "open" : "closed");

// Where a public epoch, from the community list or a detail read, differs from its database row.
function epochDifferences(de, pe) {
  const differs = [];
  if (pe?.index !== de.index) differs.push("index");
  if (ms(pe?.opens_at) !== ms(de.opens_at)) differs.push("opens_at");
  if (ms(pe?.closes_at) !== ms(de.closes_at)) differs.push("closes_at");
  if (pe?.status !== publicStatus(de)) differs.push("status");
  return differs;
}

// phase: "pre" (precheck, the worker running), "gate" (migrate, the worker stopped) or "post"
// (postcheck, the worker running again).
function checkState(s, live, journalExpected, phase) {
  const problems = [];
  const fail = (msg) => problems.push(msg);
  const newCount = Object.keys(NEW_MIGRATIONS).length;
  const appliedCount =
    phase === "post" ? journalExpected.length : journalExpected.length - newCount;

  if (s.read_only !== "on") fail(`transaction_read_only is ${s.read_only}`);
  if (s.lock_timeout !== "3s") fail(`lock_timeout is ${s.lock_timeout}, not 3s`);
  if (!journalMatches(s.journal, journalExpected.slice(0, appliedCount)))
    fail(
      `journal (${s.journal.length} rows) is not exactly the first ${appliedCount} expected entries`,
    );
  problems.push(...shapeProblems(s.shape, phase === "post" ? "post" : "pre"));

  if (s.communities.length !== 1) fail(`communities has ${s.communities.length} rows, expected 1`);
  const lab = s.communities[0];
  if (lab?.mint !== MINT || lab?.name !== "Hyphae Lab") fail("community is not Hyphae Lab");
  if (lab?.first_paid_epoch !== 2) fail(`first_paid_epoch is ${lab?.first_paid_epoch}`);

  problems.push(...epochProblems(s));

  // Consistency with what the live API serves (identity comes from liveness, see the header).
  if (live.community.name !== lab?.name) fail("public name differs");
  const intake = lab?.reward_intake_paused_at === null ? "open" : "paused";
  if (live.community.reward_intake !== intake) fail("public intake state differs");
  for (const pe of live.community.epochs) {
    const de = s.epochs.find((e) => e.index === pe.index);
    const differs = de ? epochDifferences(de, pe) : ["not in the database"];
    if (differs.length) fail(`public epoch ${pe.index} differs: ${differs.join(", ")}`);
  }
  if (live.community.epochs.length !== s.epochs.length) fail("public epoch count differs");
  // Each detail read against its database epoch. The API's `closed` is its clock past closes_at
  // and `final` is the snapshot: an epoch it shows as open has neither, a closed one has both.
  const e3 = s.epochs.find((e) => e.index === 3);
  const open = openEpochOf(s);
  for (const [de, pe] of [
    [e3, live.epoch3],
    [open, live.open],
  ]) {
    if (!de) continue; // its database state has already failed above
    const differs = epochDifferences(de, pe);
    if (pe?.closed !== (publicStatus(de) === "closed")) differs.push("closed");
    if (pe?.final !== de.snapshots > 0) differs.push("final");
    if (pe?.config?.id !== de.reward_config_id) differs.push("reward config");
    if (pe?.config?.prompt_version !== de.prompt_version) differs.push("prompt version");
    if (pe?.amendments?.length !== de.amendments) differs.push("amendments");
    if (differs.length) fail(`public epoch ${de.index} detail differs: ${differs.join(", ")}`);
  }
  // The API shows a publication only from the stored publish_tx, after verifying it on chain. A
  // stored one it shows as unavailable can be a failed chain read, so only this direction fails.
  const allocation = live.epoch3?.settlement?.allocation;
  if (allocation?.status === "published" && allocation.publish_tx !== e3?.publish_tx)
    fail("public epoch 3 publication is not the database's publish_tx");
  // The database has no publication for the open epoch, so the API must not show one.
  if (live.open?.settlement?.allocation?.status === "published")
    fail(`public epoch ${open?.index} shows a publication the database does not have`);

  for (const t of COUNTED_TABLES) {
    if (!Number.isInteger(s.counts[t]) || s.counts[t] < 0) fail(`count of ${t} is invalid`);
  }
  // The switch stays off until the postcheck passes: nothing writes 0024's tables before then.
  for (const t of Object.keys(DAILY_TABLES))
    if (s.counts[t] !== 0) fail(`${t} has ${s.counts[t]} row(s): it must be empty in this release`);
  for (const d of s.duplicate_daily_tasks)
    fail(
      `tasks has ${d.n} open daily tasks of community ${d.community_id} opening ${new Date(d.opens_at).toISOString()}: 0024's unique index tasks_daily_post_day would refuse them`,
    );
  if (s.long_transactions.length > 0)
    fail(`${s.long_transactions.length} other transaction(s) older than 5 s`);
  problems.push(...queueProblems(s, phase));
  return problems;
}

// The history that cannot change, and what holds for any week: epochs numbered from 1 with no gap
// or overlap, every one but the last closed (or published) with its one snapshot, and the last
// one open now, with nothing planned, published or checked for it.
function epochProblems(s) {
  const problems = [];
  const fail = (msg) => problems.push(msg);
  if (s.epochs.length < 6) fail(`Hyphae Lab has ${s.epochs.length} epochs, expected at least 6`);
  for (const [i, e] of s.epochs.entries()) {
    if (e.index !== i + 1) fail(`epoch ${e.index} is not number ${i + 1}`);
    const previous = s.epochs[i - 1];
    if (previous && e.opens_at_us !== previous.closes_at_us)
      fail(`epoch ${e.index} does not open when epoch ${previous.index} closes`);
  }
  for (const [index, [opens, closes]] of Object.entries(EPOCH_TIMES)) {
    const e = s.epochs.find((x) => x.index === Number(index));
    if (e?.opens_at_us !== opens || e?.closes_at_us !== closes)
      fail(`epoch ${index} does not run exactly from ${opens} to ${closes} UTC`);
  }
  // Epochs 2 and 3 were paid: publishing writes status, root and publish_tx together.
  for (const index of [2, 3]) {
    const e = s.epochs.find((x) => x.index === index);
    if (e?.status !== "published" || !e.publish_tx || !e.has_root)
      fail(`epoch ${index} is not published`);
  }
  const last = s.epochs.at(-1);
  for (const e of s.epochs.slice(0, -1)) {
    if (!["closed", "published"].includes(e.status) || e.snapshots !== 1)
      fail(`epoch ${e.index} is not closed with 1 snapshot`);
    if (e.status === "closed" && (e.publish_tx !== null || e.has_root))
      fail(`epoch ${e.index} is closed but has a root or publish_tx`);
  }
  const at = ms(s.reference.at);
  if (
    last?.status !== "open" ||
    last.snapshots !== 0 ||
    !(ms(last.opens_at) <= at && at < ms(last.closes_at))
  )
    fail(`the last epoch (${last?.index}) is not open now with 0 snapshots`);
  else if (
    last.intents !== 0 ||
    last.leaves !== 0 ||
    last.has_root ||
    last.has_pot ||
    last.publish_tx !== null ||
    last.hold_checks !== 0 ||
    last.clearances !== 0
  )
    fail(
      `epoch ${last.index} already has an intent, leaf, root, pot, publish_tx, hold check or clearance`,
    );
  return problems;
}

// What the queue says about the worker (see the header). Before and after the apply it is up:
// its reward-recovery ran in the last 10 minutes and no due one waits on it. For the apply it is
// down: nothing active, nothing started lately, and a due reward-recovery job left untaken.
function queueProblems(s, phase) {
  const problems = [];
  const fail = (msg) => problems.push(msg);
  if (!s.queue) {
    fail("pgboss.job is missing or has no reward-recovery completion");
    return problems;
  }
  const at = ms(s.reference.at);
  const idleMs = WORKER_IDLE_MINUTES * 60_000;
  const failed = s.queue.by_state.filter((r) => r.state === "failed").reduce((a, r) => a + r.n, 0);
  if (failed !== 0) fail(`${failed} failed queue job(s)`);
  const due = s.queue.oldest_due_recovery;
  if (phase === "gate") {
    const started = s.queue.last_started;
    const stopped =
      s.queue.active === 0 &&
      (started === null || at - ms(started) >= idleMs) &&
      due !== null &&
      at - ms(due) >= idleMs;
    if (!stopped)
      fail(
        `the worker is not stopped: stop it and wait until a reward-recovery job has waited ${WORKER_IDLE_MINUTES} min untaken, with no job active or started in that time`,
      );
    return problems;
  }
  if (s.queue.stale_pending !== 0)
    fail(`${s.queue.stale_pending} queue job(s) due over 10 min ago and not taken`);
  if (at - ms(s.queue.last_reward_recovery_completed) > 10 * 60_000)
    fail("reward-recovery has not completed in the last 10 min");
  if (due !== null && at - ms(due) >= idleMs)
    fail(`a reward-recovery job has waited over ${WORKER_IDLE_MINUTES} min: is the worker up?`);
  return problems;
}

// The baseline must be a passing precheck of this same target, recent, with valid counts.
function loadBaseline(path, target) {
  if (!path) throw new Error("this mode needs the precheck JSON path");
  const b = JSON.parse(readFileSync(path, "utf8"));
  const problems = [];
  if (b.phase !== "pre" || b.verdict !== "PASS")
    problems.push("baseline is not a passing precheck");
  if (!isDeepStrictEqual(b.target, target)) problems.push("baseline target differs");
  for (const t of COUNTED_TABLES) {
    const n = b.state?.counts?.[t];
    if (!Number.isInteger(n) || n < 0) problems.push(`baseline count of ${t} is invalid`);
  }
  if (!b.state?.queue?.last_reward_recovery_completed)
    problems.push("baseline has no reward-recovery completion");
  return { baseline: b, problems };
}

function compareToBaseline(baseline, state) {
  const problems = [];
  const deltas = {};
  for (const t of COUNTED_TABLES) {
    deltas[t] = state.counts[t] - baseline.state.counts[t];
    if (!(deltas[t] >= 0)) problems.push(`${t} lost rows or is invalid (delta ${deltas[t]})`);
  }
  // This release records no amendment.
  if (deltas.reward_config_amendments !== 0)
    problems.push(`reward_config_amendments changed by ${deltas.reward_config_amendments}`);
  // Nothing is closed, planned, cleared, checked for a balance, decided or paid while the release
  // runs.
  for (const t of [
    SHARED,
    "epoch_publications",
    "hold_checks",
    "reward_snapshot_entries",
    "leaves",
    "epochs",
    ...Object.keys(PAYOUT_TABLES),
  ])
    if (deltas[t] !== 0) problems.push(`${t} changed by ${deltas[t]}`);
  // Nor do the community's rules or any epoch row move, digests of its snapshot, hold checks,
  // clearances and config included. Compared as the baseline file holds them (JSON).
  if (state.communities[0]?.rules_digest !== baseline.state.communities?.[0]?.rules_digest)
    problems.push("the community's rubric, publisher or chain address changed since the precheck");
  const now = JSON.parse(JSON.stringify(state.epochs));
  const then = baseline.state.epochs ?? [];
  for (const e of now) {
    const was = then.find((x) => x.index === e.index);
    if (!isDeepStrictEqual(e, was)) problems.push(`epoch ${e.index} changed since the precheck`);
  }
  if (then.length !== now.length) problems.push("the epochs changed since the precheck");
  const age = ms(state.reference.at) - ms(baseline.state.reference.at);
  if (!(age >= 0 && age <= BASELINE_MAX_AGE_MS)) problems.push("baseline is older than 2 hours");
  const last = state.queue?.last_reward_recovery_completed;
  const liveness = Boolean(
    last && ms(last) > ms(baseline.state.queue.last_reward_recovery_completed),
  );
  if (!liveness)
    problems.push(
      "no reward-recovery completion newer than the baseline yet: wait for the next one (about 5 min)",
    );
  return { problems, deltas, liveness };
}

async function withReadOnly(conn, fn) {
  const client = newClient(conn);
  await client.connect();
  try {
    await client.query("begin transaction read only");
    return await fn(client);
  } finally {
    await client.query("rollback").catch(() => {});
    await client.end();
  }
}

async function check(phase, baselinePath) {
  const conn = connectionTarget();
  const journalExpected = expectedJournal();
  const state = await withReadOnly(conn, readState);
  const deadline = releaseDeadline(conn.target, state);
  const live = await publicReads(conn.target);
  const problems = checkState(state, live, journalExpected, phase);
  if (phase === "pre") {
    problems.push(...windowProblems(state));
    problems.push(...(await deadlineProblems(conn, state, deadline)));
  }
  const allocation = live.epoch3?.settlement?.allocation;
  const report = {
    phase,
    target: conn.target,
    // The public side needs the API's chain read, which can fail: recorded, not required.
    epoch3_publication: {
      database: state.epochs.find((e) => e.index === 3)?.status ?? null,
      public: allocation?.status ?? null,
      public_reason: allocation?.reason ?? null,
    },
  };
  if (phase === "pre") report.deadline = deadline;
  if (phase === "post") {
    const { baseline, problems: bp } = loadBaseline(baselinePath, conn.target);
    problems.push(...bp);
    if (bp.length === 0) {
      const cmp = compareToBaseline(baseline, state);
      problems.push(...cmp.problems);
      report.count_deltas = cmp.deltas;
      report.liveness = cmp.liveness;
    }
  }
  report.verdict = problems.length ? "FAIL" : "PASS";
  report.problems = problems;
  report.state = state;
  console.log(JSON.stringify(report, null, 2));
  return problems.length ? 1 : 0;
}

async function runMigrate(baselinePath) {
  const conn = connectionTarget();
  const journalExpected = expectedJournal();
  const beforeCount = journalExpected.length - Object.keys(NEW_MIGRATIONS).length;
  const before = journalExpected.slice(0, beforeCount);
  const lastBefore = before.at(-1)?.tag;

  const { baseline, problems } = loadBaseline(baselinePath, conn.target);
  const gate = await withReadOnly(conn, async (c) => ({
    journal: await readJournal(c),
    state: await readState(c),
  }));
  const deadline = releaseDeadline(conn.target, gate.state);
  console.error(`target ${JSON.stringify(conn.target)} deadline ${deadline}`);
  if (problems.length === 0) problems.push(...compareToBaseline(baseline, gate.state).problems);
  // Every precheck condition must still hold now, not only when the baseline was taken, except
  // that the worker must now be stopped.
  problems.push(...checkState(gate.state, await publicReads(conn.target), journalExpected, "gate"));
  problems.push(...windowProblems(gate.state));
  problems.push(...(await deadlineProblems(conn, gate.state, deadline)));
  if (!journalMatches(gate.journal, before))
    problems.push(`journal is not exactly the ${beforeCount} migrations up to ${lastBefore}`);
  if (problems.length) {
    console.error(`NOT MIGRATING (nothing changed):\n- ${problems.join("\n- ")}`);
    return 1;
  }

  const Client = deadlineClient(conn.config.Client ?? pg.Client, deadline);
  const pool = new pg.Pool({ ...conn.config, Client, max: 1 });
  let failure;
  try {
    await migrate(drizzle(pool), { migrationsFolder });
  } catch (err) {
    failure = err;
  } finally {
    await pool.end().catch(() => {});
  }

  const after = await withReadOnly(conn, async (c) => ({
    journal: await readJournal(c),
    state: await readState(c),
  })).catch(() => null);
  const unchanged = after && journalMatches(after.journal, before) && untouched(after.state.shape);
  const done =
    after && journalMatches(after.journal, journalExpected) && applied(after.state.shape);

  if (failure) {
    const code = failure?.cause?.code ?? failure?.code ?? "unknown";
    const message = failure?.cause?.message ?? failure?.message ?? String(failure);
    console.error(`MIGRATE FAILED code=${code} message=${message}`);
    if (code === "55P03" && unchanged) {
      console.error(
        "LOCK TIMEOUT: journal and schema unchanged. Retry per the release plan (max 3).",
      );
      return 2;
    }
    if (code === PAST_DEADLINE && unchanged) {
      console.error(
        "PAST DEADLINE: rolled back, journal and schema unchanged. STOP: do not retry.",
      );
      return 1;
    }
    const outcome = !after
      ? "UNKNOWN: the database could not be read back"
      : unchanged
        ? "ROLLED BACK: journal and schema unchanged"
        : done
          ? "COMMITTED: the migrations are applied despite the error"
          : `INCONSISTENT: journal has ${after.journal.length} rows`;
    console.error(`${outcome}. STOP: do not retry; reconcile and ask Cisco.`);
    return 1;
  }
  if (!done) {
    console.error("STOP: migrator returned but the journal or the schema is not as expected");
    return 1;
  }
  console.error(
    `APPLIED: journal ${beforeCount} -> ${journalExpected.length} rows, ending ${journalExpected.at(-1)?.tag}`,
  );
  return 0;
}

const [mode, arg] = process.argv.slice(2);
const run = {
  precheck: () => check("pre"),
  postcheck: () => check("post", arg),
  migrate: () => runMigrate(arg),
};
if (!run[mode]) {
  console.error("usage: db.mjs precheck | migrate <precheck.json> | postcheck <precheck.json>");
  process.exit(1);
}
run[mode]().then(
  (code) => process.exit(code),
  (err) => {
    console.error(`ERROR ${err?.code ?? ""} ${err?.message ?? err}`);
    process.exit(1);
  },
);
