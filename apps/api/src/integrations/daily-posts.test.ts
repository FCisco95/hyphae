import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { RubricSchema } from "@hyphae/core";
import { type Db, dailyPosts } from "@hyphae/db";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildRewardConfigPayload } from "../rewards/config.js";
import type { CopyCheckJob } from "../rewards/copy.js";
import type { EvaluationTarget } from "../rewards/evaluation.js";
import { createTestDb, seedRewardLane, T0 } from "../rewards/test-db.js";
import { type DailyPostService, dailyPostRequestHash, dailyPostService } from "./daily-posts.js";
import {
  DailyPostAcceptedSchema,
  DailyPostReachAnswerSchema,
  DailyPostRetractionAnswerSchema,
  DailyPostStatusSchema,
} from "./daily-posts-contract.js";
import { organicSignature } from "./hmac.js";
import { integrationRoutes } from "./routes.js";

const KEY = { id: "organic-test", secret: "k".repeat(48) };
const NOW = new Date(T0.getTime() + 2 * 3_600_000);
const daily = RubricSchema.parse(
  JSON.parse(
    readFileSync(new URL("../../../../docs/rubrics/mycel-1.4.0.json", import.meta.url), "utf8"),
  ),
);

let t: Awaited<ReturnType<typeof createTestDb>>;
let lane: Awaited<ReturnType<typeof seedRewardLane>>;
beforeAll(async () => {
  t = await createTestDb();
  lane = await seedRewardLane(t.db, buildRewardConfigPayload(daily, { copy: true }));
});
afterAll(async () => t.close());

let queued: { job: { communityId: string; target: EvaluationTarget }; startAfter: Date }[];
let copyChecks: CopyCheckJob[];
let copyPriorities: number[];
let failQueue = false;
let refuseJob = false;
let failCopyQueue = false;
let refuseCopyJob = false;
beforeEach(() => {
  queued = [];
  copyChecks = [];
  copyPriorities = [];
  failQueue = false;
  refuseJob = false;
  failCopyQueue = false;
  refuseCopyJob = false;
});

const ownRow = async (tx: Db, contributionId: string) => {
  const [own] = await tx
    .select({ id: dailyPosts.id })
    .from(dailyPosts)
    .where(eq(dailyPosts.contributionId, contributionId));
  if (!own) throw new Error("queued outside the admission's transaction");
};

// Both queue inserts run in the admission's own transaction: they see the rows they are for.
const service = () =>
  dailyPostService(t.db, {
    clock: async () => NOW,
    queueCopyCheck: async (tx, job, priority) => {
      await ownRow(tx, job.contributionId);
      if (failCopyQueue) throw new Error("queue down");
      if (refuseCopyJob) return null;
      copyChecks.push(job);
      copyPriorities.push(priority);
      return `copy-${copyChecks.length}`;
    },
    queue: async (tx, job, startAfter) => {
      await ownRow(tx, "contributionId" in job.target ? job.target.contributionId : "");
      if (failQueue) throw new Error("queue down");
      // pg-boss answers null when its insert returned no row.
      if (refuseJob) return null;
      queued.push({ job, startAfter });
      return `job-${queued.length}`;
    },
  });

function app(dailyPostsDeps: DailyPostService | null = service(), key: typeof KEY | null = KEY) {
  return new Hono().route(
    "/v1/integrations",
    integrationRoutes({
      key,
      postRaid: async () => ({ status: 503, error: "unavailable" }),
      memberRulesTest: async () => null,
      dailyPosts: dailyPostsDeps,
      now: () => NOW.getTime(),
    }),
  );
}

const X_EPOCH = 1_288_834_974_657n;
let seq = 0;
function request(over: Record<string, unknown> = {}) {
  seq += 1;
  const posted = NOW.getTime() - 30 * 60_000;
  return {
    idempotency_key: randomUUID(),
    organic_user_id: randomUUID(),
    local_date: new Date(posted).toISOString().slice(0, 10),
    x_post_id: (((BigInt(posted) - X_EPOCH) << 22n) + BigInt(seq)).toString(),
    x_author_id: `${1_700_000_000_000_000_000n + BigInt(seq)}`,
    x_handle: `poster_${seq}`,
    text: `Week ${seq} on $MYCEL: I tested the payout page and wrote down what confused me.`,
    posted_at: new Date(posted).toISOString(),
    ...over,
  };
}

