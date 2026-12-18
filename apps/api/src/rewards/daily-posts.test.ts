import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { canonicalJson, type Prompt, ReadApiV1, RubricSchema } from "@hyphae/core";
import {
  contributions,
  dailyPostReach,
  dailyPosts,
  epochs,
  members,
  organicMembers,
  rewardDecisions,
  rewardIntakes,
  tasks,
} from "@hyphae/db";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readContribution, readContributions } from "../http/read-service.js";
import { dailyPostRequestHash } from "../integrations/daily-posts.js";
import {
  type DailyPostRequest,
  DailyPostStatusSchema,
} from "../integrations/daily-posts-contract.js";
import { sha256Hex } from "../integrations/hmac.js";
import { epochCommitments } from "../payout/commitments.js";
import { activeRaids } from "../raid-alerts/alerts.js";
import { closeEpoch } from "./close.js";
import { buildRewardConfigPayload, type Clock, setRewardIntakePaused } from "./config.js";
import {
  type CopyCheckDeps,
  type CopyCheckJob,
  type CopyCheckResult,
  runCopyCheck,
  strandedCopyChecks,
} from "./copy.js";
import {
  addDailyPostReach,
  admitDailyPost,
  DAILY_TASK_BRIEF,
  type DailyPostAdmission,
  dailyPostStatus,
  dailyReach,
  reachLine,
  retractDailyPost,
  scoreAfterFor,
  usOf,
  withReach,
} from "./daily-posts.js";
import { appendCorrection } from "./decisions.js";
import { beginDispatch, type EvaluationTarget, runEvaluation } from "./evaluation.js";
import { admitContribution } from "./intake.js";
import { strandedWork } from "./recovery.js";
import { nominate } from "./slots.js";
import { createTestDb, rubric as plainRubric, seedRewardLane, seedTask, T0 } from "./test-db.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

const daily = RubricSchema.parse(
  JSON.parse(
    readFileSync(new URL("../../../../docs/rubrics/mycel-1.4.0.json", import.meta.url), "utf8"),
  ),
);
const dailyPayload = buildRewardConfigPayload(daily, { copy: true });
const rules =
  daily.dailyPost ??
  (() => {
    throw new Error("1.4.0 has daily-post rules");
  })();

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => t.close());

const clockAt =
  (ms: number): Clock =>
  async () =>
    new Date(T0.getTime() + ms);

// An X status id whose snowflake time is T0 + ms.
let xSeq = 0;
const xIdAt = (ms: number) => {
  xSeq += 1;
  return (((BigInt(T0.getTime() + ms) - 1_288_834_974_657n) << 22n) + BigInt(xSeq)).toString();
};

let authorSeq = 0;
function request(postedMs: number, over: Partial<DailyPostRequest> = {}): DailyPostRequest {
  authorSeq += 1;
  return {
    idempotency_key: randomUUID(),
    organic_user_id: randomUUID(),
    local_date: new Date(T0.getTime() + postedMs).toISOString().slice(0, 10),
    x_post_id: xIdAt(postedMs),
    x_author_id: `${1_690_000_000_000_000_000n + BigInt(authorSeq)}`,
    x_handle: `member_${authorSeq}`,
    text: `Day ${authorSeq} on $MYCEL: tested the claim page on mobile and filed what I found.`,
    posted_at: new Date(T0.getTime() + postedMs).toISOString(),
    ...over,
  };
}

const quality = (score: number, flags: string[] = []) => ({
  score,
  rubricHits: [{ key: "context_fit", met: true, note: "specific" }],
  flags,
  aiSlop: { patterns: [], templateRhythm: false },
  reasoning: "Real work on the coin, in the member's own words.",
});

const effortMet = {
  originalSubstance: { met: true, note: "own test" },
  inspectableWork: { met: true, note: "steps and output" },
  communityContribution: { met: true, note: "useful to holders" },
  missingEssentialEvidence: null,
  explanation: "You tested the page and posted what you found, which others can check.",
};

function model(score = 82, flags: string[] = []) {
  const prompts: Prompt[] = [];
  return {
    prompts,
    call: async (prompt: Prompt) => {
      prompts.push(prompt);
      return { output: quality(score, flags), latencyMs: 5, costMicroUsd: 100 };
    },
  };
}

async function lane(payload = dailyPayload) {
  const s = await seedRewardLane(t.db, payload);
  // The evaluations the copy-check job queued once it stored an answer, and the parts it handed on.
  const sent: { job: { communityId: string; target: EvaluationTarget }; startAfter: Date }[] = [];
  const handedOn: { job: CopyCheckJob; priority: number }[] = [];
  const copyCheckDeps = (atMs: number, extra: Partial<CopyCheckDeps> = {}): CopyCheckDeps => ({
    clock: clockAt(atMs),
    sendEvaluationIn: async (_tx, job, startAfter) => {
      sent.push({ job, startAfter });
      return `evaluation-${sent.length}`;
    },
    sendCopyCheckIn: async (_tx, job, priority) => {
      handedOn.push({ job, priority });
      return `copy-${handedOn.length}`;
    },
    ...extra,
  });
  // The copy-check job and every part it hands on, run as the worker would.
  const copyCheck = async (
    contributionId: string,
    atMs: number,
    extra: Partial<CopyCheckDeps> = {},
  ) => {
    const results: CopyCheckResult[] = [];
    for (;;) {
      const result = await runCopyCheck(
        t.db,
        { communityId: s.community.id, contributionId },
        copyCheckDeps(atMs, extra),
      );
      results.push(result);
      if (result !== "continued" || results.length > 50) return results;
    }
  };
  // By default the copy-check job runs as the worker would, as soon as the admission commits.
  const admit = async (req: DailyPostRequest, atMs: number, opts: { check?: boolean } = {}) => {
    const r = await admitDailyPost(
      t.db,
      {
        communityId: s.community.id,
        keyId: "organic-test",
        request: req,
        requestHash: dailyPostRequestHash(req),
      },
      { clock: clockAt(atMs) },
    );
    if (r.status === 201 && r.intake && opts.check !== false) {
      await copyCheck(r.intake.contributionId, atMs);
    }
    return r;
  };
  const evaluate = (contributionId: string, atMs: number, m = model()) =>
    runEvaluation(
      t.db,
      { communityId: s.community.id, target: { contributionId } },
      { model: "test:fake", call: m.call, horizonMs: 5 * MIN, clock: clockAt(atMs) },
    );
  const reach = (contributionId: string, atMs: number, impressions: number, measuredMs: number) =>
    addDailyPostReach(
      t.db,
      {
        communityId: s.community.id,
        contributionId,
        snapshot: {
          impressions,
          likes: 3,
          reposts: 1,
          replies: 2,
          measured_at: new Date(T0.getTime() + measuredMs).toISOString(),
        },
      },
      { clock: clockAt(atMs) },
    );
  const status = (contributionId: string, atMs: number) =>
    dailyPostStatus(
      t.db,
      { communityId: s.community.id, contributionId },
      { clock: clockAt(atMs) },
    );
  const retract = (contributionId: string, atMs: number, reason: "deleted" | "withdrawn") =>
    retractDailyPost(
      t.db,
      { communityId: s.community.id, contributionId, reason },
      { clock: clockAt(atMs) },
    );
  return { ...s, admit, copyCheck, sent, handedOn, evaluate, reach, status, retract };
}

const admitted = (r: DailyPostAdmission) => {
  if (r.status !== 201) throw new Error(`not admitted: ${JSON.stringify(r)}`);
  return r;
};

describe("scoreAfterFor", () => {
  it("waits a day, or until two hours before the close, never before admission", () => {
    const closes = new Date(T0.getTime() + WEEK);
    const at = (ms: number) => new Date(T0.getTime() + ms);
    expect(scoreAfterFor(at(HOUR), closes, rules)).toEqual(at(HOUR + DAY));
    expect(scoreAfterFor(at(WEEK - DAY), closes, rules)).toEqual(at(WEEK - 2 * HOUR));
    expect(scoreAfterFor(at(WEEK - HOUR), closes, rules)).toEqual(at(WEEK - HOUR));
  });
});

describe("withReach and reachLine", () => {
  it("folds the reach bonus into the multiplier exactly, and leaves others alone", () => {
    expect(withReach(10_000, null)).toBe(10_000);
    expect(withReach(10_000, { bps: 20_388n, snapshot: null })).toBe(20_388);
    expect(withReach(30_000, { bps: 20_388n, snapshot: null })).toBe(61_164);
    expect(withReach(15_000, { bps: 11_111n, snapshot: null })).toBe(16_666);
  });
  it("tells the member what reach did", () => {
    expect(reachLine({ bps: 10_000n, snapshot: null })).toMatch(/no view count.*\(x1\)/);
    expect(
      reachLine({
        bps: 20_388n,
        snapshot: { impressions: 1250n, measuredAt: new Date("2026-10-01T20:00:00Z") },
      }),
    ).toBe("Reach: 1,250 views (measured 2026-10-01T20:00:00.000Z): x2.0388.");
  });
});

