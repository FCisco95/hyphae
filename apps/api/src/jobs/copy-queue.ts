import type { PgBoss } from "pg-boss";
import type { submissionQueueDb } from "../member-journey/queue-db.js";
import type { CopyCheckJob } from "../rewards/copy.js";

// A daily post's copy check, at most one waiting per post (queue.ts; a duplicate insert answers
// null), sent on `queue` (the process's pg-boss in reward-send.ts, a test's own in the pg tests).
// Always an insert of a new `created` job, never an edit of a job that went back to retry: a run's
// own job can be in retry (it expired while the run went on) and be settled later by id by that
// stale handler, so the next part must be a job of its own. A post due to be scored has priority 1
// (rewards/daily-posts.ts copyCheckPriority): the send then also raises every waiting (created or
// retry) job of the post to 1 in place, whoever queued it. A priority is never lowered, so a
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
