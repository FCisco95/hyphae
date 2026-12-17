import { z } from "zod";

// Fixed replies for comparing reward prompt versions (scripts/eval-reward-prompt.ts).
const Task = z.object({
  targetUrl: z.string(),
  targetAuthor: z.string(),
  targetText: z.string(),
  brief: z.string(),
});

export const Cases = z.object({
  tasks: z.record(z.string(), Task),
  cases: z.array(
    z.object({
      id: z.string(),
      // A daily post answers no task, so it has none.
      task: z.string().optional(),
      kind: z.enum(["reply", "quote", "post", "text"]),
      text: z.string(),
      // pass: must be credited (60 or more). zero: must be credited 0. any: shown, not judged.
      expect: z.enum(["pass", "zero", "any"]),
      // The rule the case exercises (shown only).
      rule: z.string().optional(),
      // The id of an earlier case this one copies: the code's copy rule zeroes it after scoring.
      copyOf: z.string().optional(),
    }),
  ),
});

export type Case = z.infer<typeof Cases>["cases"][number];

// What production credits: a copy of an earlier post is zeroed by code whatever the model says.
export const caseCredit = (c: Pick<Case, "copyOf">, modelCredited: number): number =>
  c.copyOf ? 0 : modelCredited;

export const judge = (expect: "pass" | "zero" | "any", credited: number): boolean =>
  expect === "any" || (expect === "pass" ? credited >= 60 : credited === 0);

// A count that is not a positive whole number would skip every case and still look like success.
export function parseRuns(value: string): number {
  const runs = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(runs) || runs < 1) {
    throw new Error(`--runs must be a positive whole number, got "${value}"`);
  }
  return runs;
}

export const exitCode = (r: { misses: number; errors: number }): 0 | 1 =>
  r.misses === 0 && r.errors === 0 ? 0 : 1;