describe("admitDailyPost", () => {
  it("admits a taskless post into the open week, with a member known only by Organic", async () => {
    const s = await lane();
    const req = request(HOUR, {
      reach: {
        impressions: 40,
        likes: 3,
        reposts: 0,
        replies: 1,
        measured_at: new Date(T0.getTime() + HOUR + MIN).toISOString(),
      },
    });
    const r = admitted(await s.admit(req, HOUR + 2 * MIN));
    expect(r.body).toMatchObject({
      state: "pending",
      epoch_index: 1,
      scores_after: usOf(new Date(T0.getTime() + HOUR + 2 * MIN + DAY)),
    });
    expect(r.intake?.taskId).toBeNull();
    expect(r.intake?.capture).toMatchObject({
      source: "organic_x_api",
      limitations: ["text_only"],
      scoreAfter: new Date(T0.getTime() + HOUR + 2 * MIN + DAY).toISOString(),
    });
    const [c] = await t.db
      .select()
      .from(contributions)
      .where(eq(contributions.id, r.body.contribution_id));
    expect(c).toMatchObject({
      kind: "post",
      taskId: null,
      telegramMessageId: null,
      url: `https://x.com/${req.x_handle}/status/${req.x_post_id}`,
      text: req.text,
    });
    const [m] = await t.db
      .select()
      .from(members)
      .where(eq(members.id, c?.memberId ?? ""));
    expect(m).toMatchObject({ telegramUserId: null, wallet: null });
    const [link] = await t.db
      .select()
      .from(organicMembers)
      .where(eq(organicMembers.memberId, m?.id ?? ""));
    expect(link).toMatchObject({ organicUserId: req.organic_user_id, communityId: s.community.id });
    const [task] = await t.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, r.body.task_id ?? ""));
    expect(task).toMatchObject({
      kind: "open",
      status: "open",
      brief: DAILY_TASK_BRIEF,
      targetUrl: null,
      opensAt: T0,
      closesAt: new Date(T0.getTime() + DAY),
    });
    const [post] = await t.db
      .select()
      .from(dailyPosts)
      .where(eq(dailyPosts.contributionId, r.body.contribution_id));
    expect(post).toMatchObject({ keyId: "organic-test", xPostId: req.x_post_id, response: r.body });
    const snapshots = await t.db
      .select()
      .from(dailyPostReach)
      .where(eq(dailyPostReach.dailyPostId, post?.id ?? ""));
    expect(snapshots).toMatchObject([{ impressions: 40n, beforeScore: true }]);
  });

  it("answers a replay with the first answer and queues nothing; another body is a conflict", async () => {
    const s = await lane();
    const req = request(HOUR);
    const first = admitted(await s.admit(req, HOUR + MIN));
    // Days later the same request still gets the first answer, not post_too_old.
    const again = admitted(await s.admit(req, 3 * DAY));
    expect(again.body).toEqual(first.body);
    expect(again.intake).toBeNull();
    expect(await s.admit({ ...req, text: `${req.text} edited` }, HOUR + 2 * MIN)).toEqual({
      status: 409,
      error: "idempotency_conflict",
    });
  });

  it("queues the copy check without priority: an admitted post is never due at once", async () => {
    const s = await lane();
    const queued: number[] = [];
    for (const at of [HOUR, WEEK - 2 * HOUR - MIN]) {
      const req = request(at - MIN);
      admitted(
        await admitDailyPost(
          t.db,
          {
            communityId: s.community.id,
            keyId: "organic-test",
            request: req,
            requestHash: sha256Hex(canonicalJson(req)),
            queueCopyCheck: async (_tx, _job, priority) => {
              queued.push(priority);
              return "copy";
            },
          },
          { clock: clockAt(at) },
        ),
      );
    }
    // A day to wait, then a minute before the week's last two hours, when scores_after is the
    // start of those hours: never admission itself, which those hours refuse (week_closing).
    expect(queued).toEqual([0, 0]);
  });

  it("refuses what the request itself contradicts", async () => {
    const s = await lane();
    const at = 2 * HOUR;
    const base = request(HOUR);
    const refuse = async (req: DailyPostRequest, atMs: number, status: number, error: string) =>
      expect(await s.admit(req, atMs)).toEqual({ status, error });
    await refuse(
      { ...base, text: "Tested the claim page tonight. Filed it." },
      at,
      400,
      "no_ticker",
    );
    await refuse({ ...base, text: "Day 3 on $MYCELIUM: tested it." }, at, 400, "no_ticker");
    await refuse(
      { ...base, posted_at: new Date(T0.getTime() + HOUR + 6 * MIN).toISOString() },
      at,
      400,
      "posted_at_mismatch",
    );
    await refuse(base, HOUR + DAY + MIN, 400, "post_too_old");
    await refuse(request(3 * HOUR), HOUR, 400, "post_too_old");
    await refuse({ ...base, local_date: "2026-10-03" }, at, 400, "local_date_mismatch");
    // Longer than the copy rule compares whole once normalized (U+FB00 folds to "ff"), though
    // within the request's 4,000 characters.
    const long = { ...base, text: `$MYCEL ${"\uFB00".repeat(2_100)}` };
    expect(long.text.length).toBeLessThanOrEqual(4_000);
    await refuse(long, at, 400, "bad_request");
    expect(
      await t.db
        .select({ id: dailyPosts.id })
        .from(dailyPosts)
        .where(eq(dailyPosts.xPostId, base.x_post_id)),
    ).toEqual([]);
    // The member's own day may be the UTC day before or after.
    admitted(await s.admit({ ...request(HOUR), local_date: "2026-09-30" }, at));
    admitted(await s.admit({ ...request(HOUR), local_date: "2026-10-02" }, at));
  });

  it("refuses a week whose pinned rules do not take daily posts, and nothing is written", async () => {
    const s = await lane(buildRewardConfigPayload(plainRubric, { copy: true }));
    const req = request(HOUR);
    expect(await s.admit(req, 2 * HOUR)).toEqual({ status: 403, error: "daily_posts_not_enabled" });
    expect(
      await t.db
        .select()
        .from(organicMembers)
        .where(eq(organicMembers.organicUserId, req.organic_user_id)),
    ).toEqual([]);
    expect(await t.db.select().from(tasks).where(eq(tasks.communityId, s.community.id))).toEqual(
      [],
    );
  });

  it("refuses while intake is paused and before the first week opens", async () => {
    const s = await lane();
    await setRewardIntakePaused(
      t.db,
      { communityId: s.community.id, paused: true },
      { clock: clockAt(HOUR) },
    );
    expect(await s.admit(request(HOUR), 2 * HOUR)).toEqual({ status: 403, error: "intake_paused" });
    const early = await lane();
    expect(await early.admit(request(-2 * HOUR), -HOUR)).toEqual({
      status: 403,
      error: "not_open",
    });
  });

  it("keeps one X account to one member, one post per member and day, and a post once", async () => {
    const s = await lane();
    const first = request(HOUR);
    admitted(await s.admit(first, 2 * HOUR));
    // Another Organic user with the same X account; the refusal leaves no member behind.
    const stranger = randomUUID();
    expect(
      await s.admit(
        request(HOUR, { x_author_id: first.x_author_id, organic_user_id: stranger }),
        2 * HOUR,
      ),
    ).toEqual({ status: 409, error: "x_account_taken" });
    expect(
      await t.db.select().from(organicMembers).where(eq(organicMembers.organicUserId, stranger)),
    ).toEqual([]);
    // The same member's second post of the same local day.
    expect(
      await s.admit(
        request(90 * MIN, {
          organic_user_id: first.organic_user_id,
          x_author_id: first.x_author_id,
          local_date: first.local_date,
        }),
        2 * HOUR,
      ),
    ).toEqual({ status: 409, error: "daily_limit" });
    // The same X post under a new key, from another member.
    expect(
      await s.admit(
        request(HOUR, { x_post_id: first.x_post_id, posted_at: first.posted_at }),
        2 * HOUR,
      ),
    ).toEqual({ status: 409, error: "duplicate_post" });
    // The next day is a new day for the same member.
    admitted(
      await s.admit(
        request(DAY + HOUR, {
          organic_user_id: first.organic_user_id,
          x_author_id: first.x_author_id,
        }),
        DAY + 2 * HOUR,
      ),
    );
  });

  // Organic checks the account's age; Hyphae repeats what the id shows.
  it("refuses an X account under 30 days old by its id, and writes nothing", async () => {
    const s = await lane();
    // A snowflake user id carries its creation time, as a status id does.
    const accountAt = (ms: number) =>
      ((BigInt(T0.getTime() + ms) - 1_288_834_974_657n) << 22n).toString();
    const young = request(HOUR, { x_author_id: accountAt(HOUR - 29 * DAY) });
    expect(await s.admit(young, 2 * HOUR)).toEqual({ status: 400, error: "x_account_too_new" });
    expect(
      await t.db
        .select()
        .from(organicMembers)
        .where(eq(organicMembers.organicUserId, young.organic_user_id)),
    ).toEqual([]);
    // An id made after the post, or one whose clock runs past any real account.
    for (const x_author_id of [accountAt(2 * HOUR), "9".repeat(25)]) {
      expect(await s.admit(request(HOUR, { x_author_id }), 2 * HOUR)).toEqual({
        status: 400,
        error: "x_account_too_new",
      });
    }
    // Thirty days to the millisecond is old enough; so is an old sequential id, which reads 2010.
    admitted(await s.admit(request(HOUR, { x_author_id: accountAt(HOUR - 30 * DAY) }), 2 * HOUR));
    admitted(await s.admit(request(HOUR, { x_author_id: "783214" }), 2 * HOUR));
  });

  // A reward week of 168 hours touches eight local days for a member anywhere but UTC, so one
  // post a local day is up to eight; local dates may run a day either side of UTC, so the daily
  // limit alone would let a ninth through.
  it("admits one post per local day for a member at UTC-5, eight in a week, and no ninth", async () => {
    const s = await lane();
    const me = {
      organic_user_id: randomUUID(),
      x_author_id: "1690000000000000777",
      x_handle: "weekly",
    };
    // The week opens 2026-10-01T00:00Z, 19:00 on 09-30 in UTC-5: local 20:00 is 01:00Z next day.
    const localDay = (d: number) =>
      new Date(T0.getTime() + (d - 1) * DAY).toISOString().slice(0, 10);
    for (let d = 0; d < 7; d++) {
      const post = request(d * DAY + HOUR, { ...me, local_date: localDay(d) });
      admitted(await s.admit(post, d * DAY + HOUR + MIN));
    }
    // 10-07 local: 10:00 in UTC-5, before the week's last two hours.
    const last = request(6 * DAY + 15 * HOUR, { ...me, local_date: "2026-10-07" });
    expect(admitted(await s.admit(last, 6 * DAY + 15 * HOUR + MIN)).body.epoch_index).toBe(1);
    // A ninth under the next local date passes the daily limit, not the weekly one.
    const ninth = request(6 * DAY + 16 * HOUR, { ...me, local_date: "2026-10-08" });
    expect(await s.admit(ninth, 6 * DAY + 16 * HOUR + MIN)).toEqual({
      status: 409,
      error: "weekly_limit",
    });
    expect(
      await t.db
        .select({ id: dailyPosts.id })
        .from(dailyPosts)
        .where(eq(dailyPosts.xPostId, ninth.x_post_id)),
    ).toEqual([]);
    // Another member is not held by it, and the next week counts afresh.
    admitted(await s.admit(request(6 * DAY + 16 * HOUR), 6 * DAY + 16 * HOUR + MIN));
    const next = admitted(
      await s.admit(request(WEEK + HOUR, { ...me, local_date: "2026-10-08" }), WEEK + 2 * HOUR),
    );
    expect(next.body.epoch_index).toBe(2);
  });

  it("admits an X post once whatever the route: a Telegram submission first wins", async () => {
    const s = await lane();
    const req = request(HOUR);
    const viaTelegram = await admitContribution(
      t.db,
      {
        communityId: s.community.id,
        memberId: s.member.id,
        contribution: {
          kind: "post",
          url: `https://x.com/${req.x_handle}/status/${req.x_post_id}`,
          text: req.text,
          oembed: null,
          telegramMessageId: 77,
        },
        artifactKey: `x:status:${req.x_post_id}`,
        idempotencyKey: `tg:-1:${req.x_post_id}`,
        capture: { source: "x_oembed", capturedAt: T0.toISOString(), limitations: [] },
      },
      { clock: clockAt(90 * MIN) },
    );
    expect(viaTelegram.status).toBe("admitted");
    expect(await s.admit(req, 2 * HOUR)).toEqual({ status: 409, error: "duplicate_post" });
    expect(
      await t.db.select().from(dailyPosts).where(eq(dailyPosts.xPostId, req.x_post_id)),
    ).toEqual([]);
    // Refused before anything was written: no member, no day task.
    expect(
      await t.db
        .select()
        .from(organicMembers)
        .where(eq(organicMembers.organicUserId, req.organic_user_id)),
    ).toEqual([]);
    expect(await t.db.select().from(tasks).where(eq(tasks.communityId, s.community.id))).toEqual(
      [],
    );
  });

  it("refuses an X post the legacy Telegram lane already took, before the first week", async () => {
    const s = await lane();
    const req = request(HOUR);
    const other = request(HOUR);
    // The legacy lane stores a contribution with no reward intake (member-journey/submissions.ts).
    const legacy = (url: string) =>
      t.db.insert(contributions).values({
        communityId: s.community.id,
        memberId: s.member.id,
        kind: "quote",
        url,
        text: "quoted before the reward weeks began",
        telegramMessageId: 5,
        submittedAt: T0,
      });
    await legacy(`https://x.com/someone_else/status/${req.x_post_id}`);
    // Another post whose id merely starts with this one's id is not the same post.
    await legacy(`https://x.com/a/status/${other.x_post_id}9`);
    expect(await s.admit(req, 2 * HOUR)).toEqual({ status: 409, error: "duplicate_post" });
    expect(
      await t.db.select().from(dailyPosts).where(eq(dailyPosts.xPostId, req.x_post_id)),
    ).toEqual([]);
    expect((await s.admit(other, 2 * HOUR)).status).toBe(201);
  });

  it("uses one open task per UTC day, created by that day's first post", async () => {
    const s = await lane();
    const a = admitted(await s.admit(request(HOUR), 2 * HOUR));
    const b = admitted(await s.admit(request(3 * HOUR), 4 * HOUR));
    const c = admitted(await s.admit(request(DAY + HOUR), DAY + 2 * HOUR));
    expect(b.body.task_id).toBe(a.body.task_id);
    expect(c.body.task_id).not.toBe(a.body.task_id);
    const open = await t.db
      .select({ opensAt: tasks.opensAt })
      .from(tasks)
      .where(eq(tasks.communityId, s.community.id))
      .orderBy(asc(tasks.opensAt));
    expect(open).toEqual([{ opensAt: T0 }, { opensAt: new Date(T0.getTime() + DAY) }]);
  });

  it("scores a post admitted late in the week two hours before the close", async () => {
    const s = await lane();
    const r = admitted(await s.admit(request(WEEK - 10 * HOUR), WEEK - 10 * HOUR + MIN));
    expect(r.body.scores_after).toBe(usOf(new Date(T0.getTime() + WEEK - 2 * HOUR)));
  });

  // A post admitted in the week's last two hours would be scored at once with almost no views.
  // Hyphae refuses it and writes nothing; Organic sends the same request again once the week has
  // turned, and it is admitted into the new week with a full day for its reach.
  it("refuses the week's last two hours with week_closing, then admits the same request in the next week", async () => {
    const s = await lane();
    const req = request(WEEK - 2 * HOUR);
    const counts = async () => ({
      posts: (
        await t.db
          .select({ id: dailyPosts.id })
          .from(dailyPosts)
          .where(eq(dailyPosts.communityId, s.community.id))
      ).length,
      members: (
        await t.db
          .select({ id: organicMembers.id })
          .from(organicMembers)
          .where(eq(organicMembers.communityId, s.community.id))
      ).length,
      tasks: (
        await t.db.select({ id: tasks.id }).from(tasks).where(eq(tasks.communityId, s.community.id))
      ).length,
    });
    for (const at of [WEEK - 2 * HOUR, WEEK - 2 * HOUR + MIN, WEEK - MIN]) {
      expect(await s.admit(req, at)).toEqual({ status: 409, error: "week_closing" });
    }
    expect(await counts()).toEqual({ posts: 0, members: 0, tasks: 0 });
    // A minute before those hours is still this week's.
    const before = admitted(
      await s.admit(request(WEEK - 2 * HOUR - 2 * MIN), WEEK - 2 * HOUR - MIN),
    );
    expect(before.body.epoch_index).toBe(1);
    // The same request after the turn, inside the post's 24 hours: the next week, a full day.
    const again = admitted(await s.admit(req, WEEK + 5 * MIN));
    expect(again.body).toMatchObject({
      epoch_index: 2,
      scores_after: usOf(new Date(T0.getTime() + WEEK + 5 * MIN + DAY)),
    });
  });
});

