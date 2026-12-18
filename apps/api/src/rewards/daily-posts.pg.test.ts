import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { canonicalJson, RubricSchema } from "@hyphae/core";
import { communities, createDb, dailyPosts, organicMembers, tasks } from "@hyphae/db";
import { and, eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { PgBoss } from "pg-boss";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DailyPostRequest } from "../integrations/daily-posts-contract.js";
import { sha256Hex } from "../integrations/hmac.js";
import { COPY_QUEUE_OPTIONS, queueCopyCheckOn } from "../jobs/copy-queue.js";
import { submissionQueueDb } from "../member-journey/queue-db.js";
import { bootstrapRewardEpochs, buildRewardConfigPayload } from "./config.js";
import { runCopyCheck } from "./copy.js";
import {
  addDailyPostReach,
  admitDailyPost,
  type QueueCopyCheckIn,
  type QueueEvaluationIn,
  retractDailyPost,
} from "./daily-posts.js";

const url = process.env.HYPHAE_TEST_PG_URL;
if (!url) throw new Error("Use disposable test:pg runner");
const a = createDb(url);
const b = createDb(url);
const daily = RubricSchema.parse(
  JSON.parse(
    readFileSync(new URL("../../../../docs/rubrics/mycel-1.4.0.json", import.meta.url), "utf8"),
  ),
);
beforeAll(async () => {
  await migrate(a, {
    migrationsFolder: fileURLToPath(new URL("../../../../packages/db/drizzle", import.meta.url)),
  });
});
afterAll(async () => {
  await Promise.all([a.$client.end(), b.$client.end()]);
});

const HOUR = 3_600_000;

// A community whose week opened an hour ago under MYCEL 1.4.0, scored on the database clock.
async function community() {
  const [row] = await a
    .insert(communities)
    .values({
      mint: `Daily${randomUUID().replaceAll("-", "")}`.slice(0, 40),
      name: "Daily posts",
      telegramChatId: -BigInt(`8${Date.now()}${Math.floor(Math.random() * 1000)}`),
      adminTelegramUserId: 7n,
      rubricVersion: daily.version,
      rubric: daily,
    })
    .returning();
  if (!row) throw new Error("community");
  const opensAt = new Date(Math.floor((Date.now() - HOUR) / 1000) * 1000);
  await bootstrapRewardEpochs(
    a,
    {
      communityId: row.id,
      payload: buildRewardConfigPayload(daily, { copy: true }),
      opensAt,
      proposedBy: "test",
    },
    { clock: async () => new Date(opensAt.getTime() - HOUR) },
  );
  return row;
}

let seq = 0;
function request(over: Partial<DailyPostRequest> = {}): DailyPostRequest {
  seq += 1;
  const posted = Date.now() - 10 * 60_000;
  return {
    idempotency_key: randomUUID(),
    organic_user_id: randomUUID(),
    local_date: new Date(posted).toISOString().slice(0, 10),
    x_post_id: (((BigInt(posted) - 1_288_834_974_657n) << 22n) + BigInt(seq)).toString(),
    x_author_id: `${1_800_000_000_000_000_000n + BigInt(seq)}`,
    x_handle: `pg_${seq}`,
    text: `Day ${seq} on $MYCEL: wrote the claim steps down for new members.`,
    posted_at: new Date(posted).toISOString(),
    ...over,
  };
}

const send = (
  db: typeof a,
  communityId: string,
  req: DailyPostRequest,
  queues: { queue?: QueueEvaluationIn; queueCopyCheck?: QueueCopyCheckIn } = {},
) =>
  admitDailyPost(db, {
    communityId,
    keyId: "organic-test",
    request: req,
    requestHash: sha256Hex(canonicalJson(req)),
    ...queues,
  });

