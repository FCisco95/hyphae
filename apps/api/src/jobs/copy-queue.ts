import type { PgBoss, Queue } from "pg-boss";
import type { submissionQueueDb } from "../member-journey/queue-db.js";
import type { CopyCheckJob } from "../rewards/copy.js";

// The copy-check queue (created in queue.ts startQueue). `short`: at most one `created` job per post
// (singletonKey = its contribution), so the sweep's re-send and a run's hand-on never pile up; a
// failed run's retry waits beside it without a slot of its own to collide on, so every job keeps
// its own retry budget (under `stately` a second retry of the key could not be inserted and pg-boss
// failed that job for good). Runs of one post that overlap anyway are serialized by the post's row
// and idempotent (rewards/copy.ts runCopyCheck). A failed run is retried soon, without backing
// off, since a post near the close has little time. The job's signal stops a run past its expiry
// between pages; delivery is at least once and a run may still commit after it.
export const COPY_QUEUE_OPTIONS = {
  policy: "short",
  retryLimit: 5,
  retryDelay: 5,
  expireInSeconds: 120,
} as const satisfies Omit<Queue, "name">;

// A daily post's copy check, sent on `queue` (the process's pg-boss in reward-send.ts, a test's
// own in the pg tests). A duplicate insert, while a created job of the post waits, answers null.
// Always an insert of a new `created` job, never an edit of a job that went back to retry: a run's
// own job can be in retry (it expired while the run went on) and be settled later by id by that
// stale handler, so the next part must be a job of its own. A post due to be scored has priority 1
// (rewards/daily-posts.ts copyCheckPriority): the send then also raises every waiting job of the
// post (its created job and any retries) to 1 in place, whoever queued it. A priority is never lowered, so a
// sender that read the clock before the post fell due leaves the post's jobs as they are.
export async function queueCopyCheckOn(
  queue: Pick<PgBoss, "send" | "update">,
  name: string,
  job: CopyCheckJob,
  priority: number,
  db?: ReturnType<typeof submissionQueueDb>,
): Promise<string | null> {
  const options = { singletonKey: job.contributionId, ...(db && { db }) };
  const id = await queue.send(name, job, { ...options, priority });
  if (priority > 0) {
    await queue.update({ name, options: { ...options, priority, match: "all" } });
  }
  return id;
}
