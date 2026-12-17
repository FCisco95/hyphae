import { tasks } from "@hyphae/db";
import { and, eq, isNotNull, isNull, or } from "drizzle-orm";

// A community's daily-post task (daily-posts.ts ensureDailyTask): kind `open` with no target post
// and no Telegram announcement, the shape migration 0024's tasks_daily_post_day index covers. It
// is shown beside the raids (http/read-raids.ts) but is not a raid: it never counts toward the
// open-raid cap and takes no raid submission. An older open brief carries a post or an
// announcement, so it still is one. Both predicates name only columns that predate 0024.
export const dailyPostTask = and(
  eq(tasks.kind, "open"),
  isNull(tasks.targetUrl),
  isNull(tasks.telegramMessageId),
);

export const notDailyPostTask = or(
  eq(tasks.kind, "raid"),
  isNotNull(tasks.targetUrl),
  isNotNull(tasks.telegramMessageId),
);
