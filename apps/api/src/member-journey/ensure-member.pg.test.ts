import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  communities,
  createDb,
  members,
  memberWalletLinks,
  organicMembers,
  tasks,
} from "@hyphae/db";
import { consumeWalletProof, createVerificationRequest, parseProjectId } from "@organichub/verify";
import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openLinkSession, resolveLinkSession } from "../link/session.js";
import { createLinkStore } from "../link/store.js";
import { testTenant as tenant, testWallet } from "../link/test-wallet.js";
import { rubric } from "../rewards/test-db.js";
import { ensureMember, ensureOrganicMember } from "./ensure-member.js";

const url = process.env.HYPHAE_TEST_PG_URL;
if (!url) throw new Error("Use disposable test:pg runner");
const a = createDb(url);
const b = createDb(url);
beforeAll(async () => {
  await migrate(a, {
    migrationsFolder: fileURLToPath(new URL("../../../../packages/db/drizzle", import.meta.url)),
  });
});
afterAll(async () => {
  await Promise.all([a.$client.end(), b.$client.end()]);
});

async function community() {
  const [row] = await a
    .insert(communities)
    .values({
      mint: `Earn${randomUUID()}`,
      name: "Earn first",
      telegramChatId: -BigInt(`7${Date.now()}${Math.floor(Math.random() * 1000)}`),
      adminTelegramUserId: 7n,
      rubricVersion: rubric.version,
      rubric,
    })
    .returning();
  if (!row) throw new Error("community");
  return row;
}

describe("earn first on real Postgres", () => {
  it("two first submissions at once make one member", async () => {
    const c = await community();
    const input = { communityId: c.id, telegramUserId: 610n, telegramUsername: null };
    const [x, y] = await Promise.all([ensureMember(a, input), ensureMember(b, input)]);
    expect(x.id).toBe(y.id);
  });

  it("a wallet link racing a first submission links that member instead of refusing", async () => {
    const c = await community();
    const userId = 611n;
    const token = await openLinkSession(a, {
      communityId: c.id,
      telegramUserId: userId,
      telegramUsername: "u",
    });
    const found = await resolveLinkSession(a, token);
    if (!found) throw new Error("session");
    const { store, refusal } = createLinkStore(a, {
      communityId: c.id,
      linkSessionId: found.session.id,
      telegramUserId: userId,
      telegramUsername: "u",
      tenant,
    });
    const identity = { projectId: parseProjectId(c.id), userId: String(userId) };
    const w = await testWallet();
    const req = await createVerificationRequest(store, identity, w.address, tenant);

    // The first submission's insert holds the (community, user) key, uncommitted, while the link
    // transaction runs; the link must wait for it, then link that row.
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    let inserted: () => void = () => {};
    const insertedSignal = new Promise<void>((r) => {
      inserted = r;
    });
    const submission = b.transaction(async (tx) => {
      await ensureMember(tx, { communityId: c.id, telegramUserId: userId, telegramUsername: null });
      inserted();
      await held;
    });
    await insertedSignal;
    const linking = consumeWalletProof(
      store,
      identity,
      { ...req, signature: await w.sign(req.message) },
      tenant,
    );
    await new Promise((r) => setTimeout(r, 300));
    release();
    await submission;
    await linking;

    expect(refusal()).toBeUndefined();
    const rows = await a
      .select()
      .from(members)
      .where(and(eq(members.communityId, c.id), eq(members.telegramUserId, userId)));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ wallet: w.address, linkMethod: "signature" });
    const links = await a
      .select()
      .from(memberWalletLinks)
      .where(eq(memberWalletLinks.memberId, rows[0]?.id ?? ""));
    expect(links.map((l) => [l.wallet, l.method, l.validTo])).toEqual([
      [w.address, "signature", null],
    ]);
  });
});

describe("migration 0024 on real Postgres", () => {
  it("two first daily posts at once make one Organic member", async () => {
    const c = await community();
    const organicUserId = randomUUID();
    const [x, y] = await Promise.all([
      ensureOrganicMember(a, { communityId: c.id, organicUserId }),
      ensureOrganicMember(b, { communityId: c.id, organicUserId }),
    ]);
    expect(x.id).toBe(y.id);
    expect(x.telegramUserId).toBeNull();
    const links = await a.select().from(organicMembers).where(eq(organicMembers.communityId, c.id));
    expect(links).toHaveLength(1);
  });

  it("an Organic member and a Telegram member live side by side", async () => {
    const c = await community();
    const tg = await ensureMember(a, {
      communityId: c.id,
      telegramUserId: 612n,
      telegramUsername: null,
    });
    const org = await ensureOrganicMember(a, { communityId: c.id, organicUserId: randomUUID() });
    expect(tg.id).not.toBe(org.id);
    expect(org.telegramUserId).toBeNull();
  });

  it("allows one daily-post task per community and UTC day, and leaves raids and older briefs alone", async () => {
    const c = await community();
    const day = new Date("2026-12-17T00:00:00.000Z");
    const open = {
      communityId: c.id,
      kind: "open" as const,
      status: "open" as const,
      brief: "Daily post",
      opensAt: day,
      closesAt: new Date(day.getTime() + 86_400_000),
    };
    await a.insert(tasks).values(open);
    await expect(a.insert(tasks).values(open)).rejects.toHaveProperty(
      "cause.message",
      expect.stringContaining("tasks_daily_post_day"),
    );
    await a.insert(tasks).values({ ...open, kind: "raid" });
    await a.insert(tasks).values({ ...open, kind: "raid" });
    // An older open brief with a post or an announcement is not a daily-post task.
    await a.insert(tasks).values({ ...open, targetUrl: "https://x.com/a/status/1" });
    await a.insert(tasks).values({ ...open, telegramMessageId: 9 });
  });
});
