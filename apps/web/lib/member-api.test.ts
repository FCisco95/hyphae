import { afterEach, describe, expect, it, vi } from "vitest";
import { readMemberRulesTest, readPrivateMember, submitMemberRulesTest } from "./member-api.js";

const valid = {
  community: { mint: "MintA", name: "Fixture" },
  as_of: "2026-10-09T12:00:00.000Z",
  state: "telegram_required",
};
const options = {
  mint: "MintA",
  token: "fixture.payload.signature",
  apiUrl: "https://fixture.test",
};
afterEach(() => vi.unstubAllGlobals());

describe("private member transport", () => {
  it("forwards only access credentials without caching", async () => {
    let observed: RequestInit | undefined;
    let path: unknown;
    vi.stubGlobal("fetch", async (input: unknown, init: RequestInit) => {
      path = input;
      observed = init;
      return Response.json(valid);
    });
    expect(await readPrivateMember(options)).toEqual({ status: 200, body: valid });
    expect(path).toBe("https://fixture.test/member/v1/communities/MintA/me");
    expect(observed?.headers).toEqual({ Authorization: `Bearer ${options.token}` });
    expect(observed?.cache).toBe("no-store");
    expect(observed?.redirect).toBe("error");
  });
  it("does not share responses across users", async () => {
    vi.stubGlobal("fetch", async (_input: unknown, init: RequestInit) => {
      const auth = (init.headers as Record<string, string>).Authorization;
      return Response.json({
        ...valid,
        state: auth?.includes("userA") ? "join_required" : "telegram_required",
      });
    });
    expect(
      (await readPrivateMember({ ...options, token: "userA.payload.signature" })).body,
    ).toEqual({ ...valid, state: "join_required" });
    expect(
      (await readPrivateMember({ ...options, token: "userB.payload.signature" })).body,
    ).toEqual(valid);
  });
  it.each([401, 404, 429, 503])(
    "reduces upstream %s diagnostics to fixed errors",
    async (status) => {
      vi.stubGlobal("fetch", async () =>
        Response.json({ error: "secret user info", token: options.token }, { status }),
      );
      const result = await readPrivateMember(options);
      expect(result.status).toBe(status);
      expect(JSON.stringify(result.body)).not.toContain("secret");
      expect(JSON.stringify(result.body)).not.toContain(options.token);
    },
  );
  it.each([
    { ...valid, email: "private@example.test" },
    { ...valid, community: { mint: "OtherMint", name: "Other" } },
    { ...valid, state: "paid" },
  ])("rejects untrusted success payload", async (body) => {
    vi.stubGlobal("fetch", async () => Response.json(body));
    expect(await readPrivateMember(options)).toEqual({
      status: 503,
      body: { error: "unavailable" },
    });
  });
  it("bounds payloads while streaming", async () => {
    let canceled = false;
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(17000));
            },
            cancel() {
              canceled = true;
            },
          }),
        ),
    );
    expect((await readPrivateMember(options)).status).toBe(503);
    expect(canceled).toBe(true);
  });
  it("returns unavailable for failed reads", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error(options.token);
    });
    expect(await readPrivateMember(options)).toEqual({
      status: 503,
      body: { error: "unavailable" },
    });
  });
  it("aborts a hung read after 5.5 seconds", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      vi.stubGlobal("fetch", async (_input: unknown, init: RequestInit) => {
        signal = init.signal ?? undefined;
        return new Promise<Response>((_, reject) =>
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
        );
      });
      const result = readPrivateMember(options);
      await vi.advanceTimersByTimeAsync(5500);
      expect((await result).status).toBe(503);
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

const readyTest = {
  community: valid.community,
  as_of: valid.as_of,
  state: "ready",
  test: {
    id: "fixture-1",
    questions: [{ text: "Fixture question one?", options: ["Fixture A", "Fixture B"] }],
  },
  pass: { passed: false, passed_at: null },
};
const graded = {
  community: valid.community,
  as_of: valid.as_of,
  state: "graded",
  correct: 1,
  total: 1,
  passed: true,
  review: [{ correct: true, answer: "Fixture A", why: "Fixture reason." }],
  pass: { passed: true, passed_at: "2026-12-04T10:00:00.000Z" },
};

describe("rules test transport", () => {
  it("reads the test with the same credentials and no body", async () => {
    let observed: RequestInit | undefined;
    let path: unknown;
    vi.stubGlobal("fetch", async (input: unknown, init: RequestInit) => {
      path = input;
      observed = init;
      return Response.json(readyTest);
    });
    expect(
      await readMemberRulesTest({ ...options, webToken: "web", visitor: "198.51.100.1" }),
    ).toEqual({
      status: 200,
      body: readyTest,
    });
    expect(path).toBe("https://fixture.test/member/v1/communities/MintA/rules-test");
    expect(observed?.method).toBeUndefined();
    expect(observed?.body).toBeUndefined();
    expect(observed?.headers).toEqual({
      Authorization: `Bearer ${options.token}`,
      "x-hyphae-web-token": "web",
      "x-hyphae-visitor": "198.51.100.1",
    });
    expect(observed?.cache).toBe("no-store");
    expect(observed?.redirect).toBe("error");
  });
  it("posts the attempt as JSON and validates the graded result", async () => {
    let observed: RequestInit | undefined;
    let path: unknown;
    vi.stubGlobal("fetch", async (input: unknown, init: RequestInit) => {
      path = input;
      observed = init;
      return Response.json(graded);
    });
    const attempt = { test_id: "fixture-1", answers: [0] };
    expect(await submitMemberRulesTest({ ...options, attempt })).toEqual({
      status: 200,
      body: graded,
    });
    expect(path).toBe("https://fixture.test/member/v1/communities/MintA/rules-test");
    expect(observed?.method).toBe("POST");
    expect(observed?.body).toBe(JSON.stringify(attempt));
    expect(observed?.headers).toEqual({
      Authorization: `Bearer ${options.token}`,
      "Content-Type": "application/json",
    });
    expect(observed?.redirect).toBe("error");
  });
  it("waits longer for a graded attempt than for a read, since the api settles the write first", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      vi.stubGlobal("fetch", async (_input: unknown, init: RequestInit) => {
        signal = init.signal ?? undefined;
        return new Promise<Response>((_, reject) =>
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
        );
      });
      const result = submitMemberRulesTest({
        ...options,
        attempt: { test_id: "fixture-1", answers: [0] },
      });
      await vi.advanceTimersByTimeAsync(11_000);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await result).status).toBe(503);
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([
    [400, "invalid_request"],
    [401, "unauthorized"],
    [404, "not_found"],
    [429, "unavailable"],
    [418, "unavailable"],
  ])("reduces upstream %s to a fixed error", async (status, error) => {
    vi.stubGlobal("fetch", async () =>
      Response.json({ error: "not_enabled", detail: "private" }, { status }),
    );
    const read = await readMemberRulesTest(options);
    expect(read.body).toEqual({ error });
    expect(read.status).toBe(status === 418 ? 503 : status);
    const sent = await submitMemberRulesTest({
      ...options,
      attempt: { test_id: "fixture-1", answers: [0] },
    });
    expect(sent.body).toEqual({ error });
  });
  it.each([
    { ...readyTest, email: "private@example.test" },
    { ...readyTest, community: { mint: "OtherMint", name: "Other" } },
    { ...readyTest, state: "paid" },
    graded,
  ])("rejects an untrusted test payload", async (body) => {
    vi.stubGlobal("fetch", async () => Response.json(body));
    expect(await readMemberRulesTest(options)).toEqual({
      status: 503,
      body: { error: "unavailable" },
    });
  });
  it("rejects a graded payload that contradicts itself", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ ...graded, passed: false }));
    expect(
      (await submitMemberRulesTest({ ...options, attempt: { test_id: "fixture-1", answers: [0] } }))
        .status,
    ).toBe(503);
  });
  it("bounds the payload while streaming", async () => {
    let canceled = false;
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(40000));
            },
            cancel() {
              canceled = true;
            },
          }),
        ),
    );
    expect((await readMemberRulesTest(options)).status).toBe(503);
    expect(canceled).toBe(true);
  });
  it("refuses a bad upstream address or credential before any call", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    expect((await readMemberRulesTest({ ...options, apiUrl: "http://fixture.test" })).status).toBe(
      503,
    );
    expect((await readMemberRulesTest({ ...options, token: "not-a-jwt" })).status).toBe(503);
    expect((await readMemberRulesTest({ ...options, mint: "../x" })).status).toBe(503);
    expect(fetch).not.toHaveBeenCalled();
  });
});
