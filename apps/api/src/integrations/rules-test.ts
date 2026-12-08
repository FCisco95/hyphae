import { RulesTestStatusSchema } from "@hyphae/core";
import { communities, type Db, members } from "@hyphae/db";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { rulesTestStatus } from "../member-auth/rules-status.js";

const common = {
  community: z.strictObject({ mint: z.string().regex(/^[A-Za-z0-9]{1,64}$/) }),
  wallet: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/),
  as_of: z.iso.datetime(),
};

// Organic asks for the member it has already tied to a wallet by signature; Hyphae answers for
// the member of this community whose current link to that wallet is signed. A pasted link is
// anyone's claim, so it reads as not_linked, never as another member's pass.
export const OrganicRulesTestSchema = z.discriminatedUnion("state", [
  z.strictObject({
    ...common,
    state: z.literal("member"),
    rules_test: RulesTestStatusSchema.nullable(),
  }),
  z.strictObject({ ...common, state: z.literal("not_linked") }),
]);

export type OrganicRulesTest = z.infer<typeof OrganicRulesTestSchema>;

// Null when no community has this mint. A pass is not a payout verdict: the gate also needs it
// before the epoch's close.
export async function memberRulesTest(
  db: Db,
  mint: string,
  wallet: string,
  now: () => Date = () => new Date(),
): Promise<OrganicRulesTest | null> {
  const [community] = await db
    .select({ id: communities.id, mint: communities.mint })
    .from(communities)
    .where(eq(communities.mint, mint))
    .limit(1);
  if (!community) return null;
  const answer = { community: { mint: community.mint }, wallet, as_of: now().toISOString() };
  const [member] = await db
    .select({ id: members.id })
    .from(members)
    .where(
      and(
        eq(members.communityId, community.id),
        eq(members.wallet, wallet),
        eq(members.linkMethod, "signature"),
      ),
    )
    .limit(1);
  if (!member) return OrganicRulesTestSchema.parse({ ...answer, state: "not_linked" });
  return OrganicRulesTestSchema.parse({
    ...answer,
    state: "member",
    rules_test: await rulesTestStatus(db, community.id, member.id),
  });
}
