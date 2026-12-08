import {
  MemberAccountSchema,
  MemberRulesTestSchema,
  type RulesTestAttempt,
  RulesTestResultSchema,
} from "@hyphae/core";

type Credentials = {
  mint: string;
  token: string;
  apiUrl: string;
  signal?: AbortSignal;
  webToken?: string;
  visitor?: string;
};
type Outcome = { status: number; body: unknown };
// A validated success body, or null: every schema here carries the community it answers for.
type Parse = (value: unknown) => { community: { mint: string } } | null;

const unavailable = () => ({ status: 503, body: { error: "unavailable" } });
const failures: Record<number, string> = {
  400: "invalid_request",
  401: "unauthorized",
  404: "not_found",
  429: "unavailable",
  503: "unavailable",
};

// One authenticated call to the member API: the web host is the only caller, the browser never
// sees the upstream URL or the access credential. Every failure is reduced to a fixed error.
async function callMemberApi({
  mint,
  token,
  apiUrl,
  signal,
  webToken,
  visitor,
  path,
  post,
  parse,
  maxBytes,
  timeoutMs = 5500,
}: Credentials & {
  path: string;
  post?: unknown;
  parse: Parse;
  maxBytes: number;
  timeoutMs?: number;
}): Promise<Outcome> {
  const abort = new AbortController();
  const cancel = () => abort.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) abort.abort();
  const timer = setTimeout(cancel, timeoutMs);
  try {
    const url = new URL(apiUrl);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/"
    )
      return unavailable();
    if (
      !/^[A-Za-z0-9]{1,64}$/.test(mint) ||
      token.length > 4096 ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)
    )
      return unavailable();
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (webToken && visitor && /^[0-9A-Fa-f:.]{1,45}$/.test(visitor)) {
      headers["x-hyphae-web-token"] = webToken;
      headers["x-hyphae-visitor"] = visitor;
    }
    if (post !== undefined) headers["Content-Type"] = "application/json";
    const upstream = await fetch(
      `${url.origin}/member/v1/communities/${encodeURIComponent(mint)}/${path}`,
      {
        ...(post !== undefined ? { method: "POST", body: JSON.stringify(post) } : {}),
        headers,
        cache: "no-store",
        redirect: "error",
        signal: abort.signal,
      },
    );
    if (upstream.status !== 200)
      return {
        status: failures[upstream.status] ? upstream.status : 503,
        body: { error: failures[upstream.status] ?? "unavailable" },
      };
    const reader = upstream.body?.getReader();
    if (!reader) return unavailable();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes) throw new Error("member_unavailable");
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
    const parsed = parse(JSON.parse(new TextDecoder().decode(data)));
    if (!parsed || parsed.community.mint !== mint) return unavailable();
    return { status: 200, body: parsed };
  } catch {
    return unavailable();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    abort.abort();
  }
}

const accountOf: Parse = (value) => {
  const parsed = MemberAccountSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
};
const rulesTestOf: Parse = (value) => {
  const parsed = MemberRulesTestSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
};
const rulesResultOf: Parse = (value) => {
  const parsed = RulesTestResultSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
};

export function readPrivateMember(
  options: Credentials,
): Promise<{ status: number; body: unknown }> {
  return callMemberApi({ ...options, path: "me", parse: accountOf, maxBytes: 16384 });
}

// The rules test: the questions without their answers, then a graded attempt. An API that has the
// feature off answers 404, which reaches the browser as the same not_found as an unknown mint.
export function readMemberRulesTest(options: Credentials): Promise<Outcome> {
  return callMemberApi({ ...options, path: "rules-test", parse: rulesTestOf, maxBytes: 32768 });
}

export function submitMemberRulesTest(
  options: Credentials & { attempt: RulesTestAttempt },
): Promise<Outcome> {
  const { attempt, ...credentials } = options;
  return callMemberApi({
    ...credentials,
    path: "rules-test",
    post: attempt,
    parse: rulesResultOf,
    maxBytes: 32768,
    // Longer than the api's worst case for an attempt (2 s body, 5 s sign-in, 2.5 s write): it
    // answers only once the write has committed or rolled back, so the page shows what happened.
    timeoutMs: 12_000,
  });
}
