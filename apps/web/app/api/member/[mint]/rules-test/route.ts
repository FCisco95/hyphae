import { RulesTestAttemptSchema } from "@hyphae/core";
import { readMemberRulesTest, submitMemberRulesTest } from "../../../../../lib/member-api.js";
import { memberLoginConfig } from "../../../../../lib/member-login-config.js";
import { rulesTestWebEnabled } from "../../../../../lib/rules-test-web.js";

export const dynamic = "force-dynamic";
// Above the 12 s an attempt may wait for the api (lib/member-api.ts).
export const maxDuration = 20;
const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };
const MAX_BODY_BYTES = 2048;
const reply = (error: string, status: number, extra?: Record<string, string>) =>
  Response.json({ error }, { status, headers: { ...headers, ...extra } });

// Flag off, or member sign-in not active on this host: the route does not exist.
function active(request: Request): boolean {
  if (!rulesTestWebEnabled(process.env.RULES_TEST_WEB_ENABLED)) return false;
  return (
    memberLoginConfig(
      {
        appId: process.env.PRIVY_APP_ID,
        enabled: process.env.PRIVY_LOGIN_ENABLED,
        cookieDomain: process.env.PRIVY_LOGIN_HOST,
      },
      request.headers.get("host") ?? new URL(request.url).host,
    ) !== null
  );
}

// Exactly one privy-token cookie; duplicates are refused rather than collapsed.
function accessToken(request: Request): string | null {
  const values =
    request.headers
      .get("cookie")
      ?.split(";")
      .map((part) => part.trim())
      .filter((part) => part.startsWith("privy-token="))
      .map((part) => part.slice("privy-token=".length)) ?? [];
  const token = values[0];
  if (
    values.length !== 1 ||
    !token ||
    token.length > 4096 ||
    !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)
  )
    return null;
  return token;
}

// The JSON body, read at most MAX_BODY_BYTES; null when it is missing, too long or not JSON.
async function readAttempt(request: Request): Promise<unknown> {
  if (!/^application\/json\s*(;|$)/i.test(request.headers.get("content-type") ?? "")) return null;
  const declared = request.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= MAX_BODY_BYTES)) return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) return null;
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const data = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(data));
  } catch {
    return null;
  }
}

async function handle(
  request: Request,
  context: { params: Promise<{ mint: string }> },
  method: "GET" | "POST",
): Promise<Response> {
  try {
    if (!active(request)) return reply("not_found", 404);
    // A browser sends Origin on every cross-site POST; only this site's own origin may write.
    if (method === "POST" && request.headers.get("origin") !== new URL(request.url).origin)
      return reply("forbidden", 403);
    const { mint } = await context.params;
    if (!/^[A-Za-z0-9]{1,64}$/.test(mint) || new URL(request.url).search !== "")
      return reply("invalid_request", 400);
    const token = accessToken(request);
    if (!token) return reply("unauthorized", 401);
    const attempt =
      method === "POST" ? RulesTestAttemptSchema.safeParse(await readAttempt(request)) : null;
    if (attempt && !attempt.success) return reply("invalid_request", 400);
    const apiUrl = process.env.HYPHAE_API_URL;
    if (!apiUrl) return reply("unavailable", 503);
    const webToken = process.env.HYPHAE_API_TOKEN;
    const visitor = process.env.VERCEL === "1" ? request.headers.get("x-real-ip") : null;
    const common = {
      mint,
      token,
      apiUrl,
      signal: request.signal,
      ...(webToken && visitor ? { webToken, visitor } : {}),
    };
    const result =
      attempt?.success === true
        ? await submitMemberRulesTest({ ...common, attempt: attempt.data })
        : await readMemberRulesTest(common);
    return Response.json(result.body, { status: result.status, headers });
  } catch {
    return reply("unavailable", 503);
  }
}

export const GET = (request: Request, context: { params: Promise<{ mint: string }> }) =>
  handle(request, context, "GET");
export const POST = (request: Request, context: { params: Promise<{ mint: string }> }) =>
  handle(request, context, "POST");

const unsupported = (request: Request) =>
  active(request) ? reply("invalid_request", 405, { Allow: "GET, POST" }) : reply("not_found", 404);
export const PUT = unsupported;
export const PATCH = unsupported;
export const DELETE = unsupported;
export const OPTIONS = unsupported;
