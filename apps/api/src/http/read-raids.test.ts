import { PublicRaidsSchema } from "@hyphae/core";
import { communities, raidLifecycleEvents, tasks } from "@hyphae/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { DAILY_TASK_BRIEF } from "../rewards/daily-posts.js";
import { createTestDb, seedCommunity, seedRewardLane, T0 } from "../rewards/test-db.js";
import { readRaids } from "./read-raids.js";
import { readRoutes } from "./routes.js";

const now = new Date("2026-10-09T18:00:00Z");
let t: Awaited<ReturnType<typeof createTestDb>>;
let mint: string;
let communityId: string;
let cancelledId: string;
beforeAll(async () => {
  t = await createTestDb();
  const first = await seedCommunity(t.db);
  const other = await seedCommunity(t.db);
  mint = first.community.mint;
  communityId = first.community.id;
  const base = {
    communityId,
    kind: "raid" as const,
    opensAt: new Date("2026-10-09T17:00:00Z"),
    closesAt: new Date("2026-10-09T20:00:00Z"),
    targetUrl: "https://twitter.com/owner/status/123?s=20",
    targetText: "Actual public post",
    brief: "Explain your approach",
    telegramMessageId: 12345,
    proposalReasoning: "private review",
  };
  const rows = await t.db
    .insert(tasks)
    .values([
      { ...base, status: "open" },
      { ...base, status: "open", opensAt: new Date("2026-10-09T19:00:00Z") },
      { ...base, status: "open", closesAt: now },
      {
        ...base,
        status: "closed",
        targetUrl: "https://x.com/removed/status/999",
        targetText: "Removed content",
        brief: "Removed instructions",
      },
      { ...base, status: "proposed" },
      { ...base, status: "rejected" },
      { ...base, status: "open", kind: "open" },
      { ...base, status: "open", communityId: other.community.id },
      { ...base, status: "open", targetUrl: "javascript:alert(1)" },
    ])
    .returning();
  cancelledId = rows[3]?.id as string;
  await t.db.insert(raidLifecycleEvents).values({
    communityId,
    taskId: cancelledId,
    actorTelegramUserId: 7n,
    action: "cancelled",
    reason: "private cancellation reason",
    telegramMessageId: 9999,
  });
});
afterAll(async () => t.close());

