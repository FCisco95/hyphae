import { z } from "zod";

const Env = z.object({
  DATABASE_URL: z.url(),
  TELEGRAM_BOT_TOKEN: z.string().min(20),
  TELEGRAM_WEBHOOK_SECRET: z.string().min(16),
  ANTHROPIC_API_KEY: z.string().optional(),
  DEEPSEEK_API_KEY: z.string().optional(),
  SCORING_MODEL: z.string().default("anthropic:claude-haiku-5-5"),
  // Jev reward scoring stays off until an operator turns it on, and needs the TypeSafe key.
  JEV_SCORING: z.enum(["on", "off"]).default("off"),
  // Raid cards, private scores and the results table, together. Off keeps the earlier messages.
  RAID_CARDS: z.enum(["on", "off"]).default("off"),
  TYPESAFE_API_KEY: z.string().min(1).optional(),
  PUBLIC_WEB_URL: z.url().default("https://hyphae.fun"),
  PORT: z.coerce.number().default(8080),
  // Origin of the wallet-signing page and proof endpoints; it is part of every signed message.
  LINK_ORIGIN: z.url().refine((v) => new URL(v).protocol === "https:" && new URL(v).origin === v, {
    message: "LINK_ORIGIN must be a bare https origin",
  }),
  LINK_CHAIN: z.enum(["solana:mainnet", "solana:devnet"]).default("solana:mainnet"),
  // Hold gate readers (P16): Helius and an independent non-Helius mainnet provider, keys in the URL.
  // Missing or invalid values hold every candidate instead of failing the process.
  HOLD_RPC_HELIUS_URL: z.string().min(1).optional(),
  HOLD_RPC_FALLBACK_URL: z.string().min(1).optional(),
  // P14's read-only chain reads (epoch accounts, claim receipts). Unset, the settlement sections
  // stay chain_unconfigured. The cluster is proven by its genesis hash on first use.
  READ_RPC_URL: z.url().optional(),
  // Shared with the web server, whose read calls are then limited per visitor, not per address.
  READ_API_WEB_TOKEN: z.string().min(32).optional(),
  // Private community overview and intake controls. Activation is a separate operator step.
  ADMIN_API_ENABLED: z.enum(["on", "off"]).default("off"),
  // The operator page's browser publish and init-community (item 3 part B), inside the admin
  // surface. Off: those routes answer 404 disabled. The API holds no key either way.
  OPERATOR_PUBLISH_ENABLED: z.enum(["on", "off"]).default("off"),
  // The rules test on the web (/member/v1/communities/:mint/rules-test), set with the web's flag of
  // the same name. Off: those routes answer 404 not_enabled. It also needs the member login.
  RULES_TEST_WEB_ENABLED: z.enum(["on", "off"]).default("off"),
  // Organic's daily posts (/v1/integrations/communities/:mint/daily-posts, contract addendum
  // 2026-12-17). Off: every daily-post route answers 404 not_enabled, and no daily post exists to
  // score. Scoring changes only under a pinned rubric with daily-post rules either way.
  DAILY_POSTS_ENABLED: z.enum(["on", "off"]).default("off"),
  // A partial/invalid member-auth configuration disables this separate surface.
  PRIVY_APP_ID: z.string().optional(),
  PRIVY_APP_SECRET: z.string().optional(),
  PRIVY_VERIFICATION_KEY: z.string().optional(),
  // Organic's signed raid route. Both, the key at least 32 bytes, or the route answers 503; a bad
  // value disables that route instead of failing the process.
  ORGANIC_HMAC_KEY_ID: z.string().optional(),
  ORGANIC_HMAC_KEY: z.string().optional(),
  // The settle loop's publisher key, a JSON array of 64 bytes as solana-keygen writes it. Unset,
  // a distribution that meets its threshold is stored as an intent and waits for the operator.
  // It signs only for a community whose admin it is, and only under auto_publish.
  PAYOUT_PUBLISHER_KEYPAIR: z.string().min(1).optional(),
});

export const env = Env.parse(process.env);
