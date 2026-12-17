import type { Db } from "@hyphae/db";
import { describe, expect, it } from "vitest";
import { settleClaimIn } from "./claim.js";

// pg-boss itself runs in daily-posts.pg.test.ts; here only the decision on its answers.
function queue(affected: unknown, row: { state: string; retryCount: number } | null) {
  const calls: string[] = [];
  const fake = {
    complete: async (name: string, id: string) => {
      calls.push(`complete ${name} ${id}`);
      return { affected };
    },
    getJobById: async (name: string, id: string) => {
      calls.push(`get ${name} ${id}`);
      return row;
    },
  };
  return { calls, fake: fake as unknown as Parameters<typeof settleClaimIn>[0] };
}

const tx = {} as Db;
const claim = { id: "j1", retryCount: 2 };

describe("settleClaimIn", () => {
  it("holds when it completed the job at this attempt", async () => {
    const q = queue(1, { state: "completed", retryCount: 2 });
    expect(await settleClaimIn(q.fake, "daily-post-copy", tx, claim)).toBe(true);
    expect(q.calls).toEqual(["complete daily-post-copy j1", "get daily-post-copy j1"]);
  });

  it("does not hold when no active job was there to complete", async () => {
    const q = queue(0, null);
    expect(await settleClaimIn(q.fake, "daily-post-copy", tx, claim)).toBe(false);
    expect(q.calls).toEqual(["complete daily-post-copy j1"]);
  });

  it("does not hold when the job it completed was a newer attempt's", async () => {
    const q = queue(1, { state: "completed", retryCount: 3 });
    expect(await settleClaimIn(q.fake, "daily-post-copy", tx, claim)).toBe(false);
  });

  it("fails closed on an answer it cannot read", async () => {
    expect(await settleClaimIn(queue("1", null).fake, "q", tx, claim)).toBe(false);
    expect(await settleClaimIn(queue(1, null).fake, "q", tx, claim)).toBe(false);
  });
});
