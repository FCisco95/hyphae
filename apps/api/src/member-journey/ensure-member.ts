import { communities, type Db, members, organicMembers } from "@hyphae/db";
import { and, eq } from "drizzle-orm";

export type Member = typeof members.$inferSelect;

// The member row for a Telegram user, created without a wallet on first use, so a member can earn
// before linking (ruled 2026-10-07); payment still needs a wallet signed before the close. The
// caller has already checked that the user is in the community's group. Concurrent first calls
// settle on the (community, Telegram user) unique index.
export async function ensureMember(
  db: Db,
  input: { communityId: string; telegramUserId: bigint; telegramUsername: string | null },
): Promise<Member> {
  await db
    .insert(members)
    .values({
      communityId: input.communityId,
      telegramUserId: input.telegramUserId,
      telegramUsername: input.telegramUsername,
      wallet: null,
      linkMethod: null,
      linkedAt: null,
    })
    .onConflictDoNothing({ target: [members.communityId, members.telegramUserId] });
  const member = await db.query.members.findFirst({
    where: and(
      eq(members.communityId, input.communityId),
      eq(members.telegramUserId, input.telegramUserId),
    ),
  });
  if (!member) throw new Error("ensureMember: no member row after insert");
  return member;
}

// The member an Organic user's daily posts are credited to in a community, if any yet.
export async function findOrganicMember(
  db: Db,
  input: { communityId: string; organicUserId: string },
): Promise<Member | undefined> {
  const [linked] = await db
    .select({ member: members })
    .from(organicMembers)
    .innerJoin(members, eq(members.id, organicMembers.memberId))
    .where(
      and(
        eq(organicMembers.communityId, input.communityId),
        eq(organicMembers.organicUserId, input.organicUserId),
      ),
    );
  return linked?.member;
}

// The member Organic's daily posts are credited to: known by the Organic user id alone
// (organic_members), created without a Telegram account or a wallet on the first post. Organic is
// trusted for the id only because its requests are signed. The community row's NO KEY UPDATE lock
// (the reward lock, already held inside a daily-post admission) serializes first posts, so the
// member row and its Organic link are written once, together.
export async function ensureOrganicMember(
  db: Db,
  input: { communityId: string; organicUserId: string },
): Promise<Member> {
  return db.transaction(async (tx) => {
    await tx
      .select({ id: communities.id })
      .from(communities)
      .where(eq(communities.id, input.communityId))
      .for("no key update");
    const linked = await findOrganicMember(tx, input);
    if (linked) return linked;
    const [member] = await tx
      .insert(members)
      .values({
        communityId: input.communityId,
        telegramUserId: null,
        wallet: null,
        linkMethod: null,
        linkedAt: null,
      })
      .returning();
    if (!member) throw new Error("ensureOrganicMember: member insert returned nothing");
    await tx.insert(organicMembers).values({
      communityId: input.communityId,
      organicUserId: input.organicUserId,
      memberId: member.id,
    });
    return member;
  });
}