const base = "/v1/integrations/communities";
function call(
  method: "GET" | "POST",
  path: string,
  payload?: unknown,
  opts: { app?: Hono; raw?: string; sign?: boolean; ts?: number } = {},
) {
  const raw = opts.raw ?? (payload === undefined ? "" : JSON.stringify(payload));
  const ts = String(Math.floor((opts.ts ?? NOW.getTime()) / 1000));
  const signPath = path.split("?")[0] as string;
  const sig = organicSignature(KEY.secret, method, signPath, ts, raw);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.sign !== false)
    headers.authorization = `Organic-HMAC keyId=${KEY.id}, ts=${ts}, sig=${sig}`;
  return (opts.app ?? app()).request(path, {
    method,
    headers,
    ...(method === "POST" ? { body: raw } : {}),
  });
}
const postPath = (mint: string) => `${base}/${mint}/daily-posts`;

describe("the daily-post routes with the switch off", () => {
  it("answer 404 not_enabled for every route, signed or not, before anything else", async () => {
    const off = app(null);
    const id = randomUUID();
    for (const [method, path, payload] of [
      ["POST", postPath(lane.community.mint), request()],
      ["POST", `${postPath(lane.community.mint)}/${id}/reach`, {}],
      ["GET", `${postPath(lane.community.mint)}/${id}`, undefined],
      ["POST", `${postPath(lane.community.mint)}/${id}/retract`, { reason: "deleted" }],
      ["POST", postPath("not a mint!"), { junk: true }],
    ] as const) {
      for (const sign of [true, false]) {
        const r = await call(method, path, payload, { app: off, sign });
        expect(r.status, `${method} ${path}`).toBe(404);
        expect(await r.json()).toEqual({ error: "not_enabled" });
      }
    }
    // Even a body over the limit: the switch answers first.
    const big = await call("POST", postPath(lane.community.mint), undefined, {
      app: off,
      raw: "x".repeat(20 * 1024),
    });
    expect(big.status).toBe(404);
  });
});

