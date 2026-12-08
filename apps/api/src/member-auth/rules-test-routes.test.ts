import { MemberRulesTestSchema, RulesTestResultSchema } from "@hyphae/core";
import { communities, epochs, members, rewardConfigs, rulesTestPasses } from "@hyphae/db";
import { and, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { memberRulesTest } from "../integrations/rules-test.js";
import { grade, passesBefore, rulesTestFor } from "../payout/rules-test.js";
import { bootstrapRewardEpochs, buildRewardConfigPayload } from "../rewards/config.js";
import { createTestDb, later, rubric, T0 } from "../rewards/test-db.js";
import type { MemberIdentityProvider } from "./privy.js";
import { memberRoutes } from "./routes.js";
import { rulesTestStatus } from "./rules-status.js";

// The rules test on the web (/communities/:mint/rules-test): the Telegram test's questions and
// grading, recorded with the same recordPass, behind RULES_TEST_WEB_ENABLED.
const TOKEN = "fixture.payload.signature";
const DID = "did:privy:fixture";
const SIGNED = "11111111111111111111111111111111";
const TEST = rulesTestFor(rubric);
if (!TEST) throw new Error("fixture rubric has no rules test");
const RIGHT = TEST.questions.map((q) => q.answer);
const WRONG = RIGHT.map((a, i) =>
  i === 0 ? (a + 1) % (TEST.questions[0]?.options.length ?? 2) : a,
);

let testDb: Awaited<ReturnType<typeof createTestDb>>;
const ids: Record<string, string> = {};
beforeAll(async () => {
  testDb = await createTestDb();
  // MintW pins rubric MYCEL 1.2.0 (mycel-rules-1); MintN pins a version no test covers.
  for (const [mint, chat, version] of [
    ["MintW", -2001n, rubric.version],
    ["MintN", -2002n, "9.9.9"],
  ] as const) {
    const pinned = { ...rubric, version };
    const [community] = await testDb.db
      .insert(communities)
      .values({
        mint,
        name: `${mint} name`,
        telegramChatId: chat,
        adminTelegramUserId: 7n,
        rubricVersion: version,
        rubric: pinned,
      })
      .returning();
    if (!community) throw new Error("fixture community absent");
    ids[mint] = community.id;
    await bootstrapRewardEpochs(
      testDb.db,
      {
        communityId: community.id,
        payload: buildRewardConfigPayload(pinned),
        opensAt: T0,
        proposedBy: "test",
      },
      { clock: later(-3_600_000) },
    );
  }
  // Telegram 701 has a member row with a signed wallet; 702 has none yet.
  const [signed] = await testDb.db
    .insert(members)
    .values({
      communityId: ids.MintW as string,
      telegramUserId: 701n,
      wallet: SIGNED,
      linkMethod: "signature",
      linkedAt: new Date("2026-10-01T00:00:00Z"),
    })
    .returning();
  if (!signed) throw new Error("fixture member absent");
  ids.signed = signed.id;
});
afterAll(async () => testDb.close());

function app(
  options: {
    enabled?: boolean;
    telegram?: string | null;
    group?: string;
    verify?: () => Promise<string>;
  } = {},
) {
  const telegram = options.telegram === undefined ? "701" : options.telegram;
  const identity: MemberIdentityProvider = {
    verify: options.verify ?? (async () => DID),
    currentUser: async () => ({
      id: DID,
      linked_accounts: telegram ? [{ type: "telegram", telegram_user_id: telegram }] : [],
    }),
  };
  return memberRoutes({
    db: testDb.db,
    identity,
    chatMember: async () => ({ status: options.group ?? "member" }),
    rulesTestWeb: options.enabled ?? true,
    now: () => new Date("2026-10-09T12:00:00.000Z"),
  });
}
const get = (routes: ReturnType<typeof app>, mint = "MintW") =>
  routes.request(`/communities/${mint}/rules-test`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
const post = (
  routes: ReturnType<typeof app>,
  body: unknown,
  { mint = "MintW", type = "application/json" } = {},
) =>
  routes.request(`/communities/${mint}/rules-test`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": type },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
async function json(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  const body = await response.json();
  expect(JSON.stringify(body)).not.toContain(TOKEN);
  expect(JSON.stringify(body)).not.toContain(DID);
  return body;
}
const passes = (memberId: string) =>
  testDb.db.select().from(rulesTestPasses).where(eq(rulesTestPasses.memberId, memberId));
const memberOf = async (telegram: bigint) =>
  (
    await testDb.db
      .select()
      .from(members)
      .where(
        and(eq(members.communityId, ids.MintW as string), eq(members.telegramUserId, telegram)),
      )
  )[0];

describe("the rules test on the web, flag off", () => {
  it("answers not_enabled for both routes before any check, and writes nothing", async () => {
    const verify = vi.fn(async () => DID);
    const routes = app({ enabled: false, verify });
    const before = await testDb.db.select().from(rulesTestPasses);
    expect(await json(await get(routes), 404)).toEqual({ error: "not_enabled" });
    expect(await json(await post(routes, { test_id: TEST.id, answers: RIGHT }), 404)).toEqual({
      error: "not_enabled",
    });
    expect(await json(await routes.request("/communities/MintW/rules-test"), 404)).toEqual({
      error: "not_enabled",
    });
    expect(verify).not.toHaveBeenCalled();
    expect(await testDb.db.select().from(rulesTestPasses)).toEqual(before);
  });

  it("is off unless the server is told otherwise", async () => {
    const routes = memberRoutes({ db: testDb.db });
    expect(await json(await get(routes), 404)).toEqual({ error: "not_enabled" });
  });

  it("leaves the member read as it was", async () => {
    const routes = app({ enabled: false });
    const body = await json(
      await routes.request("/communities/MintW/me", {
        headers: { authorization: `Bearer ${TOKEN}` },
      }),
      200,
    );
    expect(body.state).toBe("member");
    expect(body.rules_test).toEqual({ passed: false, passed_at: null });
  });
});

describe("the rules test on the web", () => {
  it("serves the Telegram test's questions and options, without answers or reasons", async () => {
    const body = MemberRulesTestSchema.parse(await json(await get(app()), 200));
    expect(body).toEqual({
      community: { mint: "MintW", name: "MintW name" },
      as_of: "2026-10-09T12:00:00.000Z",
      state: "ready",
      test: {
        id: "mycel-rules-1",
        questions: TEST.questions.map((q) => ({ text: q.text, options: q.options })),
      },
      pass: { passed: false, passed_at: null },
    });
    const text = JSON.stringify(body);
    for (const q of TEST.questions) expect(text).not.toContain(q.why);
    expect(text).not.toContain('"answer"');
  });

  it.each([
    [{ telegram: null }, "telegram_required"],
    [{ group: "left" }, "join_required"],
    [{ group: "kicked" }, "join_required"],
  ] as const)("refuses %o as %s, for both routes, without a write", async (options, state) => {
    const before = await testDb.db.select().from(rulesTestPasses);
    const routes = app(options);
    expect((await json(await get(routes), 200)).state).toBe(state);
    expect((await json(await post(routes, { test_id: TEST.id, answers: RIGHT }), 200)).state).toBe(
      state,
    );
    expect(await testDb.db.select().from(rulesTestPasses)).toEqual(before);
  });

  it("says no_test when the current rules have none", async () => {
    expect((await json(await get(app(), "MintN"), 200)).state).toBe("no_test");
    const result = await json(
      await post(app(), { test_id: TEST.id, answers: RIGHT }, { mint: "MintN" }),
      200,
    );
    expect(result.state).toBe("no_test");
  });

  it("returns an unknown community as not_found", async () => {
    expect(await json(await get(app(), "Unknown"), 404)).toEqual({ error: "not_found" });
  });

  it("grades a wrong attempt as Telegram does, shows the review, and records nothing", async () => {
    const result = RulesTestResultSchema.parse(
      await json(await post(app(), { test_id: TEST.id, answers: WRONG }), 200),
    );
    const expected = grade(TEST, WRONG);
    expect(result).toMatchObject({
      state: "graded",
      correct: expected.correct,
      total: TEST.questions.length,
      passed: false,
      pass: { passed: false, passed_at: null },
    });
    expect(result.state === "graded" && result.review).toEqual(
      TEST.questions.map((q, i) => ({
        correct: i !== 0,
        answer: q.options[q.answer],
        why: q.why,
      })),
    );
    expect(await passes(ids.signed as string)).toEqual([]);
  });

  it("refuses an attempt for another test as stale", async () => {
    const result = await json(await post(app(), { test_id: "mycel-rules-2", answers: RIGHT }), 200);
    expect(result.state).toBe("stale");
    expect(await passes(ids.signed as string)).toEqual([]);
  });

  it.each([
    ["too few answers", { test_id: TEST.id, answers: RIGHT.slice(1) }],
    ["an answer past the options", { test_id: TEST.id, answers: [...RIGHT.slice(1), 3] }],
    ["a fraction", { test_id: TEST.id, answers: [0.5, ...RIGHT.slice(1)] }],
    ["an extra field", { test_id: TEST.id, answers: RIGHT, member_id: "x" }],
    ["no test id", { answers: RIGHT }],
    ["not JSON", "{"],
    ["an oversized body", { test_id: TEST.id, answers: RIGHT, pad: "x".repeat(4096) }],
  ])("refuses %s as invalid_request", async (_, body) => {
    expect(await json(await post(app(), body), 400)).toEqual({ error: "invalid_request" });
    expect(await passes(ids.signed as string)).toEqual([]);
  });

  it("refuses a body that is not JSON by type", async () => {
    const response = await post(
      app(),
      { test_id: TEST.id, answers: RIGHT },
      { type: "text/plain" },
    );
    expect(await json(response, 400)).toEqual({ error: "invalid_request" });
  });

  it("refuses a caller selector in the query", async () => {
    const response = await app().request("/communities/MintW/rules-test?member=other", {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(await json(response, 400)).toEqual({ error: "invalid_request" });
  });

  it("requires the verified token", async () => {
    const routes = app({
      verify: async () => {
        throw new Error("bad");
      },
    });
    expect(await json(await get(routes), 401)).toEqual({ error: "unauthorized" });
    expect(await json(await post(routes, { test_id: TEST.id, answers: RIGHT }), 401)).toEqual({
      error: "unauthorized",
    });
    const none = await app().request("/communities/MintW/rules-test", { method: "POST" });
    expect(await json(none, 400)).toEqual({ error: "invalid_request" });
  });

  it("records a pass for the caller's own row, and the first pass stays", async () => {
    const first = RulesTestResultSchema.parse(
      await json(await post(app(), { test_id: TEST.id, answers: RIGHT }), 200),
    );
    expect(first).toMatchObject({ state: "graded", correct: 6, total: 6, passed: true });
    const stored = await passes(ids.signed as string);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ communityId: ids.MintW, testId: "mycel-rules-1" });
    const passedAt = first.state === "graded" ? first.pass.passed_at : null;
    expect(passedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);

    const again = await json(await post(app(), { test_id: TEST.id, answers: RIGHT }), 200);
    expect(again.pass).toEqual({ passed: true, passed_at: passedAt });
    const failed = await json(await post(app(), { test_id: TEST.id, answers: WRONG }), 200);
    expect(failed).toMatchObject({ passed: false, pass: { passed: true, passed_at: passedAt } });
    expect(await passes(ids.signed as string)).toHaveLength(1);
    expect((await json(await get(app()), 200)).pass).toEqual({ passed: true, passed_at: passedAt });
  });

  it("is the record the payout gate, the signed read and the member read already read", async () => {
    const passed = await passesBefore(testDb.db, {
      memberIds: [ids.signed as string],
      testId: TEST.id,
      before: new Date(Date.now() + 3_600_000),
    });
    const passedAt = passed.get(ids.signed as string);
    expect(passedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
    expect(await memberRulesTest(testDb.db, "MintW", SIGNED)).toMatchObject({
      state: "member",
      rules_test: { passed: true, passed_at: passedAt },
    });
    expect(await rulesTestStatus(testDb.db, ids.MintW as string, ids.signed as string)).toEqual({
      passed: true,
      passed_at: passedAt,
    });
  });

  it("creates the row of a group member who has none only when they pass, without a wallet", async () => {
    const routes = app({ telegram: "702" });
    expect((await json(await get(routes), 200)).pass).toEqual({ passed: false, passed_at: null });
    await json(await post(routes, { test_id: TEST.id, answers: WRONG }), 200);
    expect(await memberOf(702n)).toBeUndefined();
    const result = await json(await post(routes, { test_id: TEST.id, answers: RIGHT }), 200);
    expect(result.passed).toBe(true);
    const member = await memberOf(702n);
    expect(member).toMatchObject({ wallet: null, linkMethod: null, linkedAt: null });
    expect(await passes(member?.id as string)).toHaveLength(1);
    // The signed read still answers only for the signed wallet's own member.
    expect(await memberRulesTest(testDb.db, "MintW", SIGNED)).toMatchObject({ state: "member" });
  });
});

describe("the rules test on the web, review round 1", () => {
  // A database whose transactions wait for `release`, so a test can hold the write open.
  function heldDb() {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const db = new Proxy(testDb.db, {
      get(target, property, receiver) {
        if (property === "transaction")
          return async (...args: Parameters<typeof target.transaction>) => {
            entered();
            await held;
            return target.transaction(...args);
          };
        return Reflect.get(target, property, receiver);
      },
    });
    return { db, release, waiting };
  }
  const routesOn = (db: typeof testDb.db, telegram: string) =>
    memberRoutes({
      db,
      identity: {
        verify: async () => DID,
        currentUser: async () => ({
          id: DID,
          linked_accounts: [{ type: "telegram", telegram_user_id: telegram }],
        }),
      },
      chatMember: async () => ({ status: "member" }),
      rulesTestWeb: true,
    });

  it("answers only once the write has settled, after the sign-in deadline", async () => {
    const { db, release, waiting } = heldDb();
    const response = post(routesOn(db, "703"), { test_id: TEST.id, answers: RIGHT });
    await waiting;
    await new Promise((resolve) => setTimeout(resolve, 1000));
    release();
    const body = await json(await response, 200);
    expect(body).toMatchObject({ state: "graded", passed: true, pass: { passed: true } });
    const member = await memberOf(703n);
    expect(await passes(member?.id as string)).toHaveLength(1);
  });

  it("rolls back a write that overruns its budget and says unavailable, so nothing is recorded", async () => {
    const { db, release, waiting } = heldDb();
    const response = post(routesOn(db, "705"), { test_id: TEST.id, answers: RIGHT });
    await waiting;
    await new Promise((resolve) => setTimeout(resolve, 3000));
    release();
    expect(await json(await response, 503)).toEqual({ error: "unavailable" });
    expect(await memberOf(705n)).toBeUndefined();
  }, 10_000);

  it("lets only a few attempts wait for the database at once", async () => {
    const { db, release, waiting } = heldDb();
    const routes = routesOn(db, "706");
    const first = [0, 1, 2, 3].map(() => post(routes, { test_id: TEST.id, answers: WRONG }));
    await waiting;
    await new Promise((resolve) => setTimeout(resolve, 100));
    const fifth = await post(routes, { test_id: TEST.id, answers: WRONG });
    expect(fifth.status).toBe(429);
    release();
    for (const response of await Promise.all(first)) expect(response.status).toBe(200);
  });

  it("rechecks the current test inside the write, so a rollover in between records nothing", async () => {
    const [epoch] = await testDb.db
      .select()
      .from(epochs)
      .where(eq(epochs.communityId, ids.MintW as string))
      .orderBy(desc(epochs.index))
      .limit(1);
    const configId = epoch?.rewardConfigId as string;
    const [config] = await testDb.db
      .select()
      .from(rewardConfigs)
      .where(eq(rewardConfigs.id, configId));
    const original = config?.payload;
    const { db, release, waiting } = heldDb();
    const response = post(routesOn(db, "704"), { test_id: TEST.id, answers: RIGHT });
    await waiting;
    await testDb.db
      .update(rewardConfigs)
      .set({ payload: buildRewardConfigPayload({ ...rubric, version: "9.9.9" }) })
      .where(eq(rewardConfigs.id, configId));
    try {
      release();
      expect((await json(await response, 200)).state).toBe("no_test");
      expect(await memberOf(704n)).toBeUndefined();
    } finally {
      await testDb.db
        .update(rewardConfigs)
        .set({ payload: original })
        .where(eq(rewardConfigs.id, configId));
    }
  });

  it("holds an attempt's permit past its 503 until the work it started has settled", async () => {
    const pending: (() => void)[] = [];
    let hang = true;
    const routes = memberRoutes({
      db: testDb.db,
      identity: {
        verify: async () => DID,
        currentUser: async () => ({
          id: DID,
          linked_accounts: [{ type: "telegram", telegram_user_id: "707" }],
        }),
      },
      // A Telegram read that ignores its abort: the request answers 503 at 5 s, the read goes on.
      chatMember: () =>
        hang
          ? new Promise((resolve) => pending.push(() => resolve({ status: "member" })))
          : Promise.resolve({ status: "member" }),
      rulesTestWeb: true,
    });
    const stuck = [0, 1, 2, 3].map(() => post(routes, { test_id: TEST.id, answers: WRONG }));
    for (const response of await Promise.all(stuck)) expect(response.status).toBe(503);
    hang = false;
    expect((await post(routes, { test_id: TEST.id, answers: WRONG })).status).toBe(429);
    for (const resolve of pending) resolve();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await post(routes, { test_id: TEST.id, answers: WRONG })).status).toBe(200);
  }, 15_000);

  const streamed = (chunks: string[], stall = false) =>
    new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        if (!stall) controller.close();
      },
    });
  const postStream = (body: ReadableStream<Uint8Array>) =>
    app().request("/communities/MintW/rules-test", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body,
      duplex: "half",
    } as RequestInit);

  it("caps a body sent without a length while reading it", async () => {
    const response = await postStream(streamed(["[", "1,".repeat(1500), "1]"]));
    expect(await json(response, 400)).toEqual({ error: "invalid_request" });
  });

  it("gives up on a body that stops arriving", async () => {
    const started = Date.now();
    const response = await postStream(streamed(['{"test_id":'], true));
    expect(await json(response, 400)).toEqual({ error: "invalid_request" });
    expect(Date.now() - started).toBeLessThan(5000);
  }, 10_000);

  it("keeps its own budget, so taking the test never limits the member read", async () => {
    const routes = app();
    for (let i = 0; i < 12; i++) await get(routes);
    const me = await routes.request("/communities/MintW/me", {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(me.status).toBe(200);
  });
});

