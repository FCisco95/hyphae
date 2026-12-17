// Where a contribution's text was captured: X's embed (a Telegram submission of an X link), the
// Telegram message itself, or Organic's X API read of a daily post (apps/api rewards/daily-posts.ts).
// The evidence commitment (commitments.ts) and the contribution read (read-api.ts) share this list.
export const CAPTURE_SOURCES = ["x_oembed", "telegram_text", "organic_x_api"] as const;
export type CaptureSource = (typeof CAPTURE_SOURCES)[number];