describe("scoring a daily post", () => {
  it("waits for the reach window, then scores with no timing decay and the reach bonus", async () => {
    const s = await lane();
    const r = admitted(await s.admit(request(HOUR), HOUR + MIN));
    const id = r.body.contribution_id;
    expect(await s.reach(id, 5 * HOUR, 300, 5 * HOUR)).toMatchObject({
      status: 200,
      body: { state: "pending", before_score: true },
    });
    // The latest measured_at counts, not the latest received (both arrived in time).
    expect((await s.reach(id, 20 * HOUR, 1250, 20 * HOUR)).status).toBe(200);
    expect((await s.reach(id, 20 * HOUR + 2 * MIN, 900, 20 * HOUR - 2 * MIN)).status).toBe(200);

    const m = model(82);
    // The job comes back when the window ends (jobs/reward-jobs.ts evaluateReward).
    expect(await s.evaluate(id, 2 * HOUR, m)).toEqual({
      status: "not_ready",
      reason: "waiting_for_reach",
      retryAt: new Date(T0.getTime() + HOUR + MIN + DAY),
    });
    expect(m.prompts).toHaveLength(0);
    const scored = await s.evaluate(id, HOUR + MIN + DAY, m);
    expect(scored.status).toBe("completed");
    expect(m.prompts).toHaveLength(1);
    // No task block: the post is judged on its own (reward-eval/4).
    expect(m.prompts[0]?.user).not.toContain("<task");
    expect(m.prompts[0]?.user).toContain('<content kind="post"');
    const [decision] = await t.db
      .select()
      .from(rewardDecisions)
      .where(eq(rewardDecisions.contributionId, id));
    expect(decision).toMatchObject({
      rawQuality: 82,
      creditedQuality: 82,
      timingBps: 10_000,
      multiplierBps: 20_388,
      pointUnits: 82n * 10_000n * 20_388n,
      effort: "not_nominated",
    });
    expect(decision?.explanation).toMatch(/Reach: 1,250 views .*: x2\.0388\.$/);

    // A snapshot after the score is kept and shown, and changes nothing.
    expect(await s.reach(id, 2 * DAY, 50_000, 2 * DAY)).toMatchObject({
      status: 200,
      body: { state: "scored", before_score: false },
    });
    const view = await s.status(id, 2 * DAY + MIN);
    expect(DailyPostStatusSchema.parse(view)).toEqual(view);
    expect(view).toMatchObject({
      state: "scored",
      reach: { impressions: 50_000 },
      score: {
        raw_quality: 82,
        credited_quality: 82,
        reach: { impressions: 1250, measured_at: usOf(new Date(T0.getTime() + 20 * HOUR)) },
        reach_bps: 20_388,
        point_units: "16718160000",
        points: "167.1816",
        counts_this_week: true,
      },
    });
  });

  it("commits its evidence and serves its public contribution page (Organic's capture source)", async () => {
    const s = await lane();
    const r = admitted(await s.admit(request(HOUR), HOUR + MIN));
    const id = r.body.contribution_id;
    await s.evaluate(id, HOUR + MIN + DAY, model(80));
    const [intake] = await t.db
      .select({ epochId: rewardIntakes.epochId })
      .from(rewardIntakes)
      .where(eq(rewardIntakes.contributionId, id));
    const committed = await epochCommitments(t.db, intake?.epochId as string);
    expect(committed.evidence.get(id)?.payload.capture.source).toBe("organic_x_api");
    const page = await readContribution(t.db, id, new Date(T0.getTime() + 2 * DAY));
    expect(ReadApiV1.contribution.parse(page)).toEqual(page);
    expect(page?.capture.source).toBe("organic_x_api");
    expect(page).not.toHaveProperty("withdrawn");
    expect(page?.text).not.toBe("");
  });

  it("counts only views measured in the post's first day, whenever it was admitted", async () => {
    const s = await lane();
    // Posted at hour 1, admitted at hour 21: scored a day later, at hour 45.
    const late = admitted(await s.admit(request(HOUR), 21 * HOUR));
    const id = late.body.contribution_id;
    expect((await s.reach(id, 22 * HOUR, 900, 22 * HOUR - 2 * MIN)).status).toBe(200);
    expect((await s.reach(id, 31 * HOUR, 50_000, 31 * HOUR)).status).toBe(200);
    await s.evaluate(id, 46 * HOUR, model(80));
    const view = await s.status(id, 47 * HOUR);
    expect(view?.score).toMatchObject({
      reach: { impressions: 900, measured_at: usOf(new Date(T0.getTime() + 22 * HOUR - 2 * MIN)) },
      reach_bps: 20_000,
    });
    // The later count is still shown as the newest snapshot.
    expect(view?.reach).toMatchObject({ impressions: 50_000 });

    const only = admitted(await s.admit(request(2 * HOUR), 22 * HOUR));
    expect(
      (await s.reach(only.body.contribution_id, 27 * HOUR + MIN, 50_000, 27 * HOUR)).status,
    ).toBe(200);
    await s.evaluate(only.body.contribution_id, 47 * HOUR, model(80));
    expect((await s.status(only.body.contribution_id, 48 * HOUR))?.score).toMatchObject({
      reach: null,
      reach_bps: 10_000,
    });
  });

  // measured_at is Organic's word; when Hyphae received it is not.
  it("counts a reach snapshot only if it arrived within five minutes of its measured_at", async () => {
    const s = await lane();
    // The admission's own snapshot was read ten minutes before it arrived: kept, never counted.
    const req = request(HOUR, {
      reach: {
        impressions: 9_900,
        likes: 0,
        reposts: 0,
        replies: 0,
        measured_at: new Date(T0.getTime() + HOUR + 5 * MIN).toISOString(),
      },
    });
    const id = admitted(await s.admit(req, HOUR + 15 * MIN)).body.contribution_id;
    // Measured at hour 10 and received five minutes later: in time.
    expect((await s.reach(id, 10 * HOUR + 5 * MIN, 900, 10 * HOUR)).status).toBe(200);
    // Labelled hour 23 but received six minutes later: kept and shown, never counted.
    expect(await s.reach(id, 23 * HOUR + 6 * MIN, 50_000, 23 * HOUR)).toMatchObject({
      status: 200,
      body: { state: "pending", before_score: true },
    });
    await s.evaluate(id, HOUR + 15 * MIN + DAY, model(80));
    const view = await s.status(id, 2 * DAY);
    expect(view?.score).toMatchObject({
      reach: { impressions: 900, measured_at: usOf(new Date(T0.getTime() + 10 * HOUR)) },
      reach_bps: 20_000,
    });
    expect(view?.reach).toMatchObject({ impressions: 50_000 });
  });

  it("gives no bonus and no penalty without a snapshot", async () => {
    const s = await lane();
    const r = admitted(await s.admit(request(HOUR), HOUR + MIN));
    await s.evaluate(r.body.contribution_id, HOUR + MIN + DAY, model(75));
    const view = await s.status(r.body.contribution_id, 2 * DAY);
    expect(view?.score).toMatchObject({
      reach: null,
      reach_bps: 10_000,
      point_units: (75n * 10_000n * 10_000n).toString(),
    });
    expect(view?.score?.explanation).toMatch(/no view count before the score, so no reach bonus/);
  });

  it("scores price hype to zero whatever its reach", async () => {
    const s = await lane();
    const r = admitted(await s.admit(request(HOUR), HOUR + MIN));
    await s.reach(r.body.contribution_id, 2 * HOUR, 100_000, 2 * HOUR);
    await s.evaluate(r.body.contribution_id, HOUR + MIN + DAY, model(70, ["guideline_breach"]));
    const view = await s.status(r.body.contribution_id, 2 * DAY);
    expect(view?.score).toMatchObject({ credited_quality: 0, reach_bps: 30_000, points: "0" });
  });

  it("zeroes a copy of an earlier daily post that earned (the copy rule)", async () => {
    const s = await lane();
    const text = "Day 9 on $MYCEL: rewrote the claim guide in Portuguese and two people used it.";
    const first = admitted(await s.admit(request(HOUR, { text }), HOUR + MIN));
    const copy = admitted(await s.admit(request(2 * HOUR, { text }), 2 * HOUR + MIN));
    await s.evaluate(first.body.contribution_id, HOUR + MIN + DAY, model(80));
    await s.evaluate(copy.body.contribution_id, 2 * HOUR + MIN + DAY, model(80));
    expect((await s.status(first.body.contribution_id, 2 * DAY))?.score?.points).toBe("80");
    const copied = await s.status(copy.body.contribution_id, 2 * DAY);
    expect(copied?.score).toMatchObject({ points: "0", flags: expect.arrayContaining(["spam"]) });
    expect(copied?.score?.explanation).toMatch(/^Correction: Copy:/);
  });

  it("zeroes a daily post that repeats an earning daily post of an earlier week", async () => {
    const s = await lane();
    const text =
      "Day 3 on $MYCEL: translated the claim guide into Spanish and two members used it.";
    const me = {
      organic_user_id: randomUUID(),
      x_author_id: "1690000000000000999",
      x_handle: "me",
    };
    const first = admitted(await s.admit(request(HOUR, { ...me, text }), HOUR + MIN));
    await s.evaluate(first.body.contribution_id, HOUR + MIN + DAY, model(80));
    const [epoch1] = await t.db
      .select({ id: rewardIntakes.epochId })
      .from(rewardIntakes)
      .where(eq(rewardIntakes.contributionId, first.body.contribution_id));
    await closeEpoch(
      t.db,
      { communityId: s.community.id, epochId: epoch1?.id as string },
      { clock: clockAt(WEEK) },
    );

    // Week 2: the same text again from the same member, near-same text from another member, and
    // a post of its own.
    const again = admitted(await s.admit(request(WEEK + HOUR, { ...me, text }), WEEK + HOUR + MIN));
    const near = admitted(
      await s.admit(request(WEEK + 2 * HOUR, { text: `${text}!` }), WEEK + 2 * HOUR + MIN),
    );
    const own = admitted(await s.admit(request(WEEK + 3 * HOUR), WEEK + 3 * HOUR + MIN));
    expect(again.body.epoch_index).toBe(2);
    for (const [r, at] of [
      [again, WEEK + HOUR + MIN + DAY],
      [near, WEEK + 2 * HOUR + MIN + DAY],
      [own, WEEK + 3 * HOUR + MIN + DAY],
    ] as const) {
      expect((await s.evaluate(r.body.contribution_id, at, model(80))).status).toBe("completed");
    }
    const at = WEEK + 2 * DAY;
    for (const copy of [again, near]) {
      const view = await s.status(copy.body.contribution_id, at);
      expect(view?.score).toMatchObject({ points: "0", flags: expect.arrayContaining(["spam"]) });
      expect(view?.score?.explanation).toMatch(/^Correction: Copy: .* an earlier week/);
    }
    expect((await s.status(own.body.contribution_id, at))?.score?.points).toBe("80");
    // The week-1 original keeps its points.
    expect((await s.status(first.body.contribution_id, at))?.score?.points).toBe("80");
    // Each week-2 post was compared once and the answer stored: earlier weeks never change.
    const stored = await t.db
      .select({
        contributionId: dailyPosts.contributionId,
        copyOf: dailyPosts.earlierCopyOf,
        checkedAt: dailyPosts.earlierCopyCheckedAt,
      })
      .from(dailyPosts)
      .where(eq(dailyPosts.communityId, s.community.id));
    const byId = new Map(stored.map((r) => [r.contributionId, r]));
    for (const copy of [again, near]) {
      expect(byId.get(copy.body.contribution_id)?.copyOf).toBe(first.body.contribution_id);
      expect(byId.get(copy.body.contribution_id)?.checkedAt).toBeInstanceOf(Date);
    }
    expect(byId.get(own.body.contribution_id)).toMatchObject({ copyOf: null });
    expect(byId.get(own.body.contribution_id)?.checkedAt).toBeInstanceOf(Date);
    // Week 1 had no earlier week, so nothing it repeats.
    expect(byId.get(first.body.contribution_id)).toMatchObject({ copyOf: null });
  });

  // The rubric zeroes a copy of any other post, not only of a daily post.
  it("zeroes a daily post that repeats an earning raid reply of an earlier week", async () => {
    const s = await lane();
    const text = "Day 6 on $MYCEL: mapped every step of the claim flow and posted the gaps I hit.";
    const weakText =
      "Day 7 on $MYCEL: read the docs again and liked the new claim page layout a lot.";
    const legacyText =
      "Day 8 on $MYCEL: ran the vote page on a slow phone and timed each screen load.";
    const task = await seedTask(t.db, s.community.id, new Date(T0.getTime() + 30 * MIN));
    const reply = async (body: string, kind: "reply" | "quote", atMs: number) => {
      const r = await admitContribution(
        t.db,
        {
          communityId: s.community.id,
          memberId: s.member.id,
          taskId: task.id,
          contribution: {
            kind,
            url: `https://x.com/m/status/${xIdAt(atMs)}`,
            text: body,
            oembed: null,
            telegramMessageId: atMs,
          },
          artifactKey: `x:status:reply-${randomUUID()}`,
          idempotencyKey: `tg:-1:${randomUUID()}`,
          capture: { source: "x_oembed", capturedAt: T0.toISOString(), limitations: [] },
        },
        { clock: clockAt(atMs) },
      );
      if (r.status !== "admitted") throw new Error(r.status);
      return r.intake.contributionId;
    };
    // Week 1: a raid reply that earned, and a quote scored under the floor (it earned nothing).
    const earned = await reply(text, "reply", HOUR);
    expect((await s.evaluate(earned, HOUR + MIN, model(80))).status).toBe("completed");
    const weak = await reply(weakText, "quote", 2 * HOUR);
    expect((await s.evaluate(weak, 2 * HOUR + MIN, model(40))).status).toBe("completed");
    // And the legacy lane's post, which no reward week ever scored.
    await t.db.insert(contributions).values({
      communityId: s.community.id,
      memberId: s.member.id,
      kind: "post",
      text: legacyText,
      telegramMessageId: 9,
      submittedAt: new Date(T0.getTime() + 3 * HOUR),
    });
    const [epoch1] = await t.db
      .select({ id: rewardIntakes.epochId })
      .from(rewardIntakes)
      .where(eq(rewardIntakes.contributionId, earned));
    await closeEpoch(
      t.db,
      { communityId: s.community.id, epochId: epoch1?.id as string },
      { clock: clockAt(WEEK) },
    );

    // Week 2: a daily post repeating each.
    const posts = [];
    for (const [i, body] of [text, weakText, legacyText].entries()) {
      const at = WEEK + (i + 1) * HOUR;
      posts.push(admitted(await s.admit(request(at, { text: body }), at + MIN)).body);
    }
    const copyOf = async (contributionId: string) =>
      (
        await t.db
          .select({ copyOf: dailyPosts.earlierCopyOf })
          .from(dailyPosts)
          .where(eq(dailyPosts.contributionId, contributionId))
      )[0]?.copyOf;
    expect(await copyOf(posts[0]?.contribution_id as string)).toBe(earned);
    expect(await copyOf(posts[1]?.contribution_id as string)).toBeNull();
    expect(await copyOf(posts[2]?.contribution_id as string)).toBeNull();
    for (const [i, post] of posts.entries()) {
      await s.evaluate(post.contribution_id, WEEK + (i + 1) * HOUR + MIN + DAY, model(80));
    }
    const at = WEEK + 2 * DAY;
    const copied = await s.status(posts[0]?.contribution_id as string, at);
    expect(copied?.score).toMatchObject({ points: "0", flags: expect.arrayContaining(["spam"]) });
    expect(copied?.score?.explanation).toMatch(/^Correction: Copy: .* a post of an earlier week/);
    expect((await s.status(posts[1]?.contribution_id as string, at))?.score?.points).toBe("80");
    expect((await s.status(posts[2]?.contribution_id as string, at))?.score?.points).toBe("80");
  });

  // The earlier post's latest revision that counted toward its week decides: a correction inside
  // that week can take its points away, one after the close cannot.
  it("reads an earlier post's latest revision that counted toward its week", async () => {
    const s = await lane();
    const texts = [
      "Day 4 on $MYCEL: wrote a short guide to the vote page and pinned it for new members.",
      "Day 5 on $MYCEL: checked every link in the launch thread and reported two dead ones.",
    ] as const;
    const week1: string[] = [];
    for (const [i, text] of texts.entries()) {
      const r = admitted(await s.admit(request((i + 1) * HOUR, { text }), (i + 1) * HOUR + MIN));
      await s.evaluate(r.body.contribution_id, (i + 1) * HOUR + MIN + DAY, model(80));
      week1.push(r.body.contribution_id);
    }
    const zero = async (contributionId: string, atMs: number) => {
      const r = await appendCorrection(
        t.db,
        {
          communityId: s.community.id,
          contributionId,
          expectedRevision: 1,
          changes: { rawQuality: 0 },
          reason: "Not the member's own work.",
          evidenceRefs: [`contribution:${contributionId}`],
          actor: "operator",
          idempotencyKey: randomUUID(),
        },
        { clock: clockAt(atMs) },
      );
      if (r.status !== "appended") throw new Error(r.status);
      expect(r.decision.pointUnits).toBe(0n);
      return r.decision.affectsAllocation;
    };
    // The first loses its points inside week 1; the second only after week 1 closed.
    expect(await zero(week1[0] as string, 3 * DAY)).toBe(true);
    const [epoch1] = await t.db
      .select({ id: rewardIntakes.epochId })
      .from(rewardIntakes)
      .where(eq(rewardIntakes.contributionId, week1[0] as string));
    await closeEpoch(
      t.db,
      { communityId: s.community.id, epochId: epoch1?.id as string },
      { clock: clockAt(WEEK) },
    );
    expect(await zero(week1[1] as string, WEEK + MIN)).toBe(false);

    const copies = [];
    for (const [i, text] of texts.entries()) {
      const at = WEEK + (i + 1) * HOUR;
      const r = admitted(await s.admit(request(at, { text }), at + MIN, { check: false }));
      expect(await s.copyCheck(r.body.contribution_id, at + 2 * MIN)).toEqual(["stored"]);
      copies.push(r.body.contribution_id);
    }
    const copyOf = async (contributionId: string) =>
      (
        await t.db
          .select({ copyOf: dailyPosts.earlierCopyOf })
          .from(dailyPosts)
          .where(eq(dailyPosts.contributionId, contributionId))
      )[0]?.copyOf;
    expect(await copyOf(copies[0] as string)).toBeNull();
    expect(await copyOf(copies[1] as string)).toBe(week1[1]);
  });

  it("zeroes long near-copies past the core's 2,000-character edit limit, in a week and across weeks", async () => {
    const s = await lane();
    const body = "abcdefghijklmnopqrstuvwxyz".repeat(120).slice(0, 3_000);
    const text = `$MYCEL notes: ${body}`;
    // One character in 25 dropped: 4% apart, so a copy at 95%.
    const edited = `$MYCEL notes: ${[...body].filter((_, i) => i % 25 !== 0).join("")}`;
    const first = admitted(await s.admit(request(HOUR, { text }), HOUR + MIN));
    const near = admitted(await s.admit(request(2 * HOUR, { text: edited }), 2 * HOUR + MIN));
    await s.evaluate(first.body.contribution_id, HOUR + MIN + DAY, model(80));
    await s.evaluate(near.body.contribution_id, 2 * HOUR + MIN + DAY, model(80));
    expect((await s.status(near.body.contribution_id, 2 * DAY))?.score).toMatchObject({
      points: "0",
      explanation: expect.stringMatching(/^Correction: Copy: .* this epoch/),
    });
    expect((await s.status(first.body.contribution_id, 2 * DAY))?.score?.points).toBe("80");

    const [epoch1] = await t.db
      .select({ id: rewardIntakes.epochId })
      .from(rewardIntakes)
      .where(eq(rewardIntakes.contributionId, first.body.contribution_id));
    await closeEpoch(
      t.db,
      { communityId: s.community.id, epochId: epoch1?.id as string },
      { clock: clockAt(WEEK) },
    );
    const later = admitted(
      await s.admit(request(WEEK + HOUR, { text: edited }), WEEK + HOUR + MIN),
    );
    const [row] = await t.db
      .select({ copyOf: dailyPosts.earlierCopyOf })
      .from(dailyPosts)
      .where(eq(dailyPosts.contributionId, later.body.contribution_id));
    expect(row?.copyOf).toBe(first.body.contribution_id);
  });

  it("reports a post the week closed on before its score as unscored", async () => {
    const s = await lane();
    const r = admitted(await s.admit(request(WEEK - 3 * HOUR), WEEK - 3 * HOUR + MIN));
    expect((await s.status(r.body.contribution_id, WEEK - MIN))?.state).toBe("pending");
    const after = await s.status(r.body.contribution_id, WEEK + MIN);
    expect(after).toMatchObject({ state: "unscored", score: null, epoch_index: 1 });
  });

  it("finds the earliest earning original in any page of the earlier weeks", async () => {
    const s = await lane();
    const texts = [
      "Day 1 on $MYCEL: wrote the onboarding FAQ in French and posted it in the group chat.",
      "Day 2 on $MYCEL: tested the claim flow on Android, the confirm button sits off screen.",
      "Day 3 on $MYCEL: compared the fee router with two other launchpads and shared notes.",
    ];
    const week1 = [];
    for (const [i, text] of texts.entries()) {
      const r = admitted(await s.admit(request((i + 1) * HOUR, { text }), (i + 1) * HOUR + MIN));
      await s.evaluate(r.body.contribution_id, (i + 1) * HOUR + MIN + DAY, model(80));
      week1.push(r.body.contribution_id);
    }
    const [epoch1] = await t.db
      .select({ id: rewardIntakes.epochId })
      .from(rewardIntakes)
      .where(eq(rewardIntakes.contributionId, week1[0] as string));
    await closeEpoch(
      t.db,
      { communityId: s.community.id, epochId: epoch1?.id as string },
      { clock: clockAt(WEEK) },
    );
    const copy = admitted(
      await s.admit(request(WEEK + HOUR, { text: texts[2] as string }), WEEK + HOUR + MIN, {
        check: false,
      }),
    );
    // One row a page and one page a job: the original is on the third, read by the third job,
    // each part handing on the rest and resuming from the stored progress.
    expect(
      await s.copyCheck(copy.body.contribution_id, WEEK + HOUR + 2 * MIN, {
        pageSize: 1,
        pagesPerJob: 1,
      }),
    ).toEqual(["continued", "continued", "stored"]);
    // Not yet due to be scored: no priority.
    expect(s.handedOn.map((h) => h.priority)).toEqual([0, 0]);
    const [row] = await t.db
      .select({ copyOf: dailyPosts.earlierCopyOf, scannedTo: dailyPosts.earlierCopyScannedTo })
      .from(dailyPosts)
      .where(eq(dailyPosts.contributionId, copy.body.contribution_id));
    expect(row).toEqual({ copyOf: week1[2], scannedTo: week1[1] });
    await s.evaluate(copy.body.contribution_id, WEEK + HOUR + MIN + DAY, model(80));
    expect((await s.status(copy.body.contribution_id, WEEK + 2 * DAY))?.score?.points).toBe("0");
  });

  it("bounds each part by posts walked, not by posts that could be copies", async () => {
    const s = await lane();
    // Week 1: three earning posts, none of a length that could make the week-2 post their copy.
    for (const [i, extra] of ["", " ".padEnd(60, "x"), " ".padEnd(120, "y")].entries()) {
      const text = `Week one, day ${i} on $MYCEL: ran the claim flow on a phone.${extra}`;
      const r = admitted(await s.admit(request((i + 1) * HOUR, { text }), (i + 1) * HOUR + MIN));
      await s.evaluate(r.body.contribution_id, (i + 1) * HOUR + MIN + DAY, model(80));
    }
    const [epoch1] = await t.db
      .select({ id: epochs.id })
      .from(epochs)
      .where(eq(epochs.communityId, s.community.id))
      .orderBy(asc(epochs.opensAt))
      .limit(1);
    await closeEpoch(
      t.db,
      { communityId: s.community.id, epochId: epoch1?.id as string },
      { clock: clockAt(WEEK) },
    );
    const post = admitted(
      await s.admit(
        request(WEEK + HOUR, {
          text: "A long write-up on $MYCEL: ".padEnd(400, "z"),
        }),
        WEEK + HOUR + MIN,
        { check: false },
      ),
    );
    // Two posts a part: the first part walks two and hands on, the second walks the last and
    // finds the end.
    expect(
      await s.copyCheck(post.body.contribution_id, WEEK + HOUR + 2 * MIN, {
        pageSize: 1,
        pagesPerJob: 2,
      }),
    ).toEqual(["continued", "stored"]);
  });

  it("stores the answer only together with the evaluation it queues, and stops when told to", async () => {
    const s = await lane();
    const r = admitted(await s.admit(request(HOUR), HOUR + MIN, { check: false }));
    const id = r.body.contribution_id;
    const checked = async () => {
      const [row] = await t.db
        .select({ checkedAt: dailyPosts.earlierCopyCheckedAt })
        .from(dailyPosts)
        .where(eq(dailyPosts.contributionId, id));
      return row?.checkedAt ?? null;
    };
    for (const failing of [
      async () => {
        throw new Error("queue down");
      },
      async () => null,
    ]) {
      await expect(s.copyCheck(id, 2 * HOUR, { sendEvaluationIn: failing })).rejects.toThrow();
      // Rolled back: the retry stores it and queues the evaluation.
      expect(await checked()).toBeNull();
    }
    // A job past its expiry stops before reading and leaves nothing behind.
    await expect(s.copyCheck(id, 2 * HOUR, { signal: AbortSignal.abort() })).rejects.toThrow();
    expect(await checked()).toBeNull();
    expect(await s.copyCheck(id, 2 * HOUR)).toEqual(["stored"]);
    expect(await checked()).toBeInstanceOf(Date);
    expect(s.sent.map((x) => x.job.target)).toEqual([{ contributionId: id }]);
  });

  it("never scans history for a post whose week has closed", async () => {
    const s = await lane();
    const r = admitted(await s.admit(request(HOUR), HOUR + MIN, { check: false }));
    expect(await s.copyCheck(r.body.contribution_id, WEEK + MIN)).toEqual(["skipped"]);
    const [row] = await t.db
      .select({ checkedAt: dailyPosts.earlierCopyCheckedAt })
      .from(dailyPosts)
      .where(eq(dailyPosts.contributionId, r.body.contribution_id));
    expect(row?.checkedAt).toBeNull();
  });

  it("queues a ready nomination, not its contribution, once the answer is stored, and it scores", async () => {
    const s = await lane();
    const r = admitted(await s.admit(request(HOUR), HOUR + MIN, { check: false }));
    const id = r.body.contribution_id;
    const [post] = await t.db
      .select({ memberId: dailyPosts.memberId })
      .from(dailyPosts)
      .where(eq(dailyPosts.contributionId, id));
    const nominated = await nominate(
      t.db,
      {
        communityId: s.community.id,
        memberId: post?.memberId as string,
        contributionId: id,
        idempotencyKey: randomUUID(),
      },
      { clock: clockAt(2 * HOUR) },
    );
    if (nominated.status !== "nominated") throw new Error(nominated.status);
    expect((await s.reach(id, 3 * HOUR, 5_000, 3 * HOUR - MIN)).status).toBe(200);
    const target = { nominationId: nominated.nomination.id };
    const after = HOUR + MIN + DAY;
    const both = {
      prompts: [] as Prompt[],
      call: async () => ({
        output: { ...quality(80), effort: effortMet },
        latencyMs: 5,
        costMicroUsd: 100,
      }),
    };
    const run = (atMs: number) =>
      runEvaluation(
        t.db,
        { communityId: s.community.id, target },
        { model: "test:fake", call: both.call, horizonMs: 5 * MIN, clock: clockAt(atMs) },
      );
    // The scoring job never reads history itself: it waits for the copy-check job.
    expect(await run(after)).toEqual({ status: "not_ready", reason: "waiting_for_copy_check" });
    await s.copyCheck(id, after + MIN);
    expect(s.sent).toEqual([
      {
        job: { communityId: s.community.id, target },
        startAfter: new Date(T0.getTime() + after),
      },
    ]);
    expect((await run(after + 2 * MIN)).status).toBe("completed");
    const [decision] = await t.db
      .select()
      .from(rewardDecisions)
      .where(eq(rewardDecisions.contributionId, id));
    expect(decision?.pointUnits).toBeGreaterThan(0n);
    // Effort and the reach bonus multiply; an operator's effort correction keeps the bonus.
    const reach = await dailyReach(
      t.db,
      { contributionId: id, capture: { source: "organic_x_api" } },
      rules,
    );
    expect(reach?.snapshot).not.toBeNull();
    expect(decision?.multiplierBps).toBe(withReach(dailyPayload.effort.multiplierBps, reach));
    const corrected = await appendCorrection(
      t.db,
      {
        communityId: s.community.id,
        contributionId: id,
        expectedRevision: decision?.revision as number,
        changes: { effort: "ineligible" },
        reason: "The steps cannot be checked.",
        evidenceRefs: [`contribution:${id}`],
        actor: "operator",
        idempotencyKey: randomUUID(),
      },
      { clock: clockAt(after + 3 * MIN) },
    );
    if (corrected.status !== "appended") throw new Error(corrected.status);
    expect(corrected.decision.multiplierBps).toBe(withReach(10_000, reach));
    expect(corrected.decision.multiplierBps).toBeGreaterThan(10_000);
  });

  it("is scored only once the copy-check job has stored its answer, and that job queues it", async () => {
    const s = await lane();
    const r = admitted(await s.admit(request(HOUR), HOUR + MIN, { check: false }));
    const id = r.body.contribution_id;
    const after = HOUR + MIN + DAY;
    expect(
      await beginDispatch(
        t.db,
        { communityId: s.community.id, target: { contributionId: id }, model: "m" },
        { clock: clockAt(after) },
      ),
    ).toEqual({ status: "not_ready", reason: "waiting_for_copy_check" });
    // The scoring job does not scan history in its place.
    expect(
      await runEvaluation(
        t.db,
        { communityId: s.community.id, target: { contributionId: id } },
        { model: "test:fake", call: model(80).call, horizonMs: 5 * MIN, clock: clockAt(after) },
      ),
    ).toEqual({ status: "not_ready", reason: "waiting_for_copy_check" });
    const read = async () => {
      const [row] = await t.db
        .select({ checkedAt: dailyPosts.earlierCopyCheckedAt, copyOf: dailyPosts.earlierCopyOf })
        .from(dailyPosts)
        .where(eq(dailyPosts.contributionId, id));
      return row;
    };
    expect((await read())?.checkedAt).toBeNull();
    await s.copyCheck(id, after + MIN);
    expect((await read())?.checkedAt).toBeInstanceOf(Date);
    expect((await read())?.copyOf).toBeNull();
    // At the post's scores_after, which has passed, so the evaluation runs at once.
    expect(s.sent).toEqual([
      {
        job: { communityId: s.community.id, target: { contributionId: id } },
        startAfter: new Date(T0.getTime() + after),
      },
    ]);
    // A second run finds the answer stored and queues nothing more.
    expect(await s.copyCheck(id, after + 2 * MIN)).toEqual(["skipped"]);
    expect(s.sent).toHaveLength(1);
    expect((await s.evaluate(id, after + 2 * MIN, model(80))).status).toBe("completed");
  });

  it("queues the evaluation at scores_after when the answer comes first, as it normally does", async () => {
    const s = await lane();
    const r = admitted(await s.admit(request(HOUR), HOUR + MIN));
    expect(s.sent).toEqual([
      {
        job: { communityId: s.community.id, target: { contributionId: r.body.contribution_id } },
        startAfter: new Date(T0.getTime() + HOUR + MIN + DAY),
      },
    ]);
  });

  it("leaves every other contribution exactly as before: no wait, no reach", async () => {
    const s = await lane();
    const intake = await s.admitOne();
    const begun = await beginDispatch(
      t.db,
      {
        communityId: s.community.id,
        target: { contributionId: intake.contributionId },
        model: "m",
      },
      { clock: clockAt(2 * MIN) },
    );
    expect(begun.status).toBe("begun");
  });
});

