import type { Db } from "@hyphae/db";
import type { PgBoss } from "pg-boss";
import { submissionQueueDb } from "../member-journey/queue-db.js";

// The attempt pg-boss handed a worker: the job's id and its retryCount, which pg-boss raises each
// time it fetches the job again (a retry, or a job that expired and was claimed anew).
export interface JobClaim {
  id: string;
  retryCount: number;
}

// Settles a job's claim inside the caller's transaction, so the job's completion commits with the
// caller's writes or not at all. complete() moves a job only while it is still active, and the row
// it moved must carry this attempt's retryCount: a job that expired and was fetched again is
// active under a newer attempt, which this one must not settle. False means the claim went away
// and the caller must roll back. After true the job's row stays locked until the commit, so
// pg-boss's expiry and any other attempt wait for it, then find the job completed.
export async function settleClaimIn(
  queue: Pick<PgBoss, "complete" | "getJobById">,
  name: string,
  tx: Db,
  claim: JobClaim,
): Promise<boolean> {
  const db = submissionQueueDb(tx);
  // pg-boss's CommandResponse is typed without its fields; `affected` is the rows it settled.
  const completed = (await queue.complete(name, claim.id, null, { db })) as { affected?: unknown };
  if (completed.affected !== 1) return false;
  const row = await queue.getJobById(name, claim.id, { db });
  return row?.state === "completed" && row.retryCount === claim.retryCount;
}
