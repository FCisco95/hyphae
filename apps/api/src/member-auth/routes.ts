import { timingSafeEqual } from "node:crypto";
import {
  MemberAccountSchema,
  MemberRulesTestSchema,
  RulesTestAttemptSchema,
  RulesTestResultSchema,
} from "@hyphae/core";
import { communities, type Db, members } from "@hyphae/db";
import { and, eq, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { isMemberStatus } from "../bot/membership.js";
import { ensureMember } from "../member-journey/ensure-member.js";
import { grade, recordPass } from "../payout/rules-test.js";
import { telegramIdentity } from "./identity.js";
import { tokenBucket } from "./limits.js";
import type { MemberIdentityProvider } from "./privy.js";
import { currentRulesTest, memberPass, rulesTestStatus } from "./rules-status.js";
import { ipBucketKey } from "./visitor.js";

const GroupMembership = z
  .object({
    status: z.enum(["member", "administrator", "creator", "restricted", "left", "kicked"]),
    is_member: z.boolean().optional(),
  })
  .refine((value) => value.status !== "restricted" || value.is_member !== undefined);

const MAX_ATTEMPT_BYTES = 2048;
// How long a rules-test attempt's body may take to arrive.
const BODY_DEADLINE_MS = 2000;
// An attempt whose answers do not fit the current test: the caller's error, a 400.
class InvalidAttempt extends Error {}
// An attempt's write: at most this long from its start to its commit, else it rolls back; the
// community lock is waited for at most WRITE_LOCK_MS and any statement runs at most
// WRITE_STATEMENT_MS. At most WRITE_CONCURRENCY attempts hold a connection at once.
const WRITE_BUDGET_MS = 2500;
const WRITE_LOCK_MS = 1500;
const WRITE_STATEMENT_MS = 2000;
const WRITE_CONCURRENCY = 4;
// At most this many rules-test reads hold a connection at once, apart from the attempts.
const READ_CONCURRENCY = 4;

function permits(size: number): { take: () => boolean; give: () => void } {
  let held = 0;
  return {
    take: () => {
      if (held >= size) return false;
      held += 1;
      return true;
    },
    give: () => {
      held -= 1;
    },
  };
}

type Common = { community: { mint: string; name: string }; as_of: string };
// What the signed-in caller is in the selected community, resolved only from the verified token.
type Caller =
  | { state: "telegram_required" | "join_required" }
  | { state: "group_member"; telegramId: bigint };
type Found = {
  community: { id: string; mint: string; name: string };
  common: Common;
  caller: Caller;
  signal: AbortSignal;
};

export function memberRoutes({
  db,
  identity,
  chatMember,
  webToken,
  rulesTestWeb = false,
  now = () => new Date(),
}: {
  db: Db;
  identity?: MemberIdentityProvider;
  webToken?: string;
  chatMember?: (
    chatId: bigint,
    userId: bigint,
    signal: AbortSignal,
  ) => Promise<{ status: string; is_member?: boolean }>;
  // The rules test on the web (RULES_TEST_WEB_ENABLED). Off: its routes answer 404 not_enabled.
  rulesTestWeb?: boolean;
  now?: () => Date;
}): Hono {
  const app = new Hono();
  // /me keeps its own budgets; the rules test has separate ones, so taking it never limits /me.
  const meLimits = {
    ip: tokenBucket({ capacity: 30, refillPerMinute: 60 }),
    subject: tokenBucket({ capacity: 5, refillPerMinute: 20 }),
  };
  // The rules test's reads and attempts each have their own budgets and in-flight permits (each
  // request in flight may hold a database connection), so spent attempts never block reading the
  // record back, and neither ever limits /me.
  const rulesReadLimits = {
    ip: tokenBucket({ capacity: 30, refillPerMinute: 60 }),
    subject: tokenBucket({ capacity: 10, refillPerMinute: 30 }),
  };
  const rulesWriteLimits = {
    ip: tokenBucket({ capacity: 30, refillPerMinute: 60 }),
    subject: tokenBucket({ capacity: 10, refillPerMinute: 30 }),
  };
  const readPermits = permits(READ_CONCURRENCY);
  const writePermits = permits(WRITE_CONCURRENCY);
  const expectedWeb = webToken ? Buffer.from(webToken) : null;
  const headers = { "Cache-Control": "private, no-store", Vary: "Authorization" };
  app.use("*", async (c, next) => {
    c.header("Cache-Control", headers["Cache-Control"]);
    c.header("Vary", headers.Vary);
    await next();
  });
  app.onError((_, c) => c.json({ error: "unavailable" }, 503, headers));
  app.notFound((c) => c.json({ error: "not_found" }, 404, headers));

  // The checks every member route shares, in order: the mint and no caller selector, the visitor's
  // budget, an optional body check, configuration, the verified token, the subject's budget; then,
  // within 5 seconds, the community, the provider's current Telegram link and current group
  // membership. `work` builds the answer for a known community; null is a 404. It runs within the
  // same 5 seconds, unless `settle` is set: then it runs after them, to the end, so a write's
  // outcome is known before the reply. With `permit`, the request takes one before its first
  // database call (none left: 429) and gives it back only once every database call it started has
  // settled, even after a 503, so stalled requests cannot pile up on the pool.
  async function asMember<T>(
    c: Context,
    work: (found: Found) => Promise<T>,
    {
      limits,
      precheck,
      settle = false,
      permit,
    }: {
      limits: { ip: (key: string) => boolean; subject: (key: string) => boolean };
      precheck?: () => Promise<Response | undefined>;
      settle?: boolean;
      permit?: { take: () => boolean; give: () => void };
    },
  ): Promise<Response> {
    const mint = c.req.param("mint") ?? "";
    if (!/^[A-Za-z0-9]{1,64}$/.test(mint) || new URL(c.req.url).search !== "")
      return c.json({ error: "invalid_request" }, 400);
    // Fly overwrites this header at its edge. Off Fly all callers share the local budget.
    const credential = c.req.header("x-hyphae-web-token");
    const receivedWeb = credential && credential.length <= 4096 ? Buffer.from(credential) : null;
    const trustedWeb =
      expectedWeb &&
      receivedWeb &&
      expectedWeb.length === receivedWeb.length &&
      timingSafeEqual(expectedWeb, receivedWeb);
    // This credential attests only the proxy visitor; the user's app-bound token is still required.
    const ip = trustedWeb ? c.req.header("x-hyphae-visitor") : c.req.header("fly-client-ip");
    const key = ipBucketKey(ip);
    if (!limits.ip(key)) return c.json({ error: "unavailable" }, 429, { "Retry-After": "3" });
    const refused = await precheck?.();
    if (refused) return refused;
    if (!identity || !chatMember) return c.json({ error: "unavailable" }, 503);
    const authorization = c.req.header("authorization");
    if (!authorization || authorization.length > 4103)
      return c.json({ error: "unauthorized" }, 401);
    const token = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(
      authorization,
    )?.[1];
    if (!token) return c.json({ error: "unauthorized" }, 401);
    let subject: string;
    try {
      subject = await identity.verify(token);
    } catch {
      return c.json({ error: "unauthorized" }, 401);
    }
    if (!limits.subject(subject))
      return c.json({ error: "unavailable" }, 429, { "Retry-After": "3" });
    if (permit && !permit.take())
      return c.json({ error: "unavailable" }, 429, { "Retry-After": "3" });
    // Every piece of work this request starts, so the permit is given back after the last one.
    const started: Promise<unknown>[] = [];
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new Error("member_unavailable"));
      }, 5000);
    });
    try {
      const checks = (async (): Promise<{ value: T } | { found: Found } | null> => {
        const [community] = await db
          .select({
            id: communities.id,
            mint: communities.mint,
            name: communities.name,
            chatId: communities.telegramChatId,
          })
          .from(communities)
          .where(eq(communities.mint, mint))
          .limit(1);
        abort.signal.throwIfAborted();
        if (!community) return null;
        const common = {
          community: { mint: community.mint, name: community.name },
          as_of: now().toISOString(),
        };
        const found = async (caller: Caller) => {
          const f: Found = {
            community: { id: community.id, mint: community.mint, name: community.name },
            common,
            caller,
            signal: abort.signal,
          };
          return settle ? { found: f } : { value: await work(f) };
        };
        const user = await identity.currentUser(subject, abort.signal);
        abort.signal.throwIfAborted();
        const telegramId = telegramIdentity(user, subject);
        if (telegramId === null) return found({ state: "telegram_required" });
        const group = GroupMembership.parse(
          await chatMember(community.chatId, telegramId, abort.signal),
        );
        abort.signal.throwIfAborted();
        const status =
          group.is_member === undefined
            ? { status: group.status }
            : { status: group.status, is_member: group.is_member };
        if (!isMemberStatus(status)) return found({ state: "join_required" });
        return found({ state: "group_member", telegramId });
      })();
      started.push(checks);
      const result = await Promise.race([timeout, checks]);
      if (!result) return c.json({ error: "not_found" }, 404);
      if ("value" in result) return c.json(result.value);
      clearTimeout(timer);
      const settled = work({ ...result.found, signal: new AbortController().signal });
      started.push(settled);
      return c.json(await settled);
    } catch (error) {
      if (error instanceof InvalidAttempt) return c.json({ error: "invalid_request" }, 400);
      return c.json({ error: "unavailable" }, 503);
    } finally {
      clearTimeout(timer);
      abort.abort();
      // Only once the work has really ended: a query still pending keeps its permit. A wedged
      // database therefore leaves the rules test answering 429 (fail closed) until its queries end;
      // /me has no permit and is not affected. The attempt's own transaction bounds its lock wait
      // and statements (WRITE_LOCK_MS, WRITE_STATEMENT_MS).
      if (permit) void Promise.allSettled(started).then(permit.give);
    }
  }

  // The caller's member row in the community, if there is one. Never creates it.
  async function ownMember(found: Found, telegramId: bigint) {
    const [member] = await db
      .select({
        id: members.id,
        wallet: members.wallet,
        method: members.linkMethod,
        linkedAt: members.linkedAt,
      })
      .from(members)
      .where(
        and(eq(members.communityId, found.community.id), eq(members.telegramUserId, telegramId)),
      )
      .limit(1);
    found.signal.throwIfAborted();
    return member;
  }

  app.get("/communities/:mint/me", (c) =>
    asMember(
      c,
      async (found) => {
        const { common, caller } = found;
        if (caller.state !== "group_member")
          return MemberAccountSchema.parse({ ...common, state: caller.state });
        const member = await ownMember(found, caller.telegramId);
        if (!member)
          return MemberAccountSchema.parse({ ...common, state: "member_not_registered" });
        if (
          (member.wallet === null) !== (member.method === null) ||
          (member.wallet === null) !== (member.linkedAt === null)
        )
          throw new Error("member_unavailable");
        // Only this caller's own member row, resolved from the verified token above.
        const rulesTest = await rulesTestStatus(db, found.community.id, member.id);
        found.signal.throwIfAborted();
        return MemberAccountSchema.parse({
          ...common,
          state: "member",
          wallet: { address: member.wallet, status: member.method ?? "none" },
          rules_test: rulesTest,
        });
      },
      { limits: meLimits },
    ),
  );

  // The rules test on the web: the test /rules hands out in Telegram for the community's current
  // rules, for a member of its group. The questions go out without their answers.
  app.get("/communities/:mint/rules-test", (c) => {
    if (!rulesTestWeb) return c.json({ error: "not_enabled" }, 404);
    return asMember(
      c,
      async (found) => {
        const { common, caller } = found;
        if (caller.state !== "group_member")
          return MemberRulesTestSchema.parse({ ...common, state: caller.state });
        const test = await currentRulesTest(db, found.community.id);
        found.signal.throwIfAborted();
        if (!test) return MemberRulesTestSchema.parse({ ...common, state: "no_test" });
        const member = await ownMember(found, caller.telegramId);
        const pass = member
          ? await memberPass(db, {
              communityId: found.community.id,
              memberId: member.id,
              testId: test.id,
            })
          : { passed: false, passed_at: null };
        found.signal.throwIfAborted();
        return MemberRulesTestSchema.parse({
          ...common,
          state: "ready",
          test: {
            id: test.id,
            questions: test.questions.map((q) => ({ text: q.text, options: q.options })),
          },
          pass,
        });
      },
      { limits: rulesReadLimits, permit: readPermits },
    );
  });

  // An attempt, graded as in Telegram: all answers right is a pass, recorded with recordPass for
  // the caller's own member row (created without a wallet, as /rules does for a group member).
  // The test is read, graded and recorded in one transaction under the community lock, which
  // epoch rollover also takes, so a pass is only ever of the test the current rules require; and
  // the reply waits for that transaction, so it always tells what was recorded.
  app.post("/communities/:mint/rules-test", (c) => {
    if (!rulesTestWeb) return c.json({ error: "not_enabled" }, 404);
    let attempt: z.infer<typeof RulesTestAttemptSchema> | undefined;
    return asMember(
      c,
      async (found) => {
        const { common, caller } = found;
        const answers = attempt?.answers;
        if (!attempt || !answers) throw new Error("member_unavailable");
        if (caller.state !== "group_member")
          return RulesTestResultSchema.parse({ ...common, state: caller.state });
        const communityId = found.community.id;
        const telegramUserId = caller.telegramId;
        const testId = attempt.test_id;
        const began = Date.now();
        return await db.transaction(async (tx) => {
          await tx.execute(sql.raw(`set local lock_timeout = '${WRITE_LOCK_MS}ms'`));
          await tx.execute(sql.raw(`set local statement_timeout = '${WRITE_STATEMENT_MS}ms'`));
          // The community lock withCommunityLock takes, and epoch rollover with it.
          const [locked] = await tx
            .select({ id: communities.id })
            .from(communities)
            .where(eq(communities.id, communityId))
            .for("no key update");
          if (!locked) throw new Error("member_unavailable");
          const test = await currentRulesTest(tx, communityId);
          if (!test) return RulesTestResultSchema.parse({ ...common, state: "no_test" });
          // Only the test for the current rules: a pass of another test is not evidence.
          if (testId !== test.id) return RulesTestResultSchema.parse({ ...common, state: "stale" });
          let graded: { correct: number; passed: boolean };
          try {
            graded = grade(test, answers);
          } catch {
            throw new InvalidAttempt();
          }
          let memberId: string | undefined;
          if (graded.passed) {
            const member = await ensureMember(tx, {
              communityId,
              telegramUserId,
              telegramUsername: null,
            });
            await recordPass(tx, { communityId, memberId: member.id, testId: test.id });
            memberId = member.id;
          } else {
            const [member] = await tx
              .select({ id: members.id })
              .from(members)
              .where(
                and(
                  eq(members.communityId, communityId),
                  eq(members.telegramUserId, telegramUserId),
                ),
              )
              .limit(1);
            memberId = member?.id;
          }
          const pass = memberId
            ? await memberPass(tx, { communityId, memberId, testId: test.id })
            : { passed: false, passed_at: null };
          // Past the budget the caller may have stopped waiting: roll back, so a reply of
          // unavailable always means nothing was recorded.
          if (Date.now() - began > WRITE_BUDGET_MS) throw new Error("member_unavailable");
          return RulesTestResultSchema.parse({
            ...common,
            state: "graded",
            correct: graded.correct,
            total: test.questions.length,
            passed: graded.passed,
            review: test.questions.map((q, i) => ({
              correct: answers[i] === q.answer,
              answer: q.options[q.answer],
              why: q.why,
            })),
            pass,
          });
        });
      },
      {
        limits: rulesWriteLimits,
        settle: true,
        permit: writePermits,
        precheck: async () => {
          const refuse = () => c.json({ error: "invalid_request" }, 400);
          const type = c.req.header("content-type") ?? "";
          if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(type)) return refuse();
          const length = c.req.header("content-length");
          if (length !== undefined && !(Number(length) <= MAX_ATTEMPT_BYTES)) return refuse();
          const text = await boundedBody(c.req.raw.body);
          if (text === null) return refuse();
          let body: unknown;
          try {
            body = JSON.parse(text);
          } catch {
            return refuse();
          }
          const parsed = RulesTestAttemptSchema.safeParse(body);
          if (!parsed.success) return refuse();
          attempt = parsed.data;
          return undefined;
        },
      },
    );
  });
  return app;
}

// The body as text, read to at most MAX_ATTEMPT_BYTES within BODY_DEADLINE_MS, whatever its
// declared length; null when it is missing, longer, slower or not UTF-8.
async function boundedBody(body: ReadableStream<Uint8Array> | null): Promise<string | null> {
  if (!body) return null;
  const reader = body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), BODY_DEADLINE_MS);
  });
  const read = (async () => {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_ATTEMPT_BYTES) return null;
      chunks.push(value);
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  })().catch(() => null);
  try {
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
  }
}
