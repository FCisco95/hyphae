import { isAddress } from "@solana/kit";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { tokenBucket } from "../member-auth/limits.js";
import type { DailyPostService } from "./daily-posts.js";
import {
  DailyPostRequestSchema,
  DailyPostRetractionSchema,
  ReachSnapshotSchema,
} from "./daily-posts-contract.js";
import { type OrganicKey, verifyOrganic } from "./hmac.js";
import { type PostRaidResult, type RaidRequest, RaidRequestSchema } from "./raids.js";
import type { OrganicRulesTest } from "./rules-test.js";

const MINT = /^[A-Za-z0-9]{1,64}$/;
const MAX_BODY_BYTES = 16 * 1024;
const headers = { "Cache-Control": "no-store" };

// Server-to-server calls from Organic, mounted at /v1/integrations. Every request is signed
// (hmac.ts); without a configured key every route refuses everything.
export function integrationRoutes(deps: {
  key: OrganicKey | null;
  postRaid(mint: string, keyId: string, request: RaidRequest): Promise<PostRaidResult>;
  memberRulesTest(mint: string, wallet: string): Promise<OrganicRulesTest | null>;
  // The daily-post routes; null while DAILY_POSTS_ENABLED is off, and then each answers 404
  // `not_enabled` before anything else, signed or not.
  dailyPosts?: DailyPostService | null;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  const app = new Hono();
  // Per key, so a leaked key cannot sweep the public leaderboard's wallets quickly.
  const rulesTestAllowed = tokenBucket({ capacity: 120, refillPerMinute: 300, now });
  // Per key, shared by the four daily-post routes (contract: 60 in a burst, 120 a minute).
  const dailyPostAllowed = tokenBucket({ capacity: 60, refillPerMinute: 120, now });
  // The signature is checked before any parameter, so an unsigned caller learns nothing.
  const signed = (c: Context, body: Uint8Array) => {
    if (!deps.key) return { refusal: c.json({ error: "not_configured" }, 503, headers) } as const;
    const url = new URL(c.req.url);
    const verdict = verifyOrganic(
      deps.key,
      {
        authorization: c.req.header("authorization"),
        method: c.req.method,
        path: url.pathname,
        body,
      },
      now(),
    );
    if (!verdict.ok)
      return {
        refusal: c.json(
          { error: verdict.reason === "stale" ? "stale_request" : "unauthorized" },
          401,
          headers,
        ),
      } as const;
    return { keyId: verdict.keyId, url } as const;
  };
  app.post(
    "/communities/:mint/raids",
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) => c.json({ error: "bad_request" }, 413, headers),
    }),
    async (c) => {
      const body = new Uint8Array(await c.req.arrayBuffer());
      const verdict = signed(c, body);
      if ("refusal" in verdict) return verdict.refusal;
      const mint = c.req.param("mint");
      if (verdict.url.search !== "" || !MINT.test(mint))
        return c.json({ error: "bad_request" }, 400, headers);
      let json: unknown;
      try {
        json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
      } catch {
        return c.json({ error: "bad_request" }, 400, headers);
      }
      const request = RaidRequestSchema.safeParse(json);
      if (!request.success) return c.json({ error: "bad_request" }, 400, headers);
      const result = await deps.postRaid(mint, verdict.keyId, request.data);
      if (result.status === 201) return c.json(result.body, 201, headers);
      return c.json({ error: result.error }, result.status, headers);
    },
  );
  // Whether the member with this signed wallet passed the rules test. Organic asks only for its
  // own signed-in member's linked wallet; nothing here lists members.
  // A GET is signed over the empty body, and a body sent anyway is never read.
  app.get("/communities/:mint/members/:wallet/rules-test", async (c) => {
    const verdict = signed(c, new Uint8Array());
    if ("refusal" in verdict) return verdict.refusal;
    const mint = c.req.param("mint");
    const wallet = c.req.param("wallet");
    if (verdict.url.search !== "" || !MINT.test(mint) || !isAddress(wallet))
      return c.json({ error: "bad_request" }, 400, headers);
    if (!rulesTestAllowed(verdict.keyId))
      return c.json({ error: "unavailable" }, 429, { ...headers, "Retry-After": "3" });
    const result = await deps.memberRulesTest(mint, wallet);
    if (!result) return c.json({ error: "not_found" }, 404, headers);
    return c.json(result, 200, headers);
  });
  const dailyPosts = deps.dailyPosts ?? null;
  const dailySwitch: MiddlewareHandler = async (c, next) => {
    if (!dailyPosts) return c.json({ error: "not_enabled" }, 404, headers);
    await next();
  };
  const dailyBody = bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => c.json({ error: "bad_request" }, 413, headers),
  });
  // Signed, a well-formed mint (and contribution id), no query string, and inside the key's rate.
  const dailyGate = (c: Context, body: Uint8Array) => {
    const verdict = signed(c, body);
    if ("refusal" in verdict) return { refusal: verdict.refusal } as const;
    const mint = c.req.param("mint") ?? "";
    const id = c.req.param("contribution_id");
    if (
      verdict.url.search !== "" ||
      !MINT.test(mint) ||
      (id !== undefined && !z.uuid().safeParse(id).success)
    )
      return { refusal: c.json({ error: "bad_request" }, 400, headers) } as const;
    if (!dailyPostAllowed(verdict.keyId))
      return {
        refusal: c.json({ error: "unavailable" }, 429, { ...headers, "Retry-After": "1" }),
      } as const;
    return { keyId: verdict.keyId, mint, id: id ?? "" } as const;
  };
  const jsonOf = (body: Uint8Array): unknown => {
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      return undefined;
    }
  };
  const answer = (
    c: Context,
    result:
      | { status: 200 | 201; body: unknown }
      | { status: 400 | 403 | 404 | 409 | 503; error: string },
  ) =>
    "body" in result
      ? c.json(result.body as object, result.status, headers)
      : c.json({ error: result.error }, result.status, headers);

  app.post("/communities/:mint/daily-posts", dailySwitch, dailyBody, async (c) => {
    const body = new Uint8Array(await c.req.arrayBuffer());
    const gate = dailyGate(c, body);
    if ("refusal" in gate) return gate.refusal;
    const request = DailyPostRequestSchema.safeParse(jsonOf(body));
    if (!request.success) return c.json({ error: "bad_request" }, 400, headers);
    return answer(
      c,
      await (dailyPosts as DailyPostService).post(gate.mint, gate.keyId, request.data),
    );
  });
  app.post(
    "/communities/:mint/daily-posts/:contribution_id/reach",
    dailySwitch,
    dailyBody,
    async (c) => {
      const body = new Uint8Array(await c.req.arrayBuffer());
      const gate = dailyGate(c, body);
      if ("refusal" in gate) return gate.refusal;
      const snapshot = ReachSnapshotSchema.safeParse(jsonOf(body));
      if (!snapshot.success) return c.json({ error: "bad_request" }, 400, headers);
      return answer(
        c,
        await (dailyPosts as DailyPostService).reach(gate.mint, gate.id, snapshot.data),
      );
    },
  );
  // Organic withdraws a forwarded post before its score (daily-posts-contract.ts).
  app.post(
    "/communities/:mint/daily-posts/:contribution_id/retract",
    dailySwitch,
    dailyBody,
    async (c) => {
      const body = new Uint8Array(await c.req.arrayBuffer());
      const gate = dailyGate(c, body);
      if ("refusal" in gate) return gate.refusal;
      const retraction = DailyPostRetractionSchema.safeParse(jsonOf(body));
      if (!retraction.success) return c.json({ error: "bad_request" }, 400, headers);
      return answer(
        c,
        await (dailyPosts as DailyPostService).retract(gate.mint, gate.id, retraction.data),
      );
    },
  );
  // Signed over the empty body; a body sent anyway is never read.
  app.get("/communities/:mint/daily-posts/:contribution_id", dailySwitch, async (c) => {
    const gate = dailyGate(c, new Uint8Array());
    if ("refusal" in gate) return gate.refusal;
    return answer(c, await (dailyPosts as DailyPostService).status(gate.mint, gate.id));
  });

  app.notFound((c) => c.json({ error: "not_found" }, 404, headers));
  app.onError((err, c) => {
    // The path and the error's class only: no request body, key or driver detail.
    console.error(JSON.stringify({ integration: c.req.routePath, error: err.name }));
    return c.json({ error: "unavailable" }, 503, headers);
  });
  return app;
}