describe("the rules test on the web, review round 5", () => {
  const routesWith = (chatMember: () => Promise<{ status: string }>, telegram = "708") =>
    memberRoutes({
      db: testDb.db,
      identity: {
        verify: async () => DID,
        currentUser: async () => ({
          id: DID,
          linked_accounts: [{ type: "telegram", telegram_user_id: telegram }],
        }),
      },
      chatMember,
      rulesTestWeb: true,
    });

  it("keeps reading the record after the attempts' budget is spent", async () => {
    const routes = routesWith(async () => ({ status: "member" }));
    let limited = false;
    for (let i = 0; i < 30 && !limited; i++)
      limited = (await post(routes, { test_id: TEST.id, answers: WRONG })).status === 429;
    expect(limited).toBe(true);
    expect((await get(routes)).status).toBe(200);
  });

  it("lets only a few reads wait at once, each holding its place until its work ends", async () => {
    const pending: (() => void)[] = [];
    let hang = true;
    const routes = routesWith(() =>
      hang
        ? new Promise((resolve) => pending.push(() => resolve({ status: "member" })))
        : Promise.resolve({ status: "member" }),
    );
    const stuck = [0, 1, 2, 3].map(() => get(routes));
    for (const response of await Promise.all(stuck)) expect(response.status).toBe(503);
    hang = false;
    expect((await get(routes)).status).toBe(429);
    const me = await routes.request("/communities/MintW/me", {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(me.status).toBe(200);
    for (const resolve of pending) resolve();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await get(routes)).status).toBe(200);
  }, 15_000);
});
