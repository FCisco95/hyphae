import { members, rulesTestPasses } from "@hyphae/db";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildRewardConfigPayload } from "../rewards/config.js";
import { createTestDb, rubric, seedCommunity, seedRewardLane, T0 } from "../rewards/test-db.js";
import { organicSignature } from "./hmac.js";
import { integrationRoutes } from "./routes.js";
import { memberRulesTest, OrganicRulesTestSchema } from "./rules-test.js";

const KEY = { id: "organic-test", secret: "k".repeat(48) };
const NOW = new Date(T0.getTime() + 3_600_000);
const PASSED = "11111111111111111111111111111111";
const NOT_PASSED = "So11111111111111111111111111111111111111112";
const PASTED = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ELSEWHERE = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const UNKNOWN = "Vote111111111111111111111111111111111111111";

let t: Awaited<ReturnType<typeof createTestDb>>;
let main: Awaited<ReturnType<typeof seedRewardLane>>;
let other: Awaited<ReturnType<typeof seedRewardLane>>;
let untested: Awaited<ReturnType<typeof seedRewardLane>>;
let bare: Awaited<ReturnType<typeof seedCommunity>>;

async function member(
  communityId: string,
  telegramUserId: bigint,
  wallet: string,
  linkMethod: "paste" | "signature",
) {
  const [row] = await t.db
    .insert(members)
    .values({ communityId, telegramUserId, wallet, linkMethod })
    .returning();
  if (!row) throw new Error("fixture member");
  return row;
}
async function pass(communityId: string, memberId: string, passedAt: Date) {
  await t.db
    .insert(rulesTestPasses)
    .values({ communityId, memberId, testId: "mycel-rules-1", passedAt });
}

beforeAll(async () => {
  t = await createTestDb();
  main = await seedRewardLane(t.db);
  other = await seedRewardLane(t.db);
  untested = await seedRewardLane(t.db, buildRewardConfigPayload({ ...rubric, version: "9.9.9" }));
  bare = await seedCommunity(t.db);
  const c = main.community.id;
  const passed = await member(c, 501n, PASSED, "signature");
  await pass(c, passed.id, new Date("2026-10-08T09:30:00.123Z"));
  await member(c, 502n, NOT_PASSED, "signature");
  const pasted = await member(c, 503n, PASTED, "paste");
  await pass(c, pasted.id, new Date("2026-10-08T10:00:00Z"));
  await member(c, 504n, ELSEWHERE, "signature");
  // The same wallet passed in another community: that pass is not this community's.
  const away = await member(other.community.id, 504n, ELSEWHERE, "signature");
  await pass(other.community.id, away.id, new Date("2026-10-08T11:00:00Z"));
  const plain = await member(untested.community.id, 505n, PASSED, "signature");
  await pass(untested.community.id, plain.id, new Date("2026-10-08T12:00:00Z"));
  await member(bare.community.id, 506n, PASSED, "signature");
});
afterAll(async () => t.close());

function app(key: typeof KEY | null = KEY, nowMs = NOW.getTime()) {
  return new Hono().route(
    "/v1/integrations",
    integrationRoutes({
      key,
      postRaid: async () => {
        throw new Error("not under test");
      },
      memberRulesTest: (mint, wallet) => memberRulesTest(t.db, mint, wallet, () => NOW),
      now: () => nowMs,
    }),
  );
}

const pathOf = (mint: string, wallet: string) =>
  `/v1/integrations/communities/${mint}/members/${wallet}/rules-test`;
function read(
  mint: string,
  wallet: string,
  opts: {
    app?: Hono;
    ts?: number;
    secret?: string;
    keyId?: string;
    sign?: string;
    query?: string;
  } = {},
) {
  const ts = String(Math.floor((opts.ts ?? NOW.getTime()) / 1000));
  const path = pathOf(mint, wallet);
  const sig = organicSignature(opts.secret ?? KEY.secret, "GET", opts.sign ?? path, ts, "");
  return (opts.app ?? app()).request(path + (opts.query ?? ""), {
    headers: { authorization: `Organic-HMAC keyId=${opts.keyId ?? KEY.id}, ts=${ts}, sig=${sig}` },
  });
}
async function ok(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return OrganicRulesTestSchema.parse(await response.json());
}

