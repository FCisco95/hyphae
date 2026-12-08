import { type Db, rewardConfigs, rulesTestPasses } from "@hyphae/db";
import { and, eq } from "drizzle-orm";
import { type RulesTest, rulesTestFor } from "../payout/rules-test.js";
import { isoUs } from "../pg.js";
import { latestEpoch, RewardConfigPayload } from "../rewards/config.js";

// The test for the rules pinned by the community's latest epoch: the one members are earning in
// now, or the next one once it is materialized; the same test /rules hands out in Telegram.
export async function currentRulesTest(
  db: Db,
  communityId: string,
): Promise<RulesTest | undefined> {
  const epoch = await latestEpoch(db, communityId);
  if (!epoch?.rewardConfigId) return undefined;
  const [config] = await db
    .select({ payload: rewardConfigs.payload })
    .from(rewardConfigs)
    .where(eq(rewardConfigs.id, epoch.rewardConfigId));
  const payload = RewardConfigPayload.safeParse(config?.payload);
  return payload.success ? rulesTestFor(payload.data.rubric) : undefined;
}

// The member's own pass of one test, in A3's microsecond form.
export async function memberPass(
  db: Db,
  input: { communityId: string; memberId: string; testId: string },
): Promise<{ passed: boolean; passed_at: string | null }> {
  const [pass] = await db
    .select({ passedAt: isoUs(rulesTestPasses.passedAt) })
    .from(rulesTestPasses)
    .where(
      and(
        eq(rulesTestPasses.communityId, input.communityId),
        eq(rulesTestPasses.memberId, input.memberId),
        eq(rulesTestPasses.testId, input.testId),
      ),
    );
  return pass ? { passed: true, passed_at: pass.passedAt } : { passed: false, passed_at: null };
}

// The member's own pass of the test that the rules pinned by the community's latest epoch require,
// the same test /rules hands out; null when those rules have no test. A pass is not a payout
// verdict: the gate also needs it before the epoch's close.
export async function rulesTestStatus(
  db: Db,
  communityId: string,
  memberId: string,
): Promise<{ passed: boolean; passed_at: string | null } | null> {
  const test = await currentRulesTest(db, communityId);
  if (!test) return null;
  return memberPass(db, { communityId, memberId, testId: test.id });
}