describe("strandedCopyChecks", () => {
  it("lists a daily post whose copy check is missing past the grace, while its week is open", async () => {
    const s = await lane();
    const lost = admitted(await s.admit(request(HOUR), HOUR + MIN, { check: false }));
    admitted(await s.admit(request(HOUR), HOUR + MIN));
    const fresh = admitted(await s.admit(request(2 * HOUR), 2 * HOUR, { check: false }));
    const stranded = async (ms: number) =>
      (
        await strandedCopyChecks(t.db, {
          now: new Date(T0.getTime() + ms),
          graceMs: 10 * MIN,
        })
      )
        .filter((j) => j.job.communityId === s.community.id)
        .map((j) => j.job.contributionId)
        .sort();
    expect(await stranded(2 * HOUR + 5 * MIN)).toEqual([lost.body.contribution_id]);
    expect(await stranded(2 * HOUR + 11 * MIN)).toEqual(
      [lost.body.contribution_id, fresh.body.contribution_id].sort(),
    );
    // Once the week has closed the post can no longer be scored, so nothing is re-sent.
    expect(await stranded(WEEK + MIN)).toEqual([]);
    // A post already due to be scored goes first.
    const due = HOUR + MIN + DAY + MIN;
    const listed = await strandedCopyChecks(t.db, {
      now: new Date(T0.getTime() + due),
      graceMs: 10 * MIN,
    });
    const priorityOf = (id: string) => listed.find((j) => j.job.contributionId === id)?.priority;
    expect(priorityOf(lost.body.contribution_id)).toBe(1);
    expect(priorityOf(fresh.body.contribution_id)).toBe(0);
    // A stored answer takes it off the list.
    await s.copyCheck(lost.body.contribution_id, 3 * HOUR);
    expect(await stranded(3 * HOUR)).toEqual([fresh.body.contribution_id]);
  });
});

