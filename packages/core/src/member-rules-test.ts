import { z } from "zod";
import { RulesTestStatusSchema } from "./member-account.js";

// The rules test on the web: the same test, questions and grading as /rules in Telegram, for the
// signed-in member's own row. The questions go out without their answers; the answers and the
// reasons come back only with a graded attempt, as the Telegram result shows them.
const common = {
  community: z.strictObject({ mint: z.string().regex(/^[A-Za-z0-9]{1,64}$/), name: z.string() }),
  as_of: z.iso.datetime(),
};
const TestId = z.string().regex(/^[a-z0-9-]{1,13}$/);
const Question = z.strictObject({
  text: z.string().min(1),
  options: z.array(z.string().min(1)).min(2).max(4),
});
// Who may not take it yet, or why there is nothing to take: the same answers for both routes.
const blocked = [
  z.strictObject({ ...common, state: z.literal("telegram_required") }),
  z.strictObject({ ...common, state: z.literal("join_required") }),
  // The rules pinned by the community's latest epoch have no test.
  z.strictObject({ ...common, state: z.literal("no_test") }),
] as const;

export const MemberRulesTestSchema = z.discriminatedUnion("state", [
  ...blocked,
  z.strictObject({
    ...common,
    state: z.literal("ready"),
    test: z.strictObject({ id: TestId, questions: z.array(Question).min(1).max(12) }),
    // The member's record: a pass of this test, whenever it was made.
    pass: RulesTestStatusSchema,
  }),
]);

export const RulesTestAttemptSchema = z.strictObject({
  test_id: TestId,
  answers: z.array(z.number().int().min(0).max(3)).min(1).max(12),
});

export const RulesTestResultSchema = z.discriminatedUnion("state", [
  ...blocked,
  // The attempt was for another test than the community's current one: reload and start again.
  z.strictObject({ ...common, state: z.literal("stale") }),
  z
    .strictObject({
      ...common,
      state: z.literal("graded"),
      correct: z.number().int().min(0),
      total: z.number().int().min(1).max(12),
      passed: z.boolean(),
      review: z
        .array(
          z.strictObject({
            correct: z.boolean(),
            answer: z.string().min(1),
            why: z.string().min(1),
          }),
        )
        .min(1)
        .max(12),
      // The record after this attempt: the first pass counts, and a later attempt changes nothing.
      pass: RulesTestStatusSchema,
    })
    .refine(
      (value) =>
        value.review.length === value.total &&
        value.correct <= value.total &&
        value.passed === (value.correct === value.total) &&
        (!value.passed || value.pass.passed),
    ),
]);

export type MemberRulesTest = z.infer<typeof MemberRulesTestSchema>;
export type RulesTestAttempt = z.infer<typeof RulesTestAttemptSchema>;
export type RulesTestResult = z.infer<typeof RulesTestResultSchema>;
