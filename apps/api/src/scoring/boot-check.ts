import { claudeDepsFromEnv } from "./claude-client.js";
import { CLAUDE_REGISTRY } from "./claude-registry.js";
import { jevDepsFromEnv } from "./jev-config.js";
import { JEV_REGISTRY } from "./jev-registry.js";
import { scoringModel } from "./provider.js";

// The scorer configuration the worker builds when it loads jobs/reward-jobs.ts (and, through it,
// scoring/default-model.ts). The API used to build it too, through the bot's import of that runner;
// since the runner left the bot's import graph (2026-12-08), the API calls this at boot instead,
// so a bad configuration still stops both. Those are the only load-time checks the API lost.
export function assertScoringConfig(cfg: {
  SCORING_MODEL?: string | undefined;
  JEV_SCORING?: string | undefined;
  TYPESAFE_API_KEY?: string | undefined;
  ANTHROPIC_API_KEY?: string | undefined;
  DEEPSEEK_API_KEY?: string | undefined;
}): void {
  scoringModel(cfg.SCORING_MODEL ?? "", {
    anthropic: cfg.ANTHROPIC_API_KEY,
    deepseek: cfg.DEEPSEEK_API_KEY,
  });
  jevDepsFromEnv(cfg, JEV_REGISTRY);
  claudeDepsFromEnv(cfg, CLAUDE_REGISTRY);
}