// A post deleted after Organic forwarded it must not earn.
describe("retracting a daily post", () => {
  it("retracts a post before its score: never checked, scored or swept again, and it earns nothing", async () => {
    const s = await lane();
    const id = admitted(await s.admit(request(HOUR), HOUR + MIN, { check: false })).body
      .contribution_id;
    const answer = { status: 200, body: { contribution_id: id, state: "retracted" } };
    expect(await s.retract(id, 2 * HOUR, "deleted")).toEqual(answer);
    // Again, with any reason: the first one stands.
    expect(await s.retract(id, 3 * HOUR, "withdrawn")).toEqual(answer);
    const [row] = await t.db
      .select({ at: dailyPosts.retractedAt, reason: dailyPosts.retractionReason })
      .from(dailyPosts)
      .where(eq(dailyPosts.contributionId, id));
    expect(row).toEqual({ at: new Date(T0.getTime() + 2 * HOUR), reason: "deleted" });
    // Its copy check and its evaluation never run, and nothing queues them again.
    expect(await s.copyCheck(id, 3 * HOUR)).toEqual(["skipped"]);
    expect(s.sent).toEqual([]);
    const m = model(90);
    expect(await s.evaluate(id, HOUR + MIN + DAY, m)).toEqual({
      status: "not_ready",
      reason: "retracted",
    });
    expect(m.prompts).toHaveLength(0);
    const sweepAt = new Date(T0.getTime() + 2 * DAY);
    const swept = await strandedWork(t.db, { now: sweepAt, graceMs: MIN });
    expect(swept.evaluations.map((e) => e.target)).not.toContainEqual({ contributionId: id });
    const copies = await strandedCopyChecks(t.db, { now: sweepAt, graceMs: MIN });
    expect(copies.map((c) => c.job.contributionId)).not.toContain(id);
    // Organic reads it as retracted with no score, before and after the close.
    expect(await s.status(id, 2 * DAY)).toMatchObject({ state: "retracted", score: null });
    expect(await s.status(id, WEEK + MIN)).toMatchObject({ state: "retracted", score: null });
    // A later snapshot is still kept and shown.
    expect(await s.reach(id, 4 * HOUR, 300, 4 * HOUR)).toMatchObject({
      status: 200,
      body: { state: "retracted" },
    });
    // The public reads mark it withdrawn and serve neither its link nor its text; the member's
    // other post is served whole.
    const kept = admitted(await s.admit(request(5 * HOUR), 5 * HOUR + MIN)).body.contribution_id;
    const at = new Date(T0.getTime() + 2 * DAY);
    const withdrawn = { reason: "deleted", at: "2026-10-01T02:00:00.000000Z" };
    const page = await readContribution(t.db, id, at);
    expect(ReadApiV1.contribution.parse(page)).toEqual(page);
    expect(page).toMatchObject({ url: null, text: "", withdrawn, revisions: [] });
    const list = await readContributions(t.db, s.community.mint, 1, { offset: 0, limit: 50 }, at);
    expect(ReadApiV1.contributions.parse(list)).toEqual(list);
    const listed = new Map(list?.contributions.map((c) => [c.id, c]));
    expect(listed.get(id)).toMatchObject({ url: null, withdrawn });
    expect(listed.get(kept)?.url).toMatch(/^https:\/\/x\.com\//);
    expect(listed.get(kept)).not.toHaveProperty("withdrawn");
    expect((await readContribution(t.db, kept, at))?.text).toContain("$MYCEL");
  });

  it("refuses once scoring began, and answers not_found for a post of another community", async () => {
    const s = await lane();
    const scored = admitted(await s.admit(request(HOUR), HOUR + MIN)).body.contribution_id;
    expect((await s.evaluate(scored, HOUR + MIN + DAY, model(80))).status).toBe("completed");
    expect(await s.retract(scored, 2 * DAY, "deleted")).toEqual({
      status: 409,
      error: "already_scored",
    });
    // A dispatch begun with no answer yet: the call may have happened, so scoring has begun.
    const begun = admitted(await s.admit(request(2 * HOUR), 2 * HOUR + MIN)).body.contribution_id;
    const b = await beginDispatch(
      t.db,
      { communityId: s.community.id, target: { contributionId: begun }, model: "test:fake" },
      { clock: clockAt(2 * HOUR + MIN + DAY) },
    );
    expect(b.status).toBe("begun");
    expect(await s.retract(begun, 2 * DAY, "deleted")).toEqual({
      status: 409,
      error: "already_scored",
    });
    const other = await lane();
    expect(await other.retract(scored, 2 * DAY, "deleted")).toEqual({
      status: 404,
      error: "not_found",
    });
  });
});

describe("reach snapshots", () => {
  it("is idempotent per measured_at, refuses other numbers for it, and checks its own time", async () => {
    const s = await lane();
    const r = admitted(await s.admit(request(HOUR), HOUR + MIN));
    const id = r.body.contribution_id;
    expect((await s.reach(id, 3 * HOUR, 100, 3 * HOUR)).status).toBe(200);
    expect(await s.reach(id, 4 * HOUR, 100, 3 * HOUR)).toMatchObject({
      status: 200,
      body: { before_score: true },
    });
    expect(await s.reach(id, 4 * HOUR, 101, 3 * HOUR)).toEqual({
      status: 409,
      error: "reach_conflict",
    });
    // Measured before the post existed, or ahead of Hyphae's clock.
    expect(await s.reach(id, 4 * HOUR, 5, 30 * MIN)).toEqual({ status: 400, error: "bad_request" });
    expect(await s.reach(id, 4 * HOUR, 5, 4 * HOUR + 2 * MIN)).toEqual({
      status: 400,
      error: "bad_request",
    });
    const rows = await t.db.select().from(dailyPostReach);
    expect(rows.filter((x) => x.impressions === 100n)).toHaveLength(1);
  });

  it("answers not_found for a contribution that is not a daily post of the community", async () => {
    const s = await lane();
    const intake = await s.admitOne();
    expect(await s.reach(intake.contributionId, HOUR, 1, HOUR)).toEqual({
      status: 404,
      error: "not_found",
    });
    expect(await s.status(intake.contributionId, HOUR)).toBeNull();
    expect(await s.status(randomUUID(), HOUR)).toBeNull();
  });
});

describe("the recovery sweep", () => {
  it("leaves a daily post alone until its reach window ends, and never messages Telegram for it", async () => {
    const s = await lane();
    const r = admitted(await s.admit(request(HOUR), HOUR + MIN));
    const id = r.body.contribution_id;
    const sweep = (ms: number) =>
      strandedWork(t.db, { now: new Date(T0.getTime() + ms), graceMs: 10 * MIN });
    const mine = (w: Awaited<ReturnType<typeof sweep>>) =>
      w.evaluations.filter((e) => "contributionId" in e.target && e.target.contributionId === id);
    expect(mine(await sweep(HOUR + MIN + 12 * HOUR))).toEqual([]);
    expect(mine(await sweep(HOUR + MIN + DAY + 5 * MIN))).toEqual([]);
    expect(mine(await sweep(HOUR + MIN + DAY + 11 * MIN))).toHaveLength(1);

    await s.evaluate(id, HOUR + MIN + DAY + 12 * MIN);
    const later = await sweep(HOUR + MIN + DAY + 30 * MIN);
    expect(later.notifications.filter((n) => n.contributionId === id)).toEqual([]);
    const [intake] = await t.db
      .select()
      .from(rewardIntakes)
      .where(eq(rewardIntakes.contributionId, id));
    expect(intake?.capture).toMatchObject({ source: "organic_x_api" });
  });
});

describe("the recovery sweep and a daily post's nomination", () => {
  it("leaves the nomination alone until its reach window ends: its own job comes back then", async () => {
    const s = await lane();
    const r = admitted(await s.admit(request(HOUR), HOUR + MIN));
    const id = r.body.contribution_id;
    const [post] = await t.db
      .select({ memberId: dailyPosts.memberId })
      .from(dailyPosts)
      .where(eq(dailyPosts.contributionId, id));
    const nominated = await nominate(
      t.db,
      {
        communityId: s.community.id,
        memberId: post?.memberId as string,
        contributionId: id,
        idempotencyKey: randomUUID(),
      },
      { clock: clockAt(2 * HOUR) },
    );
    if (nominated.status !== "nominated") throw new Error(nominated.status);
    const sweep = (ms: number) =>
      strandedWork(t.db, { now: new Date(T0.getTime() + ms), graceMs: 10 * MIN });
    const mine = (w: Awaited<ReturnType<typeof sweep>>) =>
      w.evaluations.filter(
        (e) => "nominationId" in e.target && e.target.nominationId === nominated.nomination.id,
      );
    // Settled past the grace, but its post is not ready to score: no job re-sent every sweep.
    expect(mine(await sweep(3 * HOUR))).toEqual([]);
    expect(mine(await sweep(HOUR + MIN + DAY + 5 * MIN))).toEqual([]);
    expect(mine(await sweep(HOUR + MIN + DAY + 11 * MIN))).toHaveLength(1);
  });
});

describe("the daily task beside raids", () => {
  it("is not a raid: it never counts toward the open-raid cap", async () => {
    const s = await lane();
    admitted(await s.admit(request(HOUR), 2 * HOUR));
    const now = new Date(T0.getTime() + 3 * HOUR);
    expect(await activeRaids(t.db, s.community.id, now)).toEqual([]);
    const [raid] = await t.db
      .insert(tasks)
      .values({
        communityId: s.community.id,
        kind: "raid",
        status: "open",
        targetUrl: "https://x.com/a/status/1",
        opensAt: T0,
        closesAt: new Date(T0.getTime() + DAY),
      })
      .returning();
    expect((await activeRaids(t.db, s.community.id, now)).map((r) => r.id)).toEqual([raid?.id]);
  });
});