describe("the signed rules-test read", () => {
  it("serves a signed member's pass of the test the current rules require", async () => {
    expect(await ok(await read(main.community.mint, PASSED))).toEqual({
      community: { mint: main.community.mint },
      wallet: PASSED,
      state: "member",
      rules_test: { passed: true, passed_at: "2026-10-08T09:30:00.123000Z" },
      as_of: NOW.toISOString(),
    });
  });

  it("says not passed for a signed member without a pass", async () => {
    const body = await ok(await read(main.community.mint, NOT_PASSED));
    expect(body).toMatchObject({ state: "member", rules_test: { passed: false, passed_at: null } });
  });

  it("never lends a pass from another community to the same wallet", async () => {
    const body = await ok(await read(main.community.mint, ELSEWHERE));
    expect(body).toMatchObject({ state: "member", rules_test: { passed: false, passed_at: null } });
    const away = await ok(await read(other.community.mint, ELSEWHERE));
    expect(away).toMatchObject({ state: "member", rules_test: { passed: true } });
  });

  it("answers not_linked for a pasted wallet, even with a pass, and for an unknown one", async () => {
    for (const wallet of [PASTED, UNKNOWN]) {
      const body = await ok(await read(main.community.mint, wallet));
      expect(body).toEqual({
        community: { mint: main.community.mint },
        wallet,
        state: "not_linked",
        as_of: NOW.toISOString(),
      });
    }
  });

  it("serves null when the current rules have no test, or no epoch pins rules", async () => {
    for (const mint of [untested.community.mint, bare.community.mint]) {
      const body = await ok(await read(mint, PASSED));
      expect(body).toMatchObject({ state: "member", rules_test: null });
    }
  });

  it("answers 404 for a mint that is not a community", async () => {
    const r = await read("NoSuchMint", PASSED);
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: "not_found" });
  });

  it("refuses an unsigned, wrongly signed, re-pointed or stale request with 401", async () => {
    const mint = main.community.mint;
    const unsigned = await app().request(pathOf(mint, PASSED));
    expect(unsigned.status).toBe(401);
    expect(await unsigned.json()).toEqual({ error: "unauthorized" });
    for (const r of [
      await read(mint, PASSED, { secret: "x".repeat(48) }),
      await read(mint, PASSED, { keyId: "someone-else" }),
      // A signature for one wallet never reads another.
      await read(mint, PASSED, { sign: pathOf(mint, NOT_PASSED) }),
    ]) {
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual({ error: "unauthorized" });
    }
    const stale = await read(mint, PASSED, { ts: NOW.getTime() - 61_000 });
    expect(stale.status).toBe(401);
    expect(await stale.json()).toEqual({ error: "stale_request" });
  });

  it("checks the signature before the parameters, so an unsigned caller learns nothing", async () => {
    const r = await app().request(pathOf("bad-mint!", "0OIl"));
    expect(r.status).toBe(401);
  });

  it("refuses everything without a configured key", async () => {
    const r = await read(main.community.mint, PASSED, { app: app(null) });
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ error: "not_configured" });
  });

  it("answers 400 for a signed request with a malformed wallet or a query string", async () => {
    const mint = main.community.mint;
    for (const r of [
      await read(mint, "0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl"),
      // Base58 that does not decode to 32 bytes.
      await read(mint, "1".repeat(44)),
      await read(mint, PASSED, { query: "?member=all" }),
    ]) {
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual({ error: "bad_request" });
    }
  });

  it("limits each key to a burst of 120 reads, refilled at 300 a minute", async () => {
    let clock = NOW.getTime();
    const limited = new Hono().route(
      "/v1/integrations",
      integrationRoutes({
        key: KEY,
        postRaid: async () => {
          throw new Error("not under test");
        },
        memberRulesTest: async () => null,
        now: () => clock,
      }),
    );
    const mint = main.community.mint;
    for (let i = 0; i < 120; i += 1)
      expect((await read(mint, PASSED, { app: limited, ts: clock })).status).toBe(404);
    const refused = await read(mint, PASSED, { app: limited, ts: clock });
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("3");
    // An unsigned caller spends nothing and is still told 401, not 429.
    expect((await limited.request(pathOf(mint, PASSED))).status).toBe(401);
    clock += 200;
    expect((await read(mint, PASSED, { app: limited, ts: clock })).status).toBe(404);
  });

  it("matches the fixed vector given to Organic for a signed GET", () => {
    const path =
      "/v1/integrations/communities/MintExample1/members/11111111111111111111111111111111/rules-test";
    expect(
      organicSignature("hyphae-organic-test-key-0123456789abcdef", "GET", path, "1765213200", ""),
    ).toBe("75c55788e2968fd732ab384800017c5cead2b8eebf91026907a673dfb67ca7bf");
  });

  it("serves no member id, Telegram id, handle or key", async () => {
    const text = JSON.stringify(await (await read(main.community.mint, PASSED)).json());
    for (const secret of ["501", "member_id", "telegram", KEY.id, KEY.secret])
      expect(text).not.toContain(secret);
  });
});
