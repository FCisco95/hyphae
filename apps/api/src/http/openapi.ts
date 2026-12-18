import { MemberAccountSchema, PublicRaidSchema, PublicRaidsSchema, ReadApiV1 } from "@hyphae/core";
import { z } from "zod";
import {
  DAILY_POST_ERRORS,
  DailyPostAcceptedSchema,
  DailyPostReachAnswerSchema,
  DailyPostRequestSchema,
  DailyPostRetractionAnswerSchema,
  DailyPostRetractionSchema,
  DailyPostStatusSchema,
  ReachSnapshotSchema,
} from "../integrations/daily-posts-contract.js";
import { RaidRequestSchema } from "../integrations/raids.js";
import { OrganicRulesTestSchema } from "../integrations/rules-test.js";
import { AllTimeLeaderboardSchema, EpochSchema } from "./schemas.js";

// The v1 contract as OpenAPI 3.1. Every schema is generated from the zod schemas the api's own
// tests parse its responses with, so the document cannot drift from what the api serves; a test
// checks that every served route is documented.

const schemas = {
  Community: ReadApiV1.community,
  Raids: PublicRaidsSchema,
  CommunityStats: ReadApiV1.communityStats,
  Epoch: EpochSchema,
  Contributions: ReadApiV1.contributions,
  Leaderboard: ReadApiV1.leaderboard,
  AllTimeLeaderboard: AllTimeLeaderboardSchema,
  Contribution: ReadApiV1.contribution,
  Claim: ReadApiV1.claim,
  WalletClaims: ReadApiV1.walletClaims,
  WalletRecord: ReadApiV1.walletRecord,
  Error: ReadApiV1.error,
  MemberAccount: MemberAccountSchema,
  OrganicRaidRequest: RaidRequestSchema,
  OrganicRaid: z.strictObject({ raid: PublicRaidSchema }),
  OrganicRulesTest: OrganicRulesTestSchema,
  IntegrationError: z.strictObject({
    error: z.enum([
      "bad_request",
      "invalid_post_url",
      "post_unreadable",
      "invalid_window",
      "scheduling_unsupported",
      "unauthorized",
      "stale_request",
      "community_not_registered",
      "intake_paused",
      "open_raid_limit",
      "idempotency_conflict",
      "request_in_progress",
      "not_found",
      "not_configured",
      "telegram_unavailable",
      "unavailable",
    ]),
  }),
  MemberError: z.strictObject({
    error: z.enum(["invalid_request", "unauthorized", "not_found", "unavailable"]),
  }),
  OrganicDailyPostRequest: DailyPostRequestSchema,
  OrganicDailyPostAccepted: DailyPostAcceptedSchema,
  OrganicReachSnapshot: ReachSnapshotSchema,
  OrganicDailyPostReach: DailyPostReachAnswerSchema,
  OrganicDailyPostStatus: DailyPostStatusSchema,
  OrganicDailyPostRetraction: DailyPostRetractionSchema,
  OrganicDailyPostRetracted: DailyPostRetractionAnswerSchema,
  DailyPostError: z.strictObject({ error: z.enum(DAILY_POST_ERRORS) }),
};

const ref = (name: keyof typeof schemas) => ({ $ref: `#/components/schemas/${name}` });
type Name = keyof typeof schemas;
const json = (name: Name | Name[]) => ({
  "application/json": {
    schema: Array.isArray(name) ? { oneOf: name.map(ref) } : ref(name),
  },
});

const path = (name: string, description: string, schema: object) => ({
  name,
  in: "path",
  required: true,
  description,
  schema,
});
const query = (name: string, description: string, schema: object, required = false) => ({
  name,
  in: "query",
  required,
  description,
  schema,
});
const base58 = { type: "string", pattern: "^[1-9A-HJ-NP-Za-km-z]{32,44}$" };
const mint = path("mint", "The community's token mint.", {
  type: "string",
  pattern: "^[A-Za-z0-9]{1,64}$",
});
const index = path("index", "The epoch index, from 1.", { type: "integer", minimum: 1 });
const wallet = path("wallet", "A Solana address.", base58);
const paging = [
  query("offset", "Entries to skip.", { type: "integer", minimum: 0, default: 0 }),
  query("limit", "Entries per page.", { type: "integer", minimum: 1, maximum: 100, default: 50 }),
];

