import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { communities, createDb, members, rulesTestPasses } from "@hyphae/db";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memberRulesTest } from "../integrations/rules-test.js";
import { passesBefore, rulesTestFor } from "../payout/rules-test.js";
import { bootstrapRewardEpochs, buildRewardConfigPayload } from "../rewards/config.js";
import { later, rubric, T0 } from "../rewards/test-db.js";
import { memberRoutes } from "./routes.js";

// The web rules test through postgres-js, the production driver (scripts/test-pg.sh): the pass is
// written by recordPass inside the community lock's transaction, and it is the record the payout
// gate (passesBefore) and Organic's signed read (memberRulesTest) read.
const url = process.env.HYPHAE_TEST_PG_URL;
if (!url) throw new Error("Use the disposable test:pg runner");
const db = createDb(url);
const SIGNED = "11111111111111111111111111111111";
const TEST = rulesTestFor(rubric);
if (!TEST) throw new Error("fixture rubric has no rules test");

beforeAll(async () => {
  await migrate(db, {
    migrationsFolder: fileURLToPath(new URL("../../../../packages/db/drizzle", import.meta.url)),
  });
});
afterAll(async () => {
  await db.$client.end();
});

describe("the web rules test on Postgres", () => {
  it("records a pass the gate and the signed read both read, once", async () => {
    const [community] = await db
      .insert(communities)
      .values({
        mint: `RulesWeb${randomUUID().slice(0, 8)}`,
        name: "Rules web pg",
        telegramChatId: -BigInt(`0x${randomBytes(6).toString("hex")}`) - 1n,
        adminTelegramUserId: 7n,
        rubricVersion: rubric.version,
        rubric,
      })
      .returning();
    if (!community) throw new Error("seed: community");
    const [member] = await db
      .insert(members)
      .values({
        communityId: community.id,
        telegramUserId: 1n,
        wallet: SIGNED,
        linkMethod: "signature",
      })
      .returning();
    if (!member) throw new Error("seed: member");
    await bootstrapRewardEpochs(
      db,
      {
        communityId: community.id,
        payload: buildRewardConfigPayload(rubric),
        opensAt: T0,
        proposedBy: "test",
      },
      { clock: later(-3_600_000) },
    );
    const routes = memberRoutes({
      db,
      identity: {
        verify: async () => "did:privy:fixture",
        currentUser: async () => ({
          id: "did:privy:fixture",
          linked_accounts: [{ type: "telegram", telegram_user_id: "1" }],
        }),
      },
      chatMember: async () => ({ status: "member" }),
      rulesTestWeb: true,
    });
    const attempt = () =>
      routes.request(`/communities/${community.mint}/rules-test`, {
        method: "POST",
        headers: {
          authorization: "Bearer fixture.payload.signature",
          "content-type": "application/json",
        },
        body: JSON.stringify({ test_id: TEST.id, answers: TEST.questions.map((q) => q.answer) }),
      });
    const first = await attempt();
    expect(first.status).toBe(200);
    const body = await first.json();
    expect(body).toMatchObject({ state: "graded", passed: true, pass: { passed: true } });
    expect(body.pass.passed_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);

    const gate = await passesBefore(db, {
      memberIds: [member.id],
      testId: TEST.id,
      before: new Date(Date.now() + 3_600_000),
    });
    expect(gate.get(member.id)).toBe(body.pass.passed_at);
    expect(await memberRulesTest(db, community.mint, SIGNED)).toMatchObject({
      state: "member",
      rules_test: { passed: true, passed_at: body.pass.passed_at },
    });
    expect((await (await attempt()).json()).pass.passed_at).toBe(body.pass.passed_at);
  });

  it("gives up on a held community lock in time, recording nothing", async () => {
    const [community] = await db
      .insert(communities)
      .values({
        mint: `RulesLock${randomUUID().slice(0, 8)}`,
        name: "Rules lock pg",
        telegramChatId: -BigInt(`0x${randomBytes(6).toString("hex")}`) - 1n,
        adminTelegramUserId: 7n,
        rubricVersion: rubric.version,
        rubric,
      })
      .returning();
    if (!community) throw new Error("seed: community");
    await bootstrapRewardEpochs(
      db,
      {
        communityId: community.id,
        payload: buildRewardConfigPayload(rubric),
        opensAt: T0,
        proposedBy: "test",
      },
      { clock: later(-3_600_000) },
    );
    const routes = memberRoutes({
      db,
      identity: {
        verify: async () => "did:privy:fixture",
        currentUser: async () => ({
          id: "did:privy:fixture",
          linked_accounts: [{ type: "telegram", telegram_user_id: "2" }],
        }),
      },
      chatMember: async () => ({ status: "member" }),
      rulesTestWeb: true,
    });
    let locked!: () => void;
    const holding = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = db.transaction(async (tx) => {
      await tx
        .select({ id: communities.id })
        .from(communities)
        .where(eq(communities.id, community.id))
        .for("no key update");
      locked();
      await new Promise((resolve) => setTimeout(resolve, 4000));
    });
    await holding;
    const started = Date.now();
    const response = await routes.request(`/communities/${community.mint}/rules-test`, {
      method: "POST",
      headers: {
        authorization: "Bearer fixture.payload.signature",
        "content-type": "application/json",
      },
      body: JSON.stringify({ test_id: TEST.id, answers: TEST.questions.map((q) => q.answer) }),
    });
    expect(response.status).toBe(503);
    expect(Date.now() - started).toBeLessThan(3500);
    await holder;
    const written = await db
      .select()
      .from(rulesTestPasses)
      .where(eq(rulesTestPasses.communityId, community.id));
    expect(written).toEqual([]);
    const [created] = await db.select().from(members).where(eq(members.communityId, community.id));
    expect(created).toBeUndefined();
  });
});
