import { claudeDepsFromEnv } from "./claude-client.js";
import { CLAUDE_REGISTRY } from "./claude-registry.js";
import { jevDepsFromEnv } from "./jev-config.js";
import { JEV_REGISTRY } from "./jev-registry.js";

// The scorer configuration the worker builds when it loads jobs/reward-jobs.ts. The API used to
// build it too, through the bot's import of that runner; since the runner left the bot's import
// graph (2026-12-08), the API calls this at boot instead, so a bad configuration still stops both.
export function assertScoringConfig(cfg: {
  JEV_SCORING?: string | undefined;
  TYPESAFE_API_KEY?: string | undefined;
  ANTHROPIC_API_KEY?: string | undefined;
}): void {
  jevDepsFromEnv(cfg, JEV_REGISTRY);
  claudeDepsFromEnv(cfg, CLAUDE_REGISTRY);
}
