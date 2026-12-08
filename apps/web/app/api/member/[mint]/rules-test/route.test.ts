import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DELETE, GET, OPTIONS, PATCH, POST, PUT } from "./route.js";

const community = { mint: "MintA", name: "Fixture" };
const asOf = "2026-12-04T10:00:00.000Z";
const ready = {
  community,
  as_of: asOf,
  state: "ready",
  test: {
    id: "fixture-1",
    questions: [{ text: "Fixture question one?", options: ["Fixture A", "Fixture B"] }],
  },
  pass: { passed: false, passed_at: null },
};
const graded = {
  community,
  as_of: asOf,
  state: "graded",
  correct: 1,
  total: 1,
  passed: true,
  review: [{ correct: true, answer: "Fixture A", why: "Fixture reason." }],
  pass: { passed: true, passed_at: asOf },
};
const token = "fixture.payload.signature";
const origin = "https://web.test";
const context = { params: Promise.resolve({ mint: "MintA" }) };
const url = "https://web.test/api/member/MintA/rules-test";
const get = (cookie: string | null = `privy-token=${token}`, query = "") =>
  new Request(`${url}${query}`, { headers: cookie === null ? {} : { cookie } });
const post = (
  body: BodyInit | null = JSON.stringify({ test_id: "fixture-1", answers: [0] }),
  headers: Record<string, string | undefined> = {},
) => {
  const sent: Record<string, string> = {
    cookie: `privy-token=${token}`,
    origin,
    "content-type": "application/json",
  };
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) delete sent[name];
    else sent[name] = value;
  }
  return new Request(url, { method: "POST", body, headers: sent });
};
beforeEach(() => {
  vi.stubEnv("RULES_TEST_WEB_ENABLED", "on");
  vi.stubEnv("PRIVY_LOGIN_ENABLED", "on");
  vi.stubEnv("PRIVY_LOGIN_HOST", "web.test");
  vi.stubEnv("PRIVY_APP_ID", "fixture-only");
  vi.stubEnv("HYPHAE_API_URL", "https://fixture.test");
  vi.stubGlobal("fetch", async () => Response.json(ready));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
async function privateResponse(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("vary")).toBe("Cookie");
  expect(response.headers.get("access-control-allow-origin")).toBeNull();
  expect(response.headers.get("set-cookie")).toBeNull();
  const body = await response.json();
  expect(JSON.stringify(body)).not.toContain(token);
  return body;
}

describe("the flag and the sign-in switch", () => {
  it.each(["off", "", "ON", "true", "1"])(
    "answers 404 for both methods when the flag is %j",
    async (value) => {
      vi.stubEnv("RULES_TEST_WEB_ENABLED", value);
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      expect(await privateResponse(await GET(get(), context), 404)).toEqual({ error: "not_found" });
      expect(await privateResponse(await POST(post(), context), 404)).toEqual({
        error: "not_found",
      });
      for (const method of [PUT, PATCH, DELETE, OPTIONS])
        await privateResponse(await method(get()), 404);
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it("answers 404 when the flag is unset", async () => {
    vi.unstubAllEnvs();
    vi.stubEnv("PRIVY_LOGIN_ENABLED", "on");
    vi.stubEnv("PRIVY_LOGIN_HOST", "web.test");
    vi.stubEnv("PRIVY_APP_ID", "fixture-only");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await privateResponse(await GET(get(), context), 404);
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each(["off", ""])("answers 404 when member sign-in is %j", async (enabled) => {
    vi.stubEnv("PRIVY_LOGIN_ENABLED", enabled);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await privateResponse(await GET(get(), context), 404);
    await privateResponse(await POST(post(), context), 404);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("answers 404 on a host that is not the sign-in host", async () => {
    await privateResponse(
      await GET(
        new Request("https://preview.test/api/member/MintA/rules-test", {
          headers: { cookie: `privy-token=${token}` },
        }),
        context,
      ),
      404,
    );
  });
  it("answers other methods with 405 while on", async () => {
    for (const method of [PUT, PATCH, DELETE, OPTIONS]) {
      const response = await method(get());
      await privateResponse(response, 405);
      expect(response.headers.get("allow")).toBe("GET, POST");
    }
  });
});

describe("GET", () => {
  it("forwards to the rules-test upstream with the bearer token", async () => {
    let path: unknown;
    let init: RequestInit | undefined;
    vi.stubGlobal("fetch", async (input: unknown, options: RequestInit) => {
      path = input;
      init = options;
      return Response.json(ready);
    });
    expect(await privateResponse(await GET(get(), context), 200)).toEqual(ready);
    expect(path).toBe("https://fixture.test/member/v1/communities/MintA/rules-test");
    expect(init?.method).toBeUndefined();
    expect(init?.headers).toEqual({ Authorization: `Bearer ${token}` });
  });
  it("forwards a trusted visitor only with the server web credential", async () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("HYPHAE_API_TOKEN", "fixture-web-only");
    let headers: unknown;
    vi.stubGlobal("fetch", async (_input: unknown, init: RequestInit) => {
      headers = init.headers;
      return Response.json(ready);
    });
    await privateResponse(
      await GET(
        new Request(url, {
          headers: {
            cookie: `privy-token=${token}`,
            "x-real-ip": "198.51.100.1",
            "x-hyphae-web-token": "forged",
            "x-hyphae-visitor": "198.51.100.2",
          },
        }),
        context,
      ),
      200,
    );
    expect(headers).toEqual({
      Authorization: `Bearer ${token}`,
      "x-hyphae-web-token": "fixture-web-only",
      "x-hyphae-visitor": "198.51.100.1",
    });
  });
  it("reads only the intended access cookie", async () => {
    let headers: unknown;
    vi.stubGlobal("fetch", async (_input: unknown, init: RequestInit) => {
      headers = init.headers;
      return Response.json(ready);
    });
    await privateResponse(
      await GET(get(`other=secret; privy-token=${token}; privy-id-token=private`), context),
      200,
    );
    expect(headers).toEqual({ Authorization: `Bearer ${token}` });
  });
  it.each([
    null,
    "",
    "other=secret",
    "privy-token=invalid",
    `privy-token=${token}; privy-token=${token}`,
    `privy-token=${"x".repeat(4097)}`,
  ])("refuses missing, malformed or ambiguous credentials", async (cookie) => {
    await privateResponse(await GET(get(cookie), context), 401);
  });
  it("does not trust a browser bearer in place of the cookie", async () => {
    await privateResponse(
      await GET(new Request(url, { headers: { authorization: `Bearer ${token}` } }), context),
      401,
    );
  });
  it("refuses a query string and hostile mints before forwarding", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await privateResponse(await GET(get(`privy-token=${token}`, "?member=other"), context), 400);
    await privateResponse(
      await GET(get(), { params: Promise.resolve({ mint: "../private" }) }),
      400,
    );
    expect(fetch).not.toHaveBeenCalled();
  });
  it("stays unavailable with missing server configuration", async () => {
    vi.stubEnv("HYPHAE_API_URL", "");
    await privateResponse(await GET(get(), context), 503);
  });
  it.each([400, 401, 404, 429, 503])("reduces an upstream %s to a fixed error", async (status) => {
    vi.stubGlobal("fetch", async () =>
      Response.json({ error: "raw private profile", subject: "private" }, { status }),
    );
    const body = await privateResponse(await GET(get(), context), status === 429 ? 429 : status);
    expect(JSON.stringify(body)).not.toContain("private");
  });
  it("turns the API's not_enabled into the browser's not_found", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ error: "not_enabled" }, { status: 404 }));
    expect(await privateResponse(await GET(get(), context), 404)).toEqual({ error: "not_found" });
  });
  it("fails closed on an invalid upstream body", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ ...ready, member_id: "private" }));
    await privateResponse(await GET(get(), context), 503);
    vi.stubGlobal("fetch", async () => new Response("not json", { status: 200 }));
    await privateResponse(await GET(get(), context), 503);
    vi.stubGlobal("fetch", async () =>
      Response.json({ ...ready, community: { mint: "OtherMint", name: "Other" } }),
    );
    await privateResponse(await GET(get(), context), 503);
  });
});

