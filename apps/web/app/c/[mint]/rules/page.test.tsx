import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { community } from "../../../../components/fixtures.js";
import { readCommunity } from "../../../../lib/reads.js";
import RulesTestPage from "./page.js";

vi.mock("../../../../lib/reads.js", () => ({ readCommunity: vi.fn() }));
vi.mock("next/navigation.js", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));
const host = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("next/headers.js", () => ({
  headers: async () => {
    host.read();
    return new Headers({ host: "web.test" });
  },
}));
vi.mock("../../../../components/rules-test-provider.js", () => ({
  RulesTestProvider: ({ appId, community }: { appId: string; community: { mint: string } }) => (
    <p>{`provider ${appId} ${community.mint}`}</p>
  ),
}));

const props = { params: Promise.resolve({ mint: community.mint }) };
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("RULES_TEST_WEB_ENABLED", "on");
  vi.stubEnv("PRIVY_LOGIN_ENABLED", "on");
  vi.stubEnv("PRIVY_LOGIN_HOST", "web.test");
  vi.stubEnv("PRIVY_APP_ID", "fixture-only");
  vi.mocked(readCommunity).mockResolvedValue({ ok: true, data: community });
});
afterEach(() => vi.unstubAllEnvs());

describe("rules test page", () => {
  it.each(["off", "", "ON", "true"])(
    "is not found, and reads nothing, when the flag is %j",
    async (flag) => {
      vi.stubEnv("RULES_TEST_WEB_ENABLED", flag);
      await expect(RulesTestPage(props)).rejects.toThrow("NEXT_NOT_FOUND");
      expect(readCommunity).not.toHaveBeenCalled();
      expect(host.read).not.toHaveBeenCalled();
    },
  );
  it("is not found when the flag is unset", async () => {
    vi.unstubAllEnvs();
    await expect(RulesTestPage(props)).rejects.toThrow("NEXT_NOT_FOUND");
    expect(readCommunity).not.toHaveBeenCalled();
  });
  it.each([
    ["PRIVY_LOGIN_ENABLED", "off"],
    ["PRIVY_APP_ID", ""],
    ["PRIVY_LOGIN_HOST", "other.test"],
  ])(
    "is not found, and reads no community, when member sign-in is off (%s)",
    async (name, value) => {
      vi.stubEnv(name, value);
      await expect(RulesTestPage(props)).rejects.toThrow("NEXT_NOT_FOUND");
      expect(readCommunity).not.toHaveBeenCalled();
    },
  );
  it("is not found for an unknown community", async () => {
    vi.mocked(readCommunity).mockResolvedValue({ ok: false, reason: "not_found" });
    await expect(RulesTestPage(props)).rejects.toThrow("NEXT_NOT_FOUND");
  });
  it("shows unavailable when the community read fails", async () => {
    vi.mocked(readCommunity).mockResolvedValue({ ok: false, reason: "unavailable" });
    expect(renderToStaticMarkup(await RulesTestPage(props))).toContain("Unavailable right now");
  });
  it("renders the community navigation and the provider when on", async () => {
    const html = renderToStaticMarkup(await RulesTestPage(props));
    expect(readCommunity).toHaveBeenCalledWith(community.mint);
    expect(html).toContain(`href="/c/${community.mint}/join"`);
    expect(html).toContain(`href="/c/${community.mint}/me"`);
    expect(html).not.toContain("aria-current");
    expect(html).toContain(`provider fixture-only ${community.mint}`);
  });
});