const limited = {
  "RateLimit-Policy": { $ref: "#/components/headers/RateLimitPolicy" },
  "RateLimit-Limit": { $ref: "#/components/headers/RateLimitLimit" },
  "RateLimit-Remaining": { $ref: "#/components/headers/RateLimitRemaining" },
  "RateLimit-Reset": { $ref: "#/components/headers/RateLimitReset" },
};
const error = (description: string) => ({ description, headers: limited, content: json("Error") });

function get(
  summary: string,
  description: string,
  body: Name | Name[],
  parameters: object[],
  notFound: string | null,
) {
  return {
    get: {
      summary,
      description,
      parameters,
      responses: {
        "200": { description: "OK", headers: limited, content: json(body) },
        "400": error("A malformed parameter: `bad_request`."),
        ...(notFound ? { "404": error(notFound) } : {}),
        "429": {
          ...error("Too many requests from this address in the window: `unavailable`."),
          headers: { ...limited, "Retry-After": { $ref: "#/components/headers/RetryAfter" } },
        },
        "503": error("The database could not be read: `unavailable`."),
      },
    },
  };
}

export function openApiDocument() {
  const header = (description: string) => ({ description, schema: { type: "string" } });
  return {
    openapi: "3.1.0",
    info: {
      title: "Hyphae read API",
      version: "1",
      description: [
        "The /v1 reads are public, read-only and unauthenticated. JSON in snake_case. Exact integers (point units,",
        "lamports) are decimal strings; timestamps are RFC 3339 UTC with microseconds.",
        "",
        "A section the api cannot confirm is `{ status: 'unavailable', reason }`, never a zero.",
        "Settlement and payment are read against Solana: a transaction is shown only when the",
        "chain proves it created the account it names.",
        "",
        "Inside v1 fields are only added. Parse loosely: an older api may lack a newer field.",
        "",
        "`/member/v1` answers a signed-in member about their own record only, with their app token.",
        "`/v1/integrations` takes signed server-to-server calls from Organic.",
      ].join("\n"),
    },
    paths: {
      "/v1/communities/{mint}": get(
        "A community",
        "Its name, current epoch, every served epoch and the vault to fund: its address, balance, `outstanding_lamports` (allocated to published epochs and not yet claimed), `rent_lamports` (the vault's rent-exempt minimum) and `unassigned_lamports` (balance less rent less outstanding: what the program would let the next epoch take). The last two are null when they cannot be read, never zero. An epoch the automatic settle loop has decided carries `payout`: `rolled_over` (its accrual waits in the vault for a later distribution), `distribution_planned` or `distributed`, with `distributed_in` the index the distribution is published under.",
        "Community",
        [mint],
        "No community with this mint.",
      ),
      "/v1/communities/{mint}/stats": get(
        "A community's totals",
        [
          "Members the community has on record (`registered`, with or without a wallet) and those with more than zero points in any served epoch (`ever_scored`), from the database. No member, handle or wallet is named.",
          "`payouts` is read against Solana through the epoch accounts: the pot, the 3% fee, what was allocated to members, what they have claimed and the rest unclaimed, summed over every published epoch, each listed with its publish transaction and root. A distribution counts once, however many epochs it pays. `network` is null while nothing is published. If a recorded publication cannot be confirmed, `payouts` is `{ status: 'unavailable', reason }`: a total never silently leaves an epoch out. The vault's rent and unassigned balance are on the community read.",
          "Kept for 30 seconds, so a burst of readers costs the chain one read.",
        ].join("\n\n"),
        "CommunityStats",
        [mint],
        "No community with this mint.",
      ),
      "/v1/communities/{mint}/raids": get(
        "A community's raids",
        "Up to 20 active or scheduled raids, earliest deadline first, and up to 6 recent closed or cancelled raids. Approved records only; safe X links and recorded post text, no private member or moderation metadata. Scheduled and cancelled raids omit post content and briefs. Truncated text ends with an ellipsis. A raid window never extends the reward epoch deadline. `kind` is the raid's type: `raid` is an X post raid; `open` is the community's daily-post task for the UTC day (one original post on X, sent through Organic), listed among the active raids once a daily post has been admitted that day, with no post and no Telegram submission. `full_credit_until` is when full timing credit ends, computed from the timing pinned to the epoch the raid opened in, null when no epoch pins one, for a cancelled raid, and for the daily-post task (no timing decay).",
        "Raids",
        [mint],
        "No community with this mint.",
      ),
      "/v1/communities/{mint}/epochs/{index}": get(
        "An epoch",
        [
          "Window, status, pinned configuration, counts, the frozen snapshot, and the settlement: the published allocation and each member's payment, read against the chain. For an epoch the automatic settle loop distributed under its own index, the settlement is that distribution: its gross is the sum of every epoch it pays (`payout.distributed_in` on each), its payable members are the members with a leaf, and each leaf's evidence is a member-distribution manifest. An epoch paid under a later index has no settlement of its own; `payout` says where it was paid.",
          "`eligibility`: the pinned minimum balance of the community's mint in base units (`0`: no hold condition), the mint's decimals from the chain (null when they could not be read in time), and the window in which a member's balance is read: from the close to 24 hours after it. There is no snapshot instant.",
        ].join("\n\n"),
        "Epoch",
        [mint, index],
        "No such community or served epoch.",
      ),
      "/v1/communities/{mint}/epochs/{index}/contributions": get(
        "An epoch's contributions",
        "Audit rows in intake order, each with its selected judgement. Member eligibility checklists are private; published payment totals are on the epoch settlement. A daily post Organic withdrew before its score carries `withdrawn` and no `url`.",
        "Contributions",
        [
          mint,
          index,
          ...paging,
          query("member", "Only this member's rows.", { type: "string", format: "uuid" }),
        ],
        "No such community or served epoch.",
      ),
      "/v1/communities/{mint}/leaderboard": get(
        "An epoch's leaderboard, or the all-time one",
        [
          "Members ranked by point units; ties share a rank. Member eligibility checklists are private.",
          "`epoch=all` sums every served epoch per member, in the same shape with `epoch: null`. Its whole points are those of the summed units; its wallets are the signed links valid now; it is closed and final only when every epoch is.",
        ].join("\n\n"),
        ["Leaderboard", "AllTimeLeaderboard"],
        [
          mint,
          query(
            "epoch",
            "The epoch index, or `all`.",
            {
              oneOf: [
                { type: "integer", minimum: 1 },
                { type: "string", const: "all" },
              ],
            },
            true,
          ),
          ...paging,
        ],
        "No such community or served epoch.",
      ),
      "/v1/contributions/{id}": get(
        "A contribution",
        "One contribution with every judgement revision, correction and provenance. Member eligibility checklists are private. A daily post Organic withdrew before its score carries `withdrawn` (`deleted` or `withdrawn`, and when) and is served without its `url` or `text`; it is never scored.",
        "Contribution",
        [path("id", "The contribution id.", { type: "string", format: "uuid" })],
        "No such served contribution.",
      ),
      "/v1/communities/{mint}/epochs/{index}/claims/{wallet}": get(
        "A wallet's claim in an epoch",
        "The leaf, its proof and every address a claim transaction needs. When claimable, a recent blockhash to sign with. Never cached.",
        "Claim",
        [mint, index, wallet],
        "No leaf for this wallet in a published epoch.",
      ),
      "/v1/wallets/{wallet}/claims": get(
        "A wallet's claims",
        "Every leaf of the wallet in a published epoch of any community, newest first, each with its proof and payment status. Claimable entries carry no blockhash: read the epoch's claim route before signing.",
        "WalletClaims",
        [wallet, ...paging],
        null,
      ),
      "/v1/wallets/{wallet}/record": get(
        "A wallet's record",
        [
          "Every epoch, in any community, whose public reads show this wallet for a member: the member's signed link valid at the epoch's close, or now while it is open. Newest first, paged by epoch; the totals cover every epoch.",
          "Per epoch: each contribution with its state, credited quality and exact points (counted: it has a selected judgement; credited: counted above zero; the average is the mean credited quality of the counted contributions, to two decimals), and the payout: the amount allocated to the wallet in the recorded publication, with its payment read against the chain (paid only with the claim transaction), or why there is none.",
          "No contribution link is served here; each contribution's own route has it.",
        ].join("\n\n"),
        "WalletRecord",
        [path("wallet", "A Solana address: base58 for exactly 32 bytes.", base58), ...paging],
        "No epoch's public reads show this wallet.",
      ),
      "/v1/integrations/communities/{mint}/raids": {
        post: {
          summary: "Open a raid from Organic (server to server)",
          description: [
            "Opens a raid for the community as its Telegram /raid would: the same checks (registered community, reward intake open, at most 3 open raids, a public X post the bot can read), the same records and private alerts, and the same announcement in the community's group. The raid opens when Hyphae records it; `opens_at`, if sent, must be within 60 seconds of that (no scheduling). `closes_at` is 1 minute to 30 days later. `actor` is the Organic admin or steward Organic resolved; Hyphae stores it for audit and trusts it only because the request is signed.",
            "Signed with a per-environment shared key: `Authorization: Organic-HMAC keyId=<id>, ts=<unix seconds>, sig=<hex>`, where sig is the lowercase hex HMAC-SHA256, keyed with the secret's UTF-8 bytes, of `<METHOD>\\n<path>\\n<ts>\\n<lowercase hex SHA-256 of the raw body>` (\\n a newline), the path without a query string. `ts` must be within 60 seconds of Hyphae's clock.",
            "Idempotent per community and `idempotency_key`: the same key with the same body (compared as canonical JSON) returns the first answer; with a different body, 409 `idempotency_conflict`; while the first is still being announced, 409 `request_in_progress`. If Telegram refuses the announcement, nothing is kept (503 `telegram_unavailable`) and the same request may be sent again.",
          ].join("\n\n"),
          security: [{ organicHmac: [] }],
          parameters: [mint],
          requestBody: { required: true, content: json("OrganicRaidRequest") },
          responses: {
            "201": {
              description: "The raid as the public raids read shows it.",
              content: json("OrganicRaid"),
            },
            "400": {
              description:
                "A malformed request, or a post, window or opening Hyphae cannot accept.",
              content: json("IntegrationError"),
            },
            "401": {
              description:
                "A missing or wrong signature, or a stale ts: `unauthorized`, `stale_request`.",
              content: json("IntegrationError"),
            },
            "403": {
              description:
                "The mint is not a registered community, or its reward intake is paused.",
              content: json("IntegrationError"),
            },
            "409": {
              description: "3 raids are open, or the idempotency key conflicts or is in progress.",
              content: json("IntegrationError"),
            },
            "413": {
              description: "A body over 16 KiB: `bad_request`.",
              content: json("IntegrationError"),
            },
            "503": {
              description:
                "No key configured (`not_configured`), Telegram unavailable, or the database: `unavailable`.",
              content: json("IntegrationError"),
            },
          },
        },
      },
      "/v1/integrations/communities/{mint}/members/{wallet}/rules-test": {
        get: {
          summary: "Whether a member passed the rules test (server to server, for Organic)",
          description: [
            "For the member of this community whose current wallet link is signed and is `wallet`: `state: member` with `rules_test`, their pass of the rules test that the community's current rules require (`passed_at` in UTC), or null when those rules have no test. `state: not_linked` when no member of this community has a signed link to this wallet now; a pasted link counts as none. A pass is not a payout verdict: the payout gate also needs it before the epoch's close.",
            "The caller must already hold the shared key and know the mint and the wallet: there is no list and no other selector. Organic asks only for its own signed-in member's linked wallet. The answer names no member, handle or Telegram account and is never cached.",
            "Signed like the raid route: `Authorization: Organic-HMAC keyId=<id>, ts=<unix seconds>, sig=<hex>`, over `GET\\n<path>\\n<ts>\\n<SHA-256 of the empty body>`, the path without a query string. `ts` must be within 60 seconds of Hyphae's clock.",
          ].join("\n\n"),
          security: [{ organicHmac: [] }],
          parameters: [
            mint,
            path("wallet", "A Solana address: base58 for exactly 32 bytes.", base58),
          ],
          responses: {
            "200": { description: "OK", content: json("OrganicRulesTest") },
            "400": {
              description: "A malformed mint or wallet, or any query string: `bad_request`.",
              content: json("IntegrationError"),
            },
            "401": {
              description:
                "A missing or wrong signature, or a stale ts: `unauthorized`, `stale_request`.",
              content: json("IntegrationError"),
            },
            "404": {
              description: "No community with this mint: `not_found`.",
              content: json("IntegrationError"),
            },
            "429": {
              description:
                "More than 120 reads in a burst, or 300 a minute, under one key: `unavailable`, with Retry-After.",
              content: json("IntegrationError"),
            },
            "503": {
              description: "No key configured (`not_configured`), or the database: `unavailable`.",
              content: json("IntegrationError"),
            },
          },
        },
      },
      "/v1/integrations/communities/{mint}/daily-posts": {
        post: {
          summary: "Send a member's daily post from Organic (server to server)",
          description: [
            "While the daily-post switch is off every daily-post route answers 404 `not_enabled`, signed or not.",
            "Organic has already checked the post: the member's own proven X account (`x_author_id`), not a repost or reply, the coin's cashtag, posted today in the member's day (`local_date`), one a day, and the member's X account is at least 30 days old (Organic asks for no Organic-account waiting period). Hyphae trusts those checks only because the request is signed, and repeats the ones it can: the text names the coin's ticker as a cashtag (`no_ticker`), `posted_at` is within 5 minutes of the time inside the X post id (`posted_at_mismatch`) and at most 24 hours before Hyphae receives it (`post_too_old`), `local_date` is within a day of `posted_at`'s UTC date (`local_date_mismatch`), and the X account, by the time inside its id, is at least 30 days old at `posted_at` (`x_account_too_new`).",
            "The community's current week must pin rules that take daily posts (`daily_posts_not_enabled` otherwise). The member is known by `organic_user_id`; no Telegram account is needed. One post per member and `local_date` (`daily_limit`), at most 8 per member in one reward week (one a local day: a week touches eight), whatever `local_date` says (`weekly_limit`), one member per X account (`x_account_taken`), and an X post is admitted once whatever the route (`duplicate_post`).",
            "The post is admitted into the reward week by Hyphae's clock, with no timing decay, and scored after `scores_after`: 24 hours after admission, or 2 hours before the week closes if that is sooner. In the week's last 2 hours a post is refused with 409 `week_closing` and nothing is written: send the same request again once the week has turned (still within 24 hours of `posted_at`), and it is admitted into the new week with a full day before its score.",
            "The latest reach snapshot (by `measured_at`) received before the score, and within 5 minutes of its `measured_at`, sets the reach bonus; none means no bonus, never a penalty. The scorer never sees reach.",
            "Signed like the raid route: `Authorization: Organic-HMAC keyId=<id>, ts=<unix seconds>, sig=<hex>` over `POST\\n<path>\\n<ts>\\n<SHA-256 of the raw body>`, the path without a query string; `ts` within 60 seconds of Hyphae's clock. Idempotent per community and `idempotency_key`: the same body (canonical JSON, `reach` left out) returns the first answer, another body 409 `idempotency_conflict`. A retry carrying a fresher `reach` is the same request: it answers the first 201 and its snapshot is not stored (send it to the reach route).",
          ].join("\n\n"),
          security: [{ organicHmac: [] }],
          parameters: [mint],
          requestBody: { required: true, content: json("OrganicDailyPostRequest") },
          responses: {
            "201": { description: "Admitted.", content: json("OrganicDailyPostAccepted") },
            "400": {
              description:
                "A malformed request (`bad_request`), or `no_ticker`, `post_too_old`, `posted_at_mismatch`, `local_date_mismatch`, `x_account_too_new`.",
              content: json("DailyPostError"),
            },
            "401": {
              description: "A missing or wrong signature, or a stale ts.",
              content: json("DailyPostError"),
            },
            "403": {
              description:
                "`community_not_registered`, `intake_paused`, `not_open` (no reward week) or `daily_posts_not_enabled`.",
              content: json("DailyPostError"),
            },
            "404": {
              description: "The switch is off: `not_enabled`.",
              content: json("DailyPostError"),
            },
            "409": {
              description:
                "`idempotency_conflict`, `daily_limit`, `weekly_limit`, `duplicate_post` or `x_account_taken`; `week_closing` in the week's last 2 hours (send the same request again after the week turns).",
              content: json("DailyPostError"),
            },
            "413": { description: "A body over 16 KiB.", content: json("DailyPostError") },
            "429": {
              description: "Too many requests under one key.",
              content: json("DailyPostError"),
            },
            "503": {
              description: "`not_configured` or `unavailable`.",
              content: json("DailyPostError"),
            },
          },
        },
      },
      "/v1/integrations/communities/{mint}/daily-posts/{contribution_id}": {
        get: {
          summary: "A daily post's score state (server to server, for Organic)",
          description: [
            "`pending` until scored, `scored` with the effective decision (a later copy-rule or operator revision replaces an earlier one), `unscored` when the week closed first, `retracted` when Organic withdrew it before its score. `score.reach` is the snapshot the bonus used and `reach_bps` the bonus (10000 is none). Points are exact decimal strings.",
            "Signed over the empty body. 404 `not_found` for an id that is not a daily post of this community.",
          ].join("\n\n"),
          security: [{ organicHmac: [] }],
          parameters: [
            mint,
            path("contribution_id", "The id the daily post was admitted under.", {
              type: "string",
              format: "uuid",
            }),
          ],
          responses: {
            "200": { description: "OK", content: json("OrganicDailyPostStatus") },
            "400": { description: "`bad_request`.", content: json("DailyPostError") },
            "401": {
              description: "A missing or wrong signature.",
              content: json("DailyPostError"),
            },
            "404": {
              description: "`not_enabled` or `not_found`.",
              content: json("DailyPostError"),
            },
            "429": { description: "Too many requests.", content: json("DailyPostError") },
            "503": {
              description: "`not_configured` or `unavailable`.",
              content: json("DailyPostError"),
            },
          },
        },
      },
      "/v1/integrations/communities/{mint}/daily-posts/{contribution_id}/reach": {
        post: {
          summary: "Add a reach snapshot to a daily post (server to server, for Organic)",
          description: [
            "Stores one snapshot of the post's public metrics. Send as many as useful within the first 24 hours; the one with the latest `measured_at` received before the score, and within 5 minutes of its `measured_at`, counts. Later or staler ones are kept and shown but never change points. `before_score` says whether this one arrived in time.",
            "Idempotent per post and `measured_at`: the same numbers again answer 200, different numbers 409 `reach_conflict`. `measured_at` may not precede `posted_at` or run ahead of Hyphae's clock by more than 60 seconds (`bad_request`).",
          ].join("\n\n"),
          security: [{ organicHmac: [] }],
          parameters: [
            mint,
            path("contribution_id", "The id the daily post was admitted under.", {
              type: "string",
              format: "uuid",
            }),
          ],
          requestBody: { required: true, content: json("OrganicReachSnapshot") },
          responses: {
            "200": { description: "Stored.", content: json("OrganicDailyPostReach") },
            "400": { description: "`bad_request`.", content: json("DailyPostError") },
            "401": {
              description: "A missing or wrong signature.",
              content: json("DailyPostError"),
            },
            "404": {
              description: "`not_enabled` or `not_found`.",
              content: json("DailyPostError"),
            },
            "409": { description: "`reach_conflict`.", content: json("DailyPostError") },
            "429": { description: "Too many requests.", content: json("DailyPostError") },
            "503": {
              description: "`not_configured` or `unavailable`.",
              content: json("DailyPostError"),
            },
          },
        },
      },
      "/v1/integrations/communities/{mint}/daily-posts/{contribution_id}/retract": {
        post: {
          summary: "Retract a daily post before its score (server to server, for Organic)",
          description: [
            "Withdraws a forwarded post: `deleted` when the member deleted it on X, `withdrawn` for a reason of Organic's own. Hyphae then never scores it, it earns nothing, and its state reads `retracted`. It still counts toward the member's daily and weekly limits, and its X post stays admitted once.",
            "Idempotent per post: retracting a retracted post answers 200 again. Once scoring has begun it is refused with 409 `already_scored`; a score is corrected by an operator.",
            "Signed like the other daily-post routes: `Authorization: Organic-HMAC keyId=<id>, ts=<unix seconds>, sig=<hex>` over `POST\\n<path>\\n<ts>\\n<SHA-256 of the raw body>`.",
          ].join("\n\n"),
          security: [{ organicHmac: [] }],
          parameters: [
            mint,
            path("contribution_id", "The id the daily post was admitted under.", {
              type: "string",
              format: "uuid",
            }),
          ],
          requestBody: { required: true, content: json("OrganicDailyPostRetraction") },
          responses: {
            "200": { description: "Retracted.", content: json("OrganicDailyPostRetracted") },
            "400": { description: "`bad_request`.", content: json("DailyPostError") },
            "401": {
              description: "A missing or wrong signature, or a stale ts.",
              content: json("DailyPostError"),
            },
            "403": { description: "`community_not_registered`.", content: json("DailyPostError") },
            "404": {
              description: "`not_enabled` or `not_found`.",
              content: json("DailyPostError"),
            },
            "409": {
              description: "`already_scored`: scoring has begun.",
              content: json("DailyPostError"),
            },
            "413": { description: "A body over 16 KiB.", content: json("DailyPostError") },
            "429": { description: "Too many requests.", content: json("DailyPostError") },
            "503": {
              description: "`not_configured` or `unavailable`.",
              content: json("DailyPostError"),
            },
          },
        },
      },
      "/member/v1/communities/{mint}/me": {
        get: {
          summary: "The signed-in member's own account",
          description: [
            "Who the token's member is in this community: Telegram link, group membership, recorded reward wallet, and `rules_test`: their own pass of the rules test that the community's current rules require (`passed_at` in UTC), or null when those rules have no test.",
            "Never another member's record: the caller is resolved from the token, no selector is accepted, and the answer is never cached.",
          ].join("\n\n"),
          security: [{ memberToken: [] }],
          parameters: [mint],
          responses: {
            "200": { description: "OK", content: json("MemberAccount") },
            "400": {
              description: "A malformed mint or any query string: `invalid_request`.",
              content: json("MemberError"),
            },
            "401": {
              description: "No valid member token: `unauthorized`.",
              content: json("MemberError"),
            },
            "404": {
              description: "No community with this mint: `not_found`.",
              content: json("MemberError"),
            },
            "429": {
              description: "Too many requests: `unavailable`.",
              content: json("MemberError"),
            },
            "503": {
              description: "Not configured, or a provider could not be read: `unavailable`.",
              content: json("MemberError"),
            },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        organicHmac: {
          type: "apiKey",
          in: "header",
          name: "Authorization",
          description: "Organic-HMAC keyId=<id>, ts=<unix seconds>, sig=<hex>; see the route.",
        },
        memberToken: {
          type: "http",
          scheme: "bearer",
          description: "The signed-in member's app token, verified with the identity provider.",
        },
      },
      schemas: Object.fromEntries(
        Object.entries(schemas).map(([name, s]) => [
          name,
          z.toJSONSchema(s, { unrepresentable: "any" }),
        ]),
      ),
      headers: {
        RateLimitPolicy: header("Requests allowed per window, and the window in seconds."),
        RateLimitLimit: header("Requests allowed per window."),
        RateLimitRemaining: header("Requests left in this window."),
        RateLimitReset: header("Seconds until the window resets."),
        RetryAfter: header("Seconds to wait before retrying."),
      },
    },
  };
}
