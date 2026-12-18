import { describe, expect, it } from "vitest";
import {
  DAILY_POST_ERRORS,
  DailyPostAcceptedSchema,
  DailyPostRequestSchema,
  DailyPostRetractionAnswerSchema,
  DailyPostRetractionSchema,
  DailyPostStatusSchema,
  MAX_DAILY_POSTS_PER_WEEK,
  REACH_MAX_DELAY_MS,
  ReachSnapshotSchema,
  X_ACCOUNT_MIN_AGE_MS,
  xIdTimeMs,
} from "./daily-posts-contract.js";
import { organicSignature, sha256Hex } from "./hmac.js";

// The examples and the vector the private contract addendum (2026-12-17) quotes for Organic.
const EXAMPLE_REQUEST = {
  idempotency_key: "0b0f8f4e-7a43-4c39-9d4e-5d7c1f7d2a11",
  organic_user_id: "6f1c2b9a-3d4e-4f50-8a61-7b8c9d0e1f23",
  local_date: "2026-12-17",
  x_post_id: "2133494911595446395",
  x_author_id: "1690000000000000001",
  x_handle: "member_one",
  text: "Day 12 on $MYCEL: tested the new claim page on mobile, found the wallet prompt hides the amount. Filed it.",
  posted_at: "2026-12-17T09:30:00Z",
  reach: { impressions: 40, likes: 3, reposts: 0, replies: 1, measured_at: "2026-12-17T09:30:50Z" },
};

describe("the daily-post request", () => {
  it("parses the contract's example", () => {
    expect(DailyPostRequestSchema.parse(EXAMPLE_REQUEST)).toEqual(EXAMPLE_REQUEST);
  });

  it("takes no reach at all, and no unknown field", () => {
    const { reach: _reach, ...bare } = EXAMPLE_REQUEST;
    expect(DailyPostRequestSchema.safeParse(bare).success).toBe(true);
    expect(DailyPostRequestSchema.safeParse({ ...EXAMPLE_REQUEST, wallet: "x" }).success).toBe(
      false,
    );
    expect(ReachSnapshotSchema.safeParse({ ...EXAMPLE_REQUEST.reach, views: 1 }).success).toBe(
      false,
    );
  });

  it.each([
    ["x_post_id", "123abc"],
    ["x_post_id", "0123"],
    ["x_post_id", 2133494911],
    ["x_author_id", ""],
    ["x_handle", "has-dash"],
    ["x_handle", "sixteen_chars_xx"],
    ["text", ""],
    ["text", "x".repeat(4001)],
    ["posted_at", "2026-12-17 09:30:00"],
    ["local_date", "2026-12-32"],
    ["organic_user_id", "not-a-uuid"],
  ])("refuses %s = %j", (field, value) => {
    expect(DailyPostRequestSchema.safeParse({ ...EXAMPLE_REQUEST, [field]: value }).success).toBe(
      false,
    );
  });

  it("takes instants to the millisecond at most: Hyphae stores milliseconds", () => {
    const at = (measured_at: string) =>
      ReachSnapshotSchema.safeParse({ ...EXAMPLE_REQUEST.reach, measured_at }).success;
    expect(at("2026-12-17T09:30:50Z")).toBe(true);
    expect(at("2026-12-17T09:30:50.123Z")).toBe(true);
    expect(at("2026-12-17T10:30:50.1+01:00")).toBe(true);
    expect(at("2026-12-17T09:30:50.1231Z")).toBe(false);
    expect(at("2026-12-17T09:30:50.123900+00:00")).toBe(false);
    const posted = (posted_at: string) =>
      DailyPostRequestSchema.safeParse({ ...EXAMPLE_REQUEST, posted_at }).success;
    expect(posted("2026-12-17T09:30:00.000Z")).toBe(true);
    expect(posted("2026-12-17T09:30:00.000001Z")).toBe(false);
  });

  it("refuses a negative or fractional count", () => {
    for (const impressions of [-1, 1.5, 1e13]) {
      expect(ReachSnapshotSchema.safeParse({ ...EXAMPLE_REQUEST.reach, impressions }).success).toBe(
        false,
      );
    }
  });
});

describe("the X id clock", () => {
  it("reads the creation time out of a status id, beyond 2^53", () => {
    expect(new Date(xIdTimeMs(EXAMPLE_REQUEST.x_post_id)).toISOString()).toBe(
      "2026-12-17T09:30:00.000Z",
    );
    expect(new Date(xIdTimeMs("1850000000000000001")).toISOString()).toBe(
      "2024-10-26T02:22:25.994Z",
    );
  });
});

