import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { type Prompt, RubricSchema } from "@hyphae/core";
import { type Db, schema, tasks } from "@hyphae/db";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readRaids } from "../http/read-raids.js";
import { readContribution, readContributions } from "../http/read-service.js";
import { loadScoreTarget } from "../jobs/score-route.js";
import { ensureMember } from "../member-journey/ensure-member.js";
import { activeRaids } from "../raid-alerts/alerts.js";
import { buildRewardConfigPayload } from "./config.js";
import { strandedCopyChecks } from "./copy.js";
import { effectiveResults } from "./effective.js";
import { runEvaluation } from "./evaluation.js";
import { strandedWork } from "./recovery.js";
import { later, seedRewardLane, T0 } from "./test-db.js";

// Deploy order: an API image built from this commit may run before Cisco applies migration 0024.
// Every path it takes with the daily-post switch off must then work exactly as before: no query
// may name a 0024 table or column. This database is migrated through 0023 only.
const MIGRATIONS = fileURLToPath(new URL("../../../../packages/db/drizzle", import.meta.url));

function migrationsThrough0023(): string {
  const dir = mkdtempSync(join(tmpdir(), "hyphae-0023-"));
  mkdirSync(join(dir, "meta"));
  for (const name of readdirSync(MIGRATIONS)) {
    if (name.endsWith(".sql") && !name.startsWith("0024")) {
      copyFileSync(join(MIGRATIONS, name), join(dir, name));
    }
  }
  for (const name of readdirSync(join(MIGRATIONS, "meta"))) {
    if (name !== "_journal.json" && !name.startsWith("0024")) {
      copyFileSync(join(MIGRATIONS, "meta", name), join(dir, "meta", name));
    }
  }
  const journal = JSON.parse(readFileSync(join(MIGRATIONS, "meta", "_journal.json"), "utf8"));
  journal.entries = journal.entries.filter((e: { idx: number }) => e.idx < 24);
  writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify(journal));
  return dir;
}

let client: PGlite;
let db: Db;
beforeAll(async () => {
  client = new PGlite();
  db = drizzle(client, { schema }) as unknown as Db;
  await migrate(db as never, { migrationsFolder: migrationsThrough0023() });
});
afterAll(async () => client.close());

const quality = {
  score: 80,
  rubricHits: [{ key: "context_fit", met: true, note: "specific" }],
  flags: [],
  aiSlop: { patterns: [], templateRhythm: false },
  reasoning: "Specific to the post and adds a checked result.",
};

describe("an image running before migration 0024", () => {
  it("has no 0024 objects in this database", async () => {
    const tables = (await db.execute(
      sql`select table_name as name from information_schema.tables where table_name in ('daily_posts', 'daily_post_reach', 'organic_members')`,
    )) as unknown as { rows: unknown[] };
    expect(tables.rows).toEqual([]);
  });

  it("admits, scores, sweeps, reads and counts raids exactly as before", async () => {
    const lane = await seedRewardLane(db);
    const intake = await lane.admitOne();
    const calls: Prompt[] = [];
    const result = await runEvaluation(
      db,
      { communityId: lane.community.id, target: { contributionId: intake.contributionId } },
      {
        model: "test:fake",
        call: async (prompt) => {
          calls.push(prompt);
          return { output: quality, latencyMs: 1, costMicroUsd: 1 };
        },
        horizonMs: 300_000,
        clock: later(2 * 60_000),
      },
    );
    expect(result).toMatchObject({
      status: "completed",
      decision: { multiplierBps: 10_000, pointUnits: 80n * 10_000n * 10_000n },
    });
    expect(result.status === "completed" && result.decision.explanation).toBe(
      "Specific to the post and adds a checked result.",
    );

    const now = new Date(T0.getTime() + 3_600_000);
    const work = await strandedWork(db, { now, graceMs: 600_000 });
    expect(await strandedCopyChecks(db, { now, graceMs: 600_000 })).toEqual([]);
    expect(work.notifications.map((n) => n.contributionId)).toEqual([intake.contributionId]);
    expect(await loadScoreTarget(db, intake.contributionId)).toMatchObject({
      messageId: expect.any(Number),
    });
    const effective = await effectiveResults(db, {
      communityId: lane.community.id,
      epochId: intake.epochId,
    });
    expect(effective.entries).toHaveLength(1);
    // The public reads of that work, which look for a withdrawn daily post only among Organic's.
    const page = await readContribution(db, intake.contributionId, now);
    expect(page?.state).toBe("counted");
    expect(page).not.toHaveProperty("withdrawn");
    const list = await readContributions(
      db,
      lane.community.mint,
      page?.epoch.index ?? 0,
      { offset: 0, limit: 50 },
      now,
    );
    expect(list?.contributions.map((c) => c.id)).toEqual([intake.contributionId]);

    const [raid] = await db
      .insert(tasks)
      .values({
        communityId: lane.community.id,
        kind: "raid",
        status: "open",
        targetUrl: "https://x.com/a/status/1",
        opensAt: T0,
        closesAt: new Date(T0.getTime() + 86_400_000),
      })
      .returning();
    expect((await activeRaids(db, lane.community.id, now)).map((r) => r.id)).toEqual([raid?.id]);
    expect((await readRaids(db, lane.community.mint, now))?.raids).toHaveLength(1);
    const again = await ensureMember(db, {
      communityId: lane.community.id,
      telegramUserId: lane.member.telegramUserId,
      telegramUsername: null,
    });
    expect(again.id).toBe(lane.member.id);
  });

  it("scores Telegram work under a pinned MYCEL 1.4.0 without reading the daily-post tables", async () => {
    // The documented order activates 1.4.0 only after 0024; this is the order going wrong.
    const daily = RubricSchema.parse(
      JSON.parse(
        readFileSync(new URL("../../../../docs/rubrics/mycel-1.4.0.json", import.meta.url), "utf8"),
      ),
    );
    const lane = await seedRewardLane(db, buildRewardConfigPayload(daily, { copy: true }));
    const intake = await lane.admitOne();
    const result = await runEvaluation(
      db,
      { communityId: lane.community.id, target: { contributionId: intake.contributionId } },
      {
        model: "test:fake",
        call: async () => ({ output: quality, latencyMs: 1, costMicroUsd: 1 }),
        horizonMs: 300_000,
        clock: later(2 * 60_000),
      },
    );
    expect(result).toMatchObject({ status: "completed", decision: { multiplierBps: 10_000 } });
    expect(result.status === "completed" && result.decision.explanation).toBe(
      "Specific to the post and adds a checked result.",
    );
    // The recovery sweep's copy-check list asks nothing of the missing tables.
    expect(
      await strandedCopyChecks(db, { now: new Date(T0.getTime() + 3_600_000), graceMs: 600_000 }),
    ).toEqual([]);
  });
});
