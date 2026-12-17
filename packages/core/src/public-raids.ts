import { z } from "zod";

// A linked public post, never an arbitrary URL or provider-supplied HTML.
export function publicXPost(value: string | null): { url: string; handle: string | null } | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    const match = /^\/([A-Za-z0-9_]{1,15})\/status\/([0-9]{1,19})\/?$/.exec(url.pathname);
    if (
      url.protocol !== "https:" ||
      ![
        "x.com",
        "www.x.com",
        "mobile.x.com",
        "twitter.com",
        "www.twitter.com",
        "mobile.twitter.com",
      ].includes(url.hostname) ||
      url.username ||
      url.password ||
      url.port ||
      !match
    )
      return null;
    return {
      url: `https://x.com/${match[1]}/status/${match[2]}`,
      handle: match[1]?.toLowerCase() === "i" ? null : (match[1] as string),
    };
  } catch {
    return null;
  }
}

// The end of a raid's full-credit window: the reward timing measures from the raid's opening in
// whole milliseconds and gives full credit while the elapsed time is at most the pinned
// fullCreditUntilMs; after it, timing credit decays to zero at zeroCreditAtMs.
export function fullCreditUntil(opensAt: Date, fullCreditUntilMs: number): Date {
  if (!Number.isSafeInteger(fullCreditUntilMs) || fullCreditUntilMs < 0)
    throw new RangeError("fullCreditUntilMs must be a non-negative safe integer");
  return new Date(opensAt.getTime() + fullCreditUntilMs);
}

const timestamp = z.iso.datetime({ precision: null });
export const PublicRaidSchema = z.strictObject({
  id: z.uuid(),
  status: z.enum(["open", "scheduled", "closed", "cancelled"]),
  // Added inside v1: an older api omits them. `raid` is an X post raid; `open` is the
  // community's daily-post task for the day (no post, no Telegram submission, no timing).
  kind: z.enum(["raid", "open"]).optional(),
  // From the reward configuration pinned to the epoch the raid opened in; null when there is none,
  // and for a cancelled raid.
  full_credit_until: timestamp.nullable().optional(),
  opens_at: timestamp,
  closes_at: timestamp,
  brief: z.string().max(2000),
  post: z
    .strictObject({
      url: z.string().refine((value) => publicXPost(value)?.url === value),
      handle: z
        .string()
        .regex(/^[A-Za-z0-9_]{1,15}$/)
        .nullable(),
      text: z.string().max(1500).nullable(),
    })
    .nullable(),
});
export const PublicRaidsSchema = z.strictObject({
  community: z.strictObject({ mint: z.string().regex(/^[A-Za-z0-9]{1,64}$/) }),
  reward_intake: z.enum(["open", "paused"]),
  raids: z.array(PublicRaidSchema).max(26),
  as_of: timestamp,
});
export type PublicRaid = z.infer<typeof PublicRaidSchema>;
export type PublicRaids = z.infer<typeof PublicRaidsSchema>;

export function clipRaidText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let result = "";
  for (const character of text) {
    if (result.length + character.length > limit - 1) break;
    result += character;
  }
  return `${result}…`;
}