describe("the daily-post routes with the switch on", () => {
  it("admits a signed post, queues its evaluation for after the reach window, and answers 201", async () => {
    const r = await call("POST", postPath(lane.community.mint), request());
    expect(r.status).toBe(201);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const body = DailyPostAcceptedSchema.parse(await r.json());
    // The job starts at scores_after itself, not after a delay counted from some other clock.
    expect(queued).toEqual([
      {
        job: { communityId: lane.community.id, target: { contributionId: body.contribution_id } },
        startAfter: new Date(NOW.getTime() + 86_400_000),
      },
    ]);
    expect(body.scores_after).toBe(
      new Date(NOW.getTime() + 86_400_000).toISOString().replace("Z", "000Z"),
    );
    // The answer holds across a replay, which queues nothing.
    const [row] = await t.db
      .select()
      .from(dailyPosts)
      .where(eq(dailyPosts.contributionId, body.contribution_id));
    expect(row?.response).toEqual(body);
    // Its cross-week copy check is queued with it, to run now on its own queue.
    expect(copyChecks).toEqual([
      { communityId: lane.community.id, contributionId: body.contribution_id },
    ]);
    // Not due to be scored for a day: no priority.
    expect(copyPriorities).toEqual([0]);
  });

  it.each([
    ["evaluation insert throws", () => (failQueue = true)],
    ["evaluation insert accepts no job", () => (refuseJob = true)],
    ["copy-check insert throws", () => (failCopyQueue = true)],
    ["copy-check insert accepts no job", () => (refuseCopyJob = true)],
  ])("admits nothing when its %s (503), so the retry is admitted and queued", async (_, fail) => {
    const req = request();
    fail();
    const r = await call("POST", postPath(lane.community.mint), req);
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ error: "unavailable" });
    const none = await t.db
      .select({ id: dailyPosts.id })
      .from(dailyPosts)
      .where(eq(dailyPosts.xPostId, req.x_post_id));
    expect(none).toEqual([]);
    // A job the fake took before the failure rolled back with the admission.
    queued = [];
    copyChecks = [];

    failQueue = false;
    refuseJob = false;
    failCopyQueue = false;
    refuseCopyJob = false;
    const retry = await call("POST", postPath(lane.community.mint), req);
    expect(retry.status).toBe(201);
    const body = DailyPostAcceptedSchema.parse(await retry.json());
    expect(queued.map((q) => q.job.target)).toEqual([{ contributionId: body.contribution_id }]);
    expect(copyChecks.map((c) => c.contributionId)).toEqual([body.contribution_id]);
  });

  it("replays the first answer for the same request and refuses another body under its key", async () => {
    const req = request();
    const first = await (await call("POST", postPath(lane.community.mint), req)).json();
    queued = [];
    copyChecks = [];
    const again = await call("POST", postPath(lane.community.mint), req);
    expect(again.status).toBe(201);
    expect(await again.json()).toEqual(first);
    expect(queued).toEqual([]);
    expect(copyChecks).toEqual([]);
    const other = await call("POST", postPath(lane.community.mint), { ...req, x_handle: "other" });
    expect(other.status).toBe(409);
    expect(await other.json()).toEqual({ error: "idempotency_conflict" });
  });

  // Organic re-reads the views before it retries a post whose first 201
  // was lost. That retry is the same request: it gets the first answer, so Organic learns the
  // contribution id, and its newer count goes to the reach route.
  it("treats a retry with a refreshed reach count as the same request", async () => {
    const reach = (impressions: number, measuredMs: number) => ({
      impressions,
      likes: 0,
      reposts: 0,
      replies: 0,
      measured_at: new Date(NOW.getTime() - measuredMs).toISOString(),
    });
    const req = request({ reach: reach(10, 2 * 60_000) });
    const first = await call("POST", postPath(lane.community.mint), req);
    expect(first.status).toBe(201);
    const body = await first.json();
    const retry = await call("POST", postPath(lane.community.mint), {
      ...req,
      reach: reach(25, 60_000),
    });
    expect(retry.status).toBe(201);
    expect(await retry.json()).toEqual(body);
    const bare = { ...req };
    delete (bare as { reach?: unknown }).reach;
    const without = await call("POST", postPath(lane.community.mint), bare);
    expect(without.status).toBe(201);
    expect(await without.json()).toEqual(body);
    expect(dailyPostRequestHash({ ...req, reach: reach(99, 0) })).toBe(dailyPostRequestHash(bare));
    expect(dailyPostRequestHash({ ...bare, text: `${bare.text}!` })).not.toBe(
      dailyPostRequestHash(bare),
    );
    // Only the first request's snapshot was stored; the retry's count was not.
    const status = DailyPostStatusSchema.parse(
      await (await call("GET", `${postPath(lane.community.mint)}/${body.contribution_id}`)).json(),
    );
    expect(status.reach).toMatchObject({ impressions: 10 });
  });

  it("checks the signature before any parameter", async () => {
    const unsigned = await call("POST", postPath("not a mint!"), { junk: true }, { sign: false });
    expect(unsigned.status).toBe(401);
    expect(await unsigned.json()).toEqual({ error: "unauthorized" });
    const stale = await call("POST", postPath(lane.community.mint), request(), {
      ts: NOW.getTime() - 120_000,
    });
    expect(stale.status).toBe(401);
    expect(await stale.json()).toEqual({ error: "stale_request" });
    const noKey = await call("POST", postPath(lane.community.mint), request(), {
      app: app(service(), null),
    });
    expect(noKey.status).toBe(503);
    expect(await noKey.json()).toEqual({ error: "not_configured" });
  });

  it("refuses a malformed request with 400 and an oversized body with 413", async () => {
    const mint = lane.community.mint;
    const cases: [string, string | undefined, unknown][] = [
      [postPath(mint), undefined, { ...request(), extra: 1 }],
      [postPath(mint), undefined, { ...request(), x_post_id: 2133494911 }],
      [postPath(mint), "{not json", undefined],
      [`${postPath(mint)}?x=1`, undefined, request()],
      [postPath("bad-mint"), undefined, request()],
      [`${postPath(mint)}/not-a-uuid/reach`, undefined, { impressions: 1 }],
    ];
    for (const [path, raw, payload] of cases) {
      const r = await call("POST", path, payload, raw === undefined ? {} : { raw });
      expect(r.status, path).toBe(400);
      expect(await r.json()).toEqual({ error: "bad_request" });
    }
    const big = await call("POST", postPath(mint), undefined, { raw: "x".repeat(17 * 1024) });
    expect(big.status).toBe(413);
  });

  it("answers 403 for an unregistered community and passes the service's refusals through", async () => {
    const r = await call("POST", postPath("UnknownMint1"), request());
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: "community_not_registered" });
    const noTicker = await call(
      "POST",
      postPath(lane.community.mint),
      request({ text: "Tested the payout page tonight." }),
    );
    expect(noTicker.status).toBe(400);
    expect(await noTicker.json()).toEqual({ error: "no_ticker" });
  });

  it("adds reach and reads the score state", async () => {
    const created = DailyPostAcceptedSchema.parse(
      await (await call("POST", postPath(lane.community.mint), request())).json(),
    );
    const at = `${postPath(lane.community.mint)}/${created.contribution_id}`;
    const reach = await call("POST", `${at}/reach`, {
      impressions: 1250,
      likes: 4,
      reposts: 1,
      replies: 2,
      measured_at: new Date(NOW.getTime() - 60_000).toISOString(),
    });
    expect(reach.status).toBe(200);
    expect(DailyPostReachAnswerSchema.parse(await reach.json())).toEqual({
      contribution_id: created.contribution_id,
      state: "pending",
      before_score: true,
    });
    const read = await call("GET", at);
    expect(read.status).toBe(200);
    const status = DailyPostStatusSchema.parse(await read.json());
    expect(status).toMatchObject({
      contribution_id: created.contribution_id,
      state: "pending",
      reach: { impressions: 1250 },
      score: null,
    });
    const missing = await call("GET", `${postPath(lane.community.mint)}/${randomUUID()}`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "not_found" });
  });

  it("retracts a post before its score, signed, with a reason", async () => {
    const created = DailyPostAcceptedSchema.parse(
      await (await call("POST", postPath(lane.community.mint), request())).json(),
    );
    const at = `${postPath(lane.community.mint)}/${created.contribution_id}`;
    for (const bad of [{}, { reason: "spam" }, { reason: "deleted", extra: 1 }]) {
      const r = await call("POST", `${at}/retract`, bad);
      expect(r.status, JSON.stringify(bad)).toBe(400);
      expect(await r.json()).toEqual({ error: "bad_request" });
    }
    const unsigned = await call("POST", `${at}/retract`, { reason: "deleted" }, { sign: false });
    expect(unsigned.status).toBe(401);
    const done = await call("POST", `${at}/retract`, { reason: "deleted" });
    expect(done.status).toBe(200);
    expect(done.headers.get("cache-control")).toBe("no-store");
    expect(DailyPostRetractionAnswerSchema.parse(await done.json())).toEqual({
      contribution_id: created.contribution_id,
      state: "retracted",
    });
    const read = DailyPostStatusSchema.parse(await (await call("GET", at)).json());
    expect(read).toMatchObject({ state: "retracted", score: null });
    const missing = await call("POST", `${postPath(lane.community.mint)}/${randomUUID()}/retract`, {
      reason: "deleted",
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "not_found" });
  });

  it("limits each key to 60 in a burst across the three routes", async () => {
    const limited = app();
    const path = `${postPath(lane.community.mint)}/${randomUUID()}`;
    for (let i = 0; i < 60; i++) {
      expect((await call("GET", path, undefined, { app: limited })).status).toBe(404);
    }
    const over = await call("GET", path, undefined, { app: limited });
    expect(over.status).toBe(429);
    expect(over.headers.get("retry-after")).toBe("1");
    expect(await over.json()).toEqual({ error: "unavailable" });
  });
});