describe("daily posts on real Postgres, two connections at once", () => {
  it("admits one of two posts of the same member and day", async () => {
    const c = await community();
    const first = request();
    const second = request({
      organic_user_id: first.organic_user_id,
      x_author_id: first.x_author_id,
      local_date: first.local_date,
    });
    const results = await Promise.all([send(a, c.id, first), send(b, c.id, second)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(results.find((r) => r.status === 409)).toEqual({ status: 409, error: "daily_limit" });
    const rows = await a.select().from(dailyPosts).where(eq(dailyPosts.communityId, c.id));
    expect(rows).toHaveLength(1);
    const made = await a
      .select()
      .from(organicMembers)
      .where(
        and(
          eq(organicMembers.communityId, c.id),
          eq(organicMembers.organicUserId, first.organic_user_id),
        ),
      );
    expect(made).toHaveLength(1);
  });

  it("admits one X post once when two members send it at once, and makes one day task", async () => {
    const c = await community();
    const first = request();
    const second = request({ x_post_id: first.x_post_id, posted_at: first.posted_at });
    const results = await Promise.all([send(a, c.id, first), send(b, c.id, second)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(results.find((r) => r.status === 409)).toEqual({ status: 409, error: "duplicate_post" });
    const open = await a
      .select()
      .from(tasks)
      .where(and(eq(tasks.communityId, c.id), eq(tasks.kind, "open")));
    expect(open).toHaveLength(1);
  });

  it("answers the same request sent twice at once with one admission and one replay", async () => {
    const c = await community();
    const req = request();
    const [x, y] = await Promise.all([send(a, c.id, req), send(b, c.id, req)]);
    expect(x.status).toBe(201);
    expect(y.status).toBe(201);
    if (x.status !== 201 || y.status !== 201) throw new Error("not admitted");
    expect(x.body).toEqual(y.body);
    expect([x.intake === null, y.intake === null].sort()).toEqual([false, true]);
  });
});

describe("a daily post and its evaluation job commit together", () => {
  const schema = `daily_queue_${randomUUID().slice(0, 8)}`;
  const queue = "reward-evaluation";
  let boss: PgBoss;
  beforeAll(async () => {
    boss = new PgBoss({ connectionString: url, schema });
    boss.on("error", () => {});
    await boss.start();
    await boss.createQueue(queue);
  });
  afterAll(async () => {
    await boss.stop({ graceful: false });
  });
  const jobsFor = async (contributionId: string) =>
    (await boss.findJobs(queue, { data: { target: { contributionId } } })) as {
      data: unknown;
      startAfter: Date;
    }[];
  const inTx: QueueEvaluationIn = (tx, job, startAfter) =>
    boss.send(queue, job, { startAfter, db: submissionQueueDb(tx) });
  const scoresAfterMs = (us: string) => Date.parse(us.replace(/(\.\d{3})\d{3}Z$/, "$1Z"));

  it("queues the evaluation in the admission's transaction, to start at scores_after", async () => {
    const c = await community();
    const r = await send(a, c.id, request(), { queue: inTx });
    if (r.status !== 201) throw new Error(JSON.stringify(r));
    const jobs = await jobsFor(r.body.contribution_id);
    expect(jobs.map((j) => j.data)).toEqual([
      { communityId: c.id, target: { contributionId: r.body.contribution_id } },
    ]);
    expect(jobs[0]?.startAfter.getTime()).toBe(scoresAfterMs(r.body.scores_after));
    const wait = (jobs[0]?.startAfter.getTime() ?? 0) - Date.now();
    expect(wait).toBeGreaterThan(23 * HOUR);
    expect(wait).toBeLessThan(25 * HOUR);
  });

  it("starts the job at scores_after even when the admission waited for the community lock", async () => {
    const c = await community();
    // Another reward writer holds the community lock for two seconds; the admission's transaction
    // starts before it gets the lock, and reads its clock after.
    let locked!: () => void;
    const held = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = b.transaction(async (tx) => {
      await tx.execute(sql`select id from communities where id = ${c.id} for no key update`);
      locked();
      await tx.execute(sql`select pg_sleep(2)`);
    });
    await held;
    const r = await send(a, c.id, request(), { queue: inTx });
    await holder;
    if (r.status !== 201) throw new Error(JSON.stringify(r));
    const [job] = await jobsFor(r.body.contribution_id);
    expect(job?.startAfter.getTime()).toBe(scoresAfterMs(r.body.scores_after));
  });

  it("leaves neither post nor job when anything after the insert fails", async () => {
    const c = await community();
    const req = request();
    let sent: string | null = null;
    const failing: QueueEvaluationIn = async (tx, job, startAfter) => {
      sent = await boss.send(queue, job, { startAfter, db: submissionQueueDb(tx) });
      throw new Error("after the insert");
    };
    await expect(send(a, c.id, req, { queue: failing })).rejects.toThrow("after the insert");
    expect(sent).not.toBeNull();
    expect(await boss.getJobById(queue, sent as unknown as string)).toBeNull();
    const rows = await a.select().from(dailyPosts).where(eq(dailyPosts.communityId, c.id));
    expect(rows).toEqual([]);
    // The retry is admitted and queued.
    const retry = await send(a, c.id, req, { queue: inTx });
    if (retry.status !== 201) throw new Error(JSON.stringify(retry));
    expect(await jobsFor(retry.body.contribution_id)).toHaveLength(1);
  });
});

describe("a daily post's copy-check job", () => {
  const schema = `daily_copy_${randomUUID().slice(0, 8)}`;
  const queue = "daily-post-copy";
  let boss: PgBoss;
  beforeAll(async () => {
    boss = new PgBoss({ connectionString: url, schema });
    boss.on("error", () => {});
    await boss.start();
    // As jobs/queue.ts creates it.
    await boss.createQueue(queue, COPY_QUEUE_OPTIONS);
  });
  afterAll(async () => {
    await boss.stop({ graceful: false });
  });
  // jobs/reward-send.ts sendCopyCheckIn, on this test's pg-boss.
  const inTx: QueueCopyCheckIn = (tx, job, priority) =>
    queueCopyCheckOn(boss, queue, job, priority, submissionQueueDb(tx));

  it("is queued once in the admission's transaction; a running part can queue the next", async () => {
    const c = await community();
    const r = await send(a, c.id, request(), { queueCopyCheck: inTx });
    if (r.status !== 201) throw new Error(JSON.stringify(r));
    const job = { communityId: c.id, contributionId: r.body.contribution_id };
    const jobs = await boss.findJobs(queue, { data: job });
    expect(jobs.map((j) => j.data)).toEqual([job]);
    const again = () => boss.send(queue, job, { singletonKey: job.contributionId });
    // A second insert while the first still waits: pg-boss keeps one.
    expect(await again()).toBeNull();
    // The sweep's send once the post is due (jobs/reward-send.ts sendCopyCheck): no second job,
    // the waiting one raised in place.
    expect(await queueCopyCheckOn(boss, queue, job, 1)).toBeNull();
    const [raised, ...none] = await boss.findJobs(queue, { data: job });
    expect(none).toEqual([]);
    expect((raised as { priority?: number } | undefined)?.priority).toBe(1);
    // Once it runs, the next part may wait behind it, and only one.
    const [running] = await boss.fetch(queue);
    expect(running?.data).toEqual(job);
    expect(await again()).not.toBeNull();
    expect(await again()).toBeNull();
  });

  it("raises every waiting job of a post once it is due, and the default would not", async () => {
    const own = `${queue}-due`;
    await boss.createQueue(own, COPY_QUEUE_OPTIONS);
    const job = { communityId: randomUUID(), contributionId: randomUUID() };
    const part = () => boss.send(own, job, { singletonKey: job.contributionId, priority: 0 });
    expect(await part()).not.toBeNull();
    // A run that fails waits to retry beside the next part it queued: two waiting jobs, one key.
    const [running] = await boss.fetch(own);
    expect(await part()).not.toBeNull();
    await boss.fail(own, running?.id as string);
    const waiting = async () =>
      (await boss.findJobs(own, { data: job }))
        .filter((j) => j.state === "created" || j.state === "retry")
        .map((j) => ({ state: j.state, priority: (j as { priority?: number }).priority }))
        .sort((x, y) => x.state.localeCompare(y.state));
    expect(await waiting()).toEqual([
      { state: "created", priority: 0 },
      { state: "retry", priority: 0 },
    ]);
    // pg-boss's default edits the newest match only: the retry would stay behind.
    await boss.update({ name: own, options: { singletonKey: job.contributionId, priority: 1 } });
    expect(await waiting()).toEqual([
      { state: "created", priority: 1 },
      { state: "retry", priority: 0 },
    ]);
    // jobs/reward-send.ts for a due post: every waiting job, and no third one.
    expect(await queueCopyCheckOn(boss, own, job, 1)).toBeNull();
    expect(await waiting()).toEqual([
      { state: "created", priority: 1 },
      { state: "retry", priority: 1 },
    ]);
  });

  // pg-boss settles by id: a handler that outlived its job's expiry completes the job by id when
  // it returns, whichever attempt holds it by then.
  it("hands on a job of its own even when its own job went back to retry", async () => {
    const own = `${queue}-stale`;
    await boss.createQueue(own, { ...COPY_QUEUE_OPTIONS, retryDelay: 0 });
    const job = { communityId: randomUUID(), contributionId: randomUUID() };
    await boss.send(own, job, { singletonKey: job.contributionId });
    // The stale run's job expires while it runs (as the supervisor fails it): back to retry.
    const [stale] = await boss.fetch(own);
    if (!stale) throw new Error("no job");
    await boss.fail(own, stale.id);
    // The stale run commits its part and hands on the rest, the post now due.
    await a.transaction(async (tx) => {
      await queueCopyCheckOn(boss, own, job, 1, submissionQueueDb(tx));
    });
    const live = async () =>
      (await boss.findJobs(own, { data: job }))
        .filter((j) => j.state === "created" || j.state === "retry" || j.state === "active")
        .map((j) => ({
          id: j.id,
          state: j.state,
          priority: (j as { priority?: number }).priority,
        }));
    // A job of its own beside the one in retry, both due.
    expect(await live()).toEqual(
      expect.arrayContaining([
        { id: stale.id, state: "retry", priority: 1 },
        { id: expect.not.stringMatching(stale.id), state: "created", priority: 1 },
      ]),
    );
    // A newer attempt takes the old job; the stale handler returns and pg-boss completes the old
    // job by id; the newer attempt then fails, which finds the job already completed.
    const [newer] = await boss.fetch(own);
    expect(newer?.id).toBe(stale.id);
    await boss.complete(own, stale.id);
    await boss.fail(own, stale.id);
    // The next part still waits: nothing a stale handler settles by id can take it.
    expect(await live()).toEqual([
      { id: expect.not.stringMatching(stale.id), state: "created", priority: 1 },
    ]);
  });

  // The run's own job expired into retry (due in five seconds) and its next part is taken first.
  it("keeps a failed next part's own retry beside the run's own retrying job", async () => {
    const own = `${queue}-budget`;
    await boss.createQueue(own, COPY_QUEUE_OPTIONS);
    const job = { communityId: randomUUID(), contributionId: randomUUID() };
    await boss.send(own, job, { singletonKey: job.contributionId });
    const [stale] = await boss.fetch(own);
    if (!stale) throw new Error("no job");
    await boss.fail(own, stale.id);
    await a.transaction(async (tx) => {
      await queueCopyCheckOn(boss, own, job, 1, submissionQueueDb(tx));
    });
    const [next] = await boss.fetch(own);
    if (!next) throw new Error("no next part");
    expect(next.id).not.toBe(stale.id);
    // A transient error in the next part: it waits to retry on its own budget, not failed for good.
    await boss.fail(own, next.id);
    const states = new Map(
      (await boss.findJobs(own, { data: job })).map((j) => [j.id, j.state] as const),
    );
    expect(states.get(stale.id)).toBe("retry");
    expect(states.get(next.id)).toBe("retry");
  });

  it("leaves neither post nor job when the copy-check insert takes none", async () => {
    const c = await community();
    const req = request();
    // The same post's job already waits (a stale key): the insert answers null.
    const refused: QueueCopyCheckIn = async () => null;
    await expect(send(a, c.id, req, { queueCopyCheck: refused })).rejects.toThrow(
      "the queue took no copy-check job",
    );
    expect(await a.select().from(dailyPosts).where(eq(dailyPosts.communityId, c.id))).toEqual([]);
  });
});

describe("the cross-week copy answer", () => {
  const fakes = {
    sendEvaluationIn: async () => "evaluation",
    sendCopyCheckIn: async () => "copy",
  };

  it("is decided by one run at a time: a second run waits, then finds it stored", async () => {
    const c = await community();
    const r = await send(a, c.id, request());
    if (r.status !== 201) throw new Error(JSON.stringify(r));
    const job = { communityId: c.id, contributionId: r.body.contribution_id };
    const results = await Promise.all([runCopyCheck(a, job, fakes), runCopyCheck(b, job, fakes)]);
    expect(results.sort()).toEqual(["skipped", "stored"]);
  });

  // Delivery is at least once: a run pg-boss gave up on can commit after a newer one started.
  it("lets a stale run and a newer one of the same post interleave: progress only moves forward", async () => {
    const c = await community();
    // Three posts of earlier weeks (admitted, then moved before this week opened) and this one.
    const earlier: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await send(a, c.id, request());
      if (r.status !== 201) throw new Error(JSON.stringify(r));
      earlier.push(r.body.contribution_id);
    }
    // The walk reads the community's contributions in submission order.
    for (const [i, id] of earlier.entries()) {
      await a.execute(
        sql`update contributions set submitted_at = now() - make_interval(hours => ${10 - i}) where id = ${id}::uuid`,
      );
    }
    const r = await send(a, c.id, request());
    if (r.status !== 201) throw new Error(JSON.stringify(r));
    const job = { communityId: c.id, contributionId: r.body.contribution_id };
    const onePost = { ...fakes, pageSize: 1, pagesPerJob: 1 };
    // The stale run walks one post, then stalls with the post's row locked, before its commit.
    let stalled!: () => void;
    const isStalled = new Promise<void>((resolve) => {
      stalled = resolve;
    });
    let resume!: () => void;
    const resumed = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const stale = runCopyCheck(a, job, {
      ...onePost,
      sendCopyCheckIn: async () => {
        stalled();
        await resumed;
        return "copy";
      },
    });
    await isStalled;
    let newerDone = false;
    const newer = runCopyCheck(b, job, onePost).then((result) => {
      newerDone = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    // The newer run waits on the row; the stale one then commits after all.
    expect(newerDone).toBe(false);
    resume();
    expect(await stale).toBe("continued");
    // The newer run resumes from what the stale one stored: the second post, not the first again.
    expect(await newer).toBe("continued");
    const progress = async () =>
      (
        await a
          .select({
            to: dailyPosts.earlierCopyScannedTo,
            checkedAt: dailyPosts.earlierCopyCheckedAt,
          })
          .from(dailyPosts)
          .where(eq(dailyPosts.contributionId, job.contributionId))
      )[0];
    expect((await progress())?.to).toBe(earlier[1]);
    expect(await runCopyCheck(a, job, onePost)).toBe("continued");
    expect(await runCopyCheck(a, job, onePost)).toBe("stored");
    expect(await progress()).toMatchObject({ to: earlier[2], checkedAt: expect.any(Date) });
    // Every later run, stale or not, finds the answer and writes nothing.
    expect(await runCopyCheck(b, job, onePost)).toBe("skipped");
  });

  // Another reward writer holds `lock` on a row for two seconds; `released` turns true after.
  const holdFor2s = (lock: ReturnType<typeof sql>) => {
    let locked!: () => void;
    const held = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const state = { released: false };
    const holder = b.transaction(async (tx) => {
      await tx.execute(lock);
      locked();
      await tx.execute(sql`select pg_sleep(2)`);
      state.released = true;
    });
    return { held, holder, state };
  };

  it("chooses its evaluation target under the community lock, where nominations are made", async () => {
    const c = await community();
    const r = await send(a, c.id, request());
    if (r.status !== 201) throw new Error(JSON.stringify(r));
    const h = holdFor2s(sql`select id from communities where id = ${c.id} for no key update`);
    await h.held;
    expect(
      await runCopyCheck(a, { communityId: c.id, contributionId: r.body.contribution_id }, fakes),
    ).toBe("stored");
    // It waited for the other writer: a nomination committed before it is seen.
    expect(h.state.released).toBe(true);
    await h.holder;
  });

  it("never holds up a reach snapshot, which takes the community lock first", async () => {
    const c = await community();
    const r = await send(a, c.id, request());
    if (r.status !== 201) throw new Error(JSON.stringify(r));
    // The lock a copy-check run holds on the post's row for its whole transaction.
    const h = holdFor2s(
      sql`select id from daily_posts where contribution_id = ${r.body.contribution_id} for no key update`,
    );
    await h.held;
    const reach = await addDailyPostReach(a, {
      communityId: c.id,
      contributionId: r.body.contribution_id,
      snapshot: {
        impressions: 10,
        likes: 1,
        reposts: 0,
        replies: 0,
        measured_at: new Date(Date.now() - 60_000).toISOString(),
      },
    });
    expect(reach.status).toBe(200);
    // Taken while the run's lock was still held.
    expect(h.state.released).toBe(false);
    await h.holder;
  });
});

describe("a retraction that meets the post's running copy check", () => {
  const fakes = {
    sendEvaluationIn: async () => "evaluation",
    sendCopyCheckIn: async () => "copy",
  };
  // Until some session waits on a row lock of daily_posts (the files run one at a time).
  const lockWaitOnPosts = async () => {
    for (let i = 0; i < 250; i++) {
      const [row] = (await a.execute(
        sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query ilike '%daily_posts%'`,
      )) as unknown as { n: number }[];
      if ((row?.n ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("the retraction never waited on the post's row");
  };

  it("waits for the check, then retracts: neither deadlocks", async () => {
    const c = await community();
    const r = await send(a, c.id, request());
    if (r.status !== 201) throw new Error(JSON.stringify(r));
    const job = { communityId: c.id, contributionId: r.body.contribution_id };
    // The check holds the post's row and reads its clock before it takes the community's.
    let holding!: () => void;
    const held = new Promise<void>((resolve) => {
      holding = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const check = runCopyCheck(b, job, {
      ...fakes,
      clock: async () => {
        holding();
        await released;
        return new Date();
      },
    });
    await held;
    const retraction = retractDailyPost(a, {
      communityId: c.id,
      contributionId: job.contributionId,
      reason: "deleted",
    });
    await lockWaitOnPosts();
    release();
    const [checked, retracted] = await Promise.all([check, retraction]);
    expect(checked).toBe("stored");
    expect(retracted).toEqual({
      status: 200,
      body: { contribution_id: job.contributionId, state: "retracted" },
    });
    const [row] = await a
      .select({ retractedAt: dailyPosts.retractedAt, checkedAt: dailyPosts.earlierCopyCheckedAt })
      .from(dailyPosts)
      .where(eq(dailyPosts.contributionId, job.contributionId));
    expect(row).toMatchObject({ retractedAt: expect.any(Date), checkedAt: expect.any(Date) });
  });
});