describe("the answers", () => {
  it("parse the contract's examples", () => {
    expect(
      DailyPostAcceptedSchema.safeParse({
        contribution_id: "8d5c7a2e-1b3f-4c6d-9e8f-0a1b2c3d4e5f",
        state: "pending",
        epoch_index: 13,
        scores_after: "2026-12-18T09:31:02.123456Z",
        task_id: "1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5",
      }).success,
    ).toBe(true);
    expect(
      DailyPostStatusSchema.safeParse({
        contribution_id: "8d5c7a2e-1b3f-4c6d-9e8f-0a1b2c3d4e5f",
        x_post_id: EXAMPLE_REQUEST.x_post_id,
        local_date: "2026-12-17",
        epoch_index: 13,
        state: "scored",
        scores_after: "2026-12-18T09:31:02.123456Z",
        reach: {
          impressions: 1250,
          likes: 31,
          reposts: 4,
          replies: 6,
          measured_at: "2026-12-18T09:00:00.000000Z",
        },
        score: {
          raw_quality: 82,
          credited_quality: 82,
          flags: [],
          reach: { impressions: 1250, measured_at: "2026-12-18T09:00:00.000000Z" },
          reach_bps: 20388,
          point_units: "16718160000",
          points: "167.1816",
          explanation: "You named a concrete bug you found this week.",
          scored_at: "2026-12-18T09:31:05.000000Z",
          counts_this_week: true,
        },
        as_of: "2026-12-18T10:00:00.000000Z",
      }).success,
    ).toBe(true);
  });
});

describe("Hyphae's own bounds", () => {
  it("are 30 days of X account age, seven daily posts a week and five minutes of reach delay", () => {
    expect(X_ACCOUNT_MIN_AGE_MS).toBe(30 * 86_400_000);
    expect(MAX_DAILY_POSTS_PER_WEEK).toBe(7);
    expect(REACH_MAX_DELAY_MS).toBe(5 * 60_000);
  });

  it("name their refusals, and the retraction's", () => {
    for (const code of ["x_account_too_new", "weekly_limit", "already_scored", "week_closing"]) {
      expect(DAILY_POST_ERRORS).toContain(code);
    }
  });

  it("read the example author's account time out of its id", () => {
    expect(new Date(xIdTimeMs(EXAMPLE_REQUEST.x_author_id)).toISOString()).toBe(
      "2023-08-11T13:59:33.338Z",
    );
  });
});

describe("the retraction", () => {
  it("takes a reason, deleted or withdrawn, and nothing else", () => {
    for (const reason of ["deleted", "withdrawn"]) {
      expect(DailyPostRetractionSchema.parse({ reason })).toEqual({ reason });
    }
    for (const body of [{}, { reason: "spam" }, { reason: "deleted", note: "x" }, null]) {
      expect(DailyPostRetractionSchema.safeParse(body).success).toBe(false);
    }
  });

  it("answers the retracted state, which the status read also shows", () => {
    const answer = {
      contribution_id: "8d5c7a2e-1b3f-4c6d-9e8f-0a1b2c3d4e5f",
      state: "retracted",
    };
    expect(DailyPostRetractionAnswerSchema.parse(answer)).toEqual(answer);
    expect(
      DailyPostStatusSchema.safeParse({
        contribution_id: "8d5c7a2e-1b3f-4c6d-9e8f-0a1b2c3d4e5f",
        x_post_id: EXAMPLE_REQUEST.x_post_id,
        local_date: "2026-12-17",
        epoch_index: 13,
        state: "retracted",
        scores_after: "2026-12-18T09:31:02.123456Z",
        reach: null,
        score: null,
        as_of: "2026-12-18T10:00:00.000000Z",
      }).success,
    ).toBe(true);
  });
});

describe("the signature vector Organic pins", () => {
  it("signs the example body on the daily-post path", () => {
    const body = JSON.stringify(EXAMPLE_REQUEST);
    expect(sha256Hex(body)).toBe(
      "eee6578f3bbc0c14f7383bc4451a5447f4aaa631bea88ef19b7b452c7cab3fcc",
    );
    const sig = organicSignature(
      "hyphae-organic-test-key-0123456789abcdef",
      "POST",
      "/v1/integrations/communities/MintExample1/daily-posts",
      "1797499860",
      body,
    );
    expect(sig).toBe(DAILY_POST_VECTOR_SIG);
  });
});

const DAILY_POST_VECTOR_SIG = "8c4776a50a604d937c6eb2df207ea338c957b6e2a08f2322d16fdf32bb832495";
