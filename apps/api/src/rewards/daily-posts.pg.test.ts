import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { canonicalJson, RubricSchema } from "@hyphae/core";
import { communities, createDb, dailyPosts, organicMembers, tasks } from "@hyphae/db";
import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DailyPostRequest } from "../integrations/daily-posts-contract.js";
import { sha256Hex } from "../integrations/hmac.js";
import { bootstrapRewardEpochs, buildRewardConfigPayload } from "./config.js";
import { admitDailyPost } from "./daily-posts.js";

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

const send = (db: typeof a, communityId: string, req: DailyPostRequest) =>
  admitDailyPost(db, {
    communityId,
    keyId: "organic-test",
    request: req,
    requestHash: sha256Hex(canonicalJson(req)),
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
