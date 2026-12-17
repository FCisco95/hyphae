import { z } from "zod";

// Daily posts (Cisco, 2026-12-17): a member's own original X post about the coin, checked and
// forwarded by Organic, scored here. A rubric that carries this block takes them; one without it
// scores exactly as before. The numbers are Cisco's rules, fixed so a rubric file cannot bend them:
// a different curve, window or cap is a code change and a new rubric version.
export const DailyPostRulesSchema = z.strictObject({
  // Reach bonus from impressions: each tenfold of (1 + impressions / base) adds bpsPerTenfold,
  // linear inside a tenfold, never above maxBps. No snapshot is 10000 bps: no bonus, no penalty.
  reachBaseImpressions: z.literal(100),
  reachBpsPerTenfold: z.literal(10_000),
  reachMaxBps: z.literal(30_000),
  // A post is scored this long after its admission, with the latest reach snapshot held by then,
  // or this margin before its epoch closes if that is sooner.
  scoreAfterMinutes: z.literal(1_440),
  closeMarginMinutes: z.literal(120),
});
export type DailyPostRules = z.infer<typeof DailyPostRulesSchema>;

export const RubricSchema = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  community: z.string().min(1),
  // The coin's ticker, without "$". A daily post must name it as a cashtag.
  ticker: z
    .string()
    .regex(/^[A-Z][A-Z0-9]{0,14}$/)
    .optional(),
  guidelines: z.string().min(20),
  criteria: z
    .array(
      z.object({
        key: z.string().regex(/^[a-z_]+$/),
        label: z.string(),
        weight: z.number().min(0).max(1),
        description: z.string(),
      }),
    )
    .min(1),
  timing: z.object({
    // Minutes after a raid opens: full credit until fullUntil, linear to zero at zeroAt.
    fullUntil: z.number().int().positive(),
    zeroAt: z.number().int().positive(),
  }),
  stakeWeight: z.enum(["none", "sqrt"]),
  minHoldUnits: z.string().regex(/^\d+$/), // base units as decimal string
  weeklyCapLamports: z.string().regex(/^\d+$/).optional(),
  // No member takes more than this share of an epoch's net pot; the excess stays in the pot.
  // Absent, the P10 cap applies (25%, 15% from 20 paid contributors).
  memberCapBps: z.literal(1_000).optional(),
  dailyPost: DailyPostRulesSchema.optional(),
  proposalAcceptThreshold: z.number().int().min(0).max(100),
});
export type Rubric = z.infer<typeof RubricSchema>;

// The cashtag test both the intake and the eval use: "$" and the ticker, any case, not followed
// by a letter, digit or underscore ("$MYCEL," and "$mycel." count; "$MYCELX" does not).
export function namesTicker(text: string, ticker: string): boolean {
  const escaped = ticker.replace(/[^A-Za-z0-9]/g, "");
  return new RegExp(`(^|[^A-Za-z0-9_$])\\$${escaped}(?![A-Za-z0-9_])`, "i").test(text);
}