it("serves only this community's approved raids with safe post URLs and no private metadata", async () => {
  const body = PublicRaidsSchema.parse(await readRaids(t.db, mint, now));
  expect(body.raids).toHaveLength(5);
  expect(body.raids.map((raid) => raid.status).sort()).toEqual([
    "cancelled",
    "closed",
    "open",
    "open",
    "scheduled",
  ]);
  expect(body.raids.find((raid) => raid.id === cancelledId)?.status).toBe("cancelled");
  expect(body.raids.find((raid) => raid.id === cancelledId)?.post).toBeNull();
  expect(body.raids.find((raid) => raid.id === cancelledId)?.brief).toBe("");
  expect(body.raids.find((raid) => raid.status === "scheduled")?.post).toBeNull();
  expect(
    body.raids
      .filter((raid) => raid.post !== null)
      .every((raid) => raid.post?.url === "https://x.com/owner/status/123"),
  ).toBe(true);
  expect(body.raids.filter((raid) => raid.post === null)).toHaveLength(3);
  const serialized = JSON.stringify(body);
  for (const privateValue of [
    "telegram",
    "proposal",
    "actor",
    "idempotency",
    "private review",
    "private cancellation",
    "12345",
    "javascript:",
    "Removed content",
    "Removed instructions",
    "removed/status/999",
  ])
    expect(serialized).not.toContain(privateValue);
});
it("applies the normal anonymous per-IP rate limit to the raid route", async () => {
  const app = readRoutes({
    db: t.db,
    clock: async () => now,
    limit: { limit: 1, windowMs: 60_000, now: () => 0 },
  });
  const request = () =>
    app.request(`/communities/${mint}/raids`, { headers: { "fly-client-ip": "192.0.2.1" } });
  expect((await request()).status).toBe(200);
  const limited = await request();
  expect(limited.status).toBe(429);
  expect(limited.headers.get("retry-after")).toBe("60");
});
it("marks expiry at the exact deadline and respects early close/cancellation without writing records", async () => {
  const body = PublicRaidsSchema.parse(
    await readRaids(t.db, mint, new Date("2026-10-09T20:00:00Z")),
  );
  expect(body.raids.every((raid) => raid.status === "closed" || raid.status === "cancelled")).toBe(
    true,
  );
  const records = await t.db
    .select({ status: tasks.status })
    .from(tasks)
    .where(eq(tasks.communityId, communityId));
  expect(records.filter((row) => row.status === "open")).toHaveLength(5);
});
it("distinguishes an unknown community and a pause from an empty raid list", async () => {
  expect(await readRaids(t.db, "UnknownMint", now)).toBeNull();
  await t.db
    .update(communities)
    .set({ rewardIntakePausedAt: now })
    .where(eq(communities.id, communityId));
  expect((await readRaids(t.db, mint, now))?.reward_intake).toBe("paused");
  const empty = await seedCommunity(t.db);
  expect((await readRaids(t.db, empty.community.mint, now))?.raids).toEqual([]);
});
it("publishes a GET-only bounded read route, validates the mint, and returns honest not-found", async () => {
  const app = readRoutes({ db: t.db, clock: async () => now });
  const response = await app.request(`/communities/${mint}/raids`);
  expect(response.status).toBe(200);
  PublicRaidsSchema.parse(await response.json());
  expect(response.headers.get("cache-control")).toBe("public, max-age=15");
  expect((await app.request("/communities/UnknownMint/raids")).status).toBe(404);
  expect((await app.request("/communities/bad-mint/raids")).status).toBe(400);
  expect((await app.request(`/communities/${mint}/raids`, { method: "POST" })).status).toBe(404);
});
it("adds only kind and full_credit_until to each raid", async () => {
  const body = PublicRaidsSchema.parse(await readRaids(t.db, mint, now));
  for (const raid of body.raids) {
    expect(Object.keys(raid).sort()).toEqual(
      [
        "brief",
        "closes_at",
        "full_credit_until",
        "id",
        "kind",
        "opens_at",
        "post",
        "status",
      ].sort(),
    );
    expect(raid.kind).toBe("raid");
    // This community has no epoch, so no pinned timing to compute from.
    expect(raid.full_credit_until).toBeNull();
  }
});
it("computes full credit from the timing pinned to the epoch the raid opened in", async () => {
  const lane = await seedRewardLane(t.db);
  const base = {
    communityId: lane.community.id,
    kind: "raid" as const,
    status: "open" as const,
    targetUrl: "https://x.com/owner/status/321",
    brief: "",
    telegramMessageId: 1,
  };
  const inside = new Date(T0.getTime() + 3_600_000 + 456);
  const rows = await t.db
    .insert(tasks)
    .values([
      { ...base, opensAt: inside, closesAt: new Date(inside.getTime() + 48 * 3_600_000) },
      {
        ...base,
        opensAt: new Date(T0.getTime() - 3_600_000),
        closesAt: new Date(T0.getTime() + 47 * 3_600_000),
      },
    ])
    .returning();
  const body = PublicRaidsSchema.parse(
    await readRaids(t.db, lane.community.mint, new Date(T0.getTime() + 2 * 3_600_000)),
  );
  const byId = new Map(body.raids.map((r) => [r.id, r]));
  // test-db pins fullUntil 360 minutes.
  expect(byId.get(rows[0]?.id as string)?.full_credit_until).toBe(
    new Date(inside.getTime() + 360 * 60_000).toISOString().replace("Z", "000Z"),
  );
  // Opened before the first epoch: no pinned timing applies.
  expect(byId.get(rows[1]?.id as string)?.full_credit_until).toBeNull();
});
it("serves no full-credit time for a cancelled raid", async () => {
  const body = PublicRaidsSchema.parse(await readRaids(t.db, mint, now));
  expect(body.raids.find((raid) => raid.id === cancelledId)?.full_credit_until).toBeNull();
});
it("serves the day's daily-post task beside the raids, with its own kind and no timing", async () => {
  const lane = await seedRewardLane(t.db);
  const day = 86_400_000;
  const today = new Date(Math.floor((T0.getTime() + day) / day) * day);
  const daily = {
    communityId: lane.community.id,
    kind: "open" as const,
    status: "open" as const,
    brief: DAILY_TASK_BRIEF,
  };
  const [current] = await t.db
    .insert(tasks)
    .values([
      { ...daily, opensAt: today, closesAt: new Date(today.getTime() + day) },
      { ...daily, opensAt: new Date(today.getTime() - day), closesAt: today },
    ])
    .returning();
  const at = new Date(today.getTime() + 3_600_000);
  const body = PublicRaidsSchema.parse(await readRaids(t.db, lane.community.mint, at));
  // Only today's task: a closed day is not a recent raid.
  expect(body.raids).toEqual([
    {
      id: current?.id,
      status: "open",
      kind: "open",
      opens_at: today.toISOString().replace("Z", "000Z"),
      closes_at: new Date(today.getTime() + day).toISOString().replace("Z", "000Z"),
      // A daily post has no timing decay, so no full-credit deadline.
      full_credit_until: null,
      brief: DAILY_TASK_BRIEF,
      post: null,
    },
  ]);
});