describe("POST", () => {
  it("forwards the attempt to the rules-test upstream with the bearer token", async () => {
    let path: unknown;
    let init: RequestInit | undefined;
    vi.stubGlobal("fetch", async (input: unknown, options: RequestInit) => {
      path = input;
      init = options;
      return Response.json(graded);
    });
    expect(await privateResponse(await POST(post(), context), 200)).toEqual(graded);
    expect(path).toBe("https://fixture.test/member/v1/communities/MintA/rules-test");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(JSON.stringify({ test_id: "fixture-1", answers: [0] }));
    expect(init?.headers).toEqual({
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    });
  });
  it("accepts a content type with a charset", async () => {
    vi.stubGlobal("fetch", async () => Response.json(graded));
    await privateResponse(
      await POST(post(undefined, { "content-type": "application/json; charset=utf-8" }), context),
      200,
    );
  });
  it.each([
    [undefined],
    ["null"],
    ["https://evil.test"],
    ["http://web.test"],
    ["https://web.test.evil.test"],
  ])("refuses origin %j with 403 before forwarding", async (sent) => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect(
      await privateResponse(await POST(post(undefined, { origin: sent }), context), 403),
    ).toEqual({
      error: "forbidden",
    });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("refuses a missing or wrong content type", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await privateResponse(
      await POST(post(undefined, { "content-type": "text/plain" }), context),
      400,
    );
    await privateResponse(await POST(post(undefined, { "content-type": undefined }), context), 400);
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([
    ["not json"],
    ["null"],
    ["[]"],
    [JSON.stringify({ test_id: "fixture-1" })],
    [JSON.stringify({ test_id: "fixture-1", answers: [] })],
    [JSON.stringify({ test_id: "fixture-1", answers: [4] })],
    [JSON.stringify({ test_id: "fixture-1", answers: ["0"] })],
    [JSON.stringify({ test_id: "Bad Id", answers: [0] })],
    [JSON.stringify({ test_id: "fixture-1", answers: [0], extra: true })],
  ])("refuses the body %s with 400", async (body) => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect(await privateResponse(await POST(post(body), context), 400)).toEqual({
      error: "invalid_request",
    });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("refuses a body over 2048 bytes, declared or streamed", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const big = JSON.stringify({ test_id: "fixture-1", answers: [0], pad: "x".repeat(2100) });
    await privateResponse(await POST(post(big), context), 400);
    await privateResponse(await POST(post(big, { "content-length": "10" }), context), 400);
    const streamed = new Request(url, {
      method: "POST",
      headers: { cookie: `privy-token=${token}`, origin, "content-type": "application/json" },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(`{"test_id":"fixture-1","answers":[0],"x":"`),
          );
          controller.enqueue(new Uint8Array(3000).fill(120));
          controller.close();
        },
      }),
      duplex: "half",
    } as RequestInit);
    await privateResponse(await POST(streamed, context), 400);
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([
    undefined,
    "other=secret",
    "privy-token=invalid",
    `privy-token=${token}; privy-token=${token}`,
  ])("refuses missing, malformed or ambiguous credentials", async (cookie) => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await privateResponse(await POST(post(undefined, { cookie }), context), 401);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("refuses a query string", async () => {
    await privateResponse(
      await POST(
        new Request(`${url}?x=1`, {
          method: "POST",
          body: "{}",
          headers: { origin, "content-type": "application/json", cookie: `privy-token=${token}` },
        }),
        context,
      ),
      400,
    );
  });
  it("turns the API's not_enabled into the browser's not_found", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ error: "not_enabled" }, { status: 404 }));
    expect(await privateResponse(await POST(post(), context), 404)).toEqual({
      error: "not_found",
    });
  });
  it.each([400, 401, 429, 503])("reduces an upstream %s to a fixed error", async (status) => {
    vi.stubGlobal("fetch", async () => Response.json({ error: "raw private profile" }, { status }));
    await privateResponse(await POST(post(), context), status);
  });
  it("fails closed on an invalid upstream body", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ ...graded, passed: false }));
    expect(await privateResponse(await POST(post(), context), 503)).toEqual({
      error: "unavailable",
    });
    vi.stubGlobal("fetch", async () => new Response("<html>", { status: 200 }));
    await privateResponse(await POST(post(), context), 503);
  });
  it("passes a stale result through", async () => {
    const stale = { community, as_of: asOf, state: "stale" };
    vi.stubGlobal("fetch", async () => Response.json(stale));
    expect(await privateResponse(await POST(post(), context), 200)).toEqual(stale);
  });
});
