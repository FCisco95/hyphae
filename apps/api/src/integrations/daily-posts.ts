import { canonicalJson } from "@hyphae/core";
import type { Db } from "@hyphae/db";
import type { RewardDeps } from "../rewards/config.js";
import {
  addDailyPostReach,
  admitDailyPost,
  communityByMint,
  dailyPostStatus,
} from "../rewards/daily-posts.js";
import type { EvaluationTarget } from "../rewards/evaluation.js";
import { scoreAfterOf } from "../rewards/intake.js";
import type {
  DailyPostAccepted,
  DailyPostError,
  DailyPostReachAnswer,
  DailyPostRequest,
  DailyPostStatus,
  ReachSnapshot,
} from "./daily-posts-contract.js";
import { sha256Hex } from "./hmac.js";

// The daily-post routes' service (contract addendum 2026-12-17): the signed route hands it a
// parsed request; it answers with the contract's status and body.

export type ServiceAnswer<T, S extends 200 | 201> =
  | { status: S; body: T }
  | { status: 400 | 403 | 404 | 409 | 503; error: DailyPostError };

export interface DailyPostService {
  post(
    mint: string,
    keyId: string,
    request: DailyPostRequest,
  ): Promise<ServiceAnswer<DailyPostAccepted, 201>>;
  reach(
    mint: string,
    contributionId: string,
    snapshot: ReachSnapshot,
  ): Promise<ServiceAnswer<DailyPostReachAnswer, 200>>;
  status(mint: string, contributionId: string): Promise<ServiceAnswer<DailyPostStatus, 200>>;
}

export interface DailyPostServiceDeps extends RewardDeps {
  // Queues the post's evaluation to start after the given seconds (reward-send.ts sendEvaluation).
  queue(
    job: { communityId: string; target: EvaluationTarget },
    startAfter: number,
  ): Promise<unknown>;
}

export function dailyPostService(db: Db, deps: DailyPostServiceDeps): DailyPostService {
  return {
    async post(mint, keyId, request) {
      const community = await communityByMint(db, mint);
      if (!community) return { status: 403, error: "community_not_registered" };
      const result = await admitDailyPost(
        db,
        {
          communityId: community.id,
          keyId,
          request,
          requestHash: sha256Hex(canonicalJson(request)),
        },
        deps,
      );
      if (result.status !== 201) return result;
      const { intake } = result;
      if (intake) {
        const after = scoreAfterOf(intake.capture) ?? intake.acceptedAt;
        const seconds = Math.max(
          0,
          Math.ceil((after.getTime() - intake.acceptedAt.getTime()) / 1000),
        );
        // Admitted is admitted: a lost queue insert is re-sent by the recovery sweep once the
        // reach window has passed (rewards/recovery.ts).
        await deps
          .queue(
            { communityId: community.id, target: { contributionId: intake.contributionId } },
            seconds,
          )
          .catch((e: unknown) =>
            console.error(
              JSON.stringify({ integration: "daily_post_queue_failed", error: (e as Error).name }),
            ),
          );
      }
      return { status: 201, body: result.body };
    },
    async reach(mint, contributionId, snapshot) {
      const community = await communityByMint(db, mint);
      if (!community) return { status: 403, error: "community_not_registered" };
      return addDailyPostReach(db, { communityId: community.id, contributionId, snapshot }, deps);
    },
    async status(mint, contributionId) {
      const community = await communityByMint(db, mint);
      if (!community) return { status: 403, error: "community_not_registered" };
      const body = await dailyPostStatus(db, { communityId: community.id, contributionId }, deps);
      return body ? { status: 200, body } : { status: 404, error: "not_found" };
    },
  };
}
