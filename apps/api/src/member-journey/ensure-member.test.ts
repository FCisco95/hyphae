import { members, organicMembers } from "@hyphae/db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, seedCommunity } from "../rewards/test-db.js";
import { ensureMember, ensureOrganicMember } from "./ensure-member.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.close();
});

describe("ensureMember", () => {
  it("creates a member without a wallet the first time, then returns the same row", async () => {
    const { community } = await seedCommunity(t.db);
    const input = { communityId: community.id, telegramUserId: 501n, telegramUsername: "ana" };
    const first = await ensureMember(t.db, input);
    expect(first).toMatchObject({
      telegramUserId: 501n,
      telegramUsername: "ana",
      wallet: null,
      linkMethod: null,
      linkedAt: null,
    });
    const again = await ensureMember(t.db, input);
    expect(again.id).toBe(first.id);
    const rows = await t.db
      .select()
      .from(members)
      .where(and(eq(members.communityId, community.id), eq(members.telegramUserId, 501n)));
    expect(rows).toHaveLength(1);
  });

  it("returns a linked member unchanged", async () => {
    const { community, member } = await seedCommunity(t.db);
    const found = await ensureMember(t.db, {
      communityId: community.id,
      telegramUserId: member.telegramUserId,
      telegramUsername: null,
    });
    expect(found).toMatchObject({ id: member.id, wallet: member.wallet, linkMethod: "paste" });
  });

  it("settles concurrent first submissions on one row", async () => {
    const { community } = await seedCommunity(t.db);
    const input = { communityId: community.id, telegramUserId: 502n, telegramUsername: null };
    const [a, b] = await Promise.all([ensureMember(t.db, input), ensureMember(t.db, input)]);
    expect(a.id).toBe(b.id);
  });

  it("refuses a half-linked row: wallet, method and link time are set together", async () => {
    const { community } = await seedCommunity(t.db);
    await expect(
      t.db.insert(members).values({
        communityId: community.id,
        telegramUserId: 504n,
        wallet: null,
        linkMethod: "signature",
        linkedAt: null,
      }),
    ).rejects.toThrow();
  });
});

describe("ensureOrganicMember (migration 0024)", () => {
  const organicUserId = "6f1c2b9a-3d4e-4f50-8a61-7b8c9d0e1f23";
  const linksOf = (communityId: string) =>
    t.db.select().from(organicMembers).where(eq(organicMembers.communityId, communityId));

  it("creates a member known only by the Organic user id, then returns the same row", async () => {
    const { community } = await seedCommunity(t.db);
    const first = await ensureOrganicMember(t.db, { communityId: community.id, organicUserId });
    expect(first).toMatchObject({
      telegramUserId: null,
      telegramUsername: null,
      wallet: null,
      linkMethod: null,
      linkedAt: null,
    });
    const [again, racing] = await Promise.all([
      ensureOrganicMember(t.db, { communityId: community.id, organicUserId }),
      ensureOrganicMember(t.db, { communityId: community.id, organicUserId }),
    ]);
    expect(again.id).toBe(first.id);
    expect(racing.id).toBe(first.id);
    expect(await linksOf(community.id)).toMatchObject([{ organicUserId, memberId: first.id }]);
  });

  it("keeps one Organic user apart per community", async () => {
    const one = await seedCommunity(t.db);
    const two = await seedCommunity(t.db);
    const a = await ensureOrganicMember(t.db, { communityId: one.community.id, organicUserId });
    const b = await ensureOrganicMember(t.db, { communityId: two.community.id, organicUserId });
    expect(a.id).not.toBe(b.id);
  });

  it("refuses a second link for the same Organic user or the same member", async () => {
    const { community, member } = await seedCommunity(t.db);
    const linked = await ensureOrganicMember(t.db, { communityId: community.id, organicUserId });
    await expect(
      t.db
        .insert(organicMembers)
        .values({ communityId: community.id, organicUserId, memberId: member.id }),
    ).rejects.toThrow();
    await expect(
      t.db.insert(organicMembers).values({
        communityId: community.id,
        organicUserId: "0b0f8f4e-7a43-4c39-9d4e-5d7c1f7d2a11",
        memberId: linked.id,
      }),
    ).rejects.toThrow();
  });

  it("leaves Telegram members as they were", async () => {
    const { community, member } = await seedCommunity(t.db);
    const found = await ensureMember(t.db, {
      communityId: community.id,
      telegramUserId: member.telegramUserId,
      telegramUsername: null,
    });
    expect(found).toMatchObject({ id: member.id, telegramUserId: member.telegramUserId });
    expect(await linksOf(community.id)).toEqual([]);
  });
});
