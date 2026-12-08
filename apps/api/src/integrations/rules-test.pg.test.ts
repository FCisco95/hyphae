import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { communities, createDb, members } from "@hyphae/db";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recordPass } from "../payout/rules-test.js";
import { bootstrapRewardEpochs, buildRewardConfigPayload } from "../rewards/config.js";
import { later, rubric, T0 } from "../rewards/test-db.js";
import { memberRulesTest } from "./rules-test.js";

// The rules-test read through postgres-js, the production driver (scripts/test-pg.sh): the
// signed-wallet lookup and the microsecond pass time written by the bot's own recordPass.
const url = process.env.HYPHAE_TEST_PG_URL;
if (!url) throw new Error("Use the disposable test:pg runner");
const db = createDb(url);
const SIGNED = "11111111111111111111111111111111";
const PASTED = "So11111111111111111111111111111111111111112";

beforeAll(async () => {
  await migrate(db, {
    migrationsFolder: fileURLToPath(new URL("../../../../packages/db/drizzle", import.meta.url)),
  });
});
afterAll(async () => {
  await db.$client.end();
});

async function seed() {
  const [community] = await db
    .insert(communities)
    .values({
      mint: `RulesPg${randomUUID().slice(0, 8)}`,
      name: "Rules pg",
      telegramChatId: -BigInt(`0x${randomBytes(6).toString("hex")}`) - 1n,
      adminTelegramUserId: 7n,
      rubricVersion: rubric.version,
      rubric,
    })
    .returning();
  if (!community) throw new Error("seed: community");
  const rows = await db
    .insert(members)
    .values([
      { communityId: community.id, telegramUserId: 1n, wallet: SIGNED, linkMethod: "signature" },
      { communityId: community.id, telegramUserId: 2n, wallet: PASTED, linkMethod: "paste" },
    ])
    .returning();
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
  return { community, members: rows };
}

describe("the rules-test read on Postgres", () => {
  it("serves the signed member's pass in microseconds and nothing for a pasted wallet", async () => {
    const { community, members: rows } = await seed();
    const before = await memberRulesTest(db, community.mint, SIGNED);
    expect(before).toMatchObject({
      state: "member",
      rules_test: { passed: false, passed_at: null },
    });
    for (const member of rows) {
      await recordPass(db, {
        communityId: community.id,
        memberId: member.id,
        testId: "mycel-rules-1",
      });
    }
    const after = await memberRulesTest(db, community.mint, SIGNED);
    expect(after?.state === "member" && after.rules_test?.passed).toBe(true);
    const passedAt = after?.state === "member" ? after.rules_test?.passed_at : null;
    expect(passedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
    expect(await memberRulesTest(db, community.mint, PASTED)).toMatchObject({
      state: "not_linked",
    });
    expect(await memberRulesTest(db, `${community.mint}x`, SIGNED)).toBeNull();
  });
});
