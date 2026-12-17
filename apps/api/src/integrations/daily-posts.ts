import { canonicalJson } from "@hyphae/core";
import type { Db } from "@hyphae/db";
import type { RewardDeps } from "../rewards/config.js";
import { settleEarlierCopy } from "../rewards/copy.js";
import {
  addDailyPostReach,
  admitDailyPost,
  communityByMint,
  dailyPostStatus,
  type QueueEvaluationIn,
} from "../rewards/daily-posts.js";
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
  // Queues the post's evaluation in the admission's transaction (reward-send.ts sendEvaluationIn).
  queue: QueueEvaluationIn;
  // Runs work after the answer is sent; by default it is left to finish on its own.
  background?: (work: Promise<unknown>) => void;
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
          // A failed queue insert throws and rolls the admission back: the route answers 503
          // unavailable and Organic's retry is admitted afresh.
          queue: deps.queue,
        },
        deps,
      );
      if (result.status !== 201) return result;
      // A fresh admission's cross-week copy answer, settled outside the lock and apart from the
      // scoring queue, so the evaluation a day later finds it stored (rewards/copy.ts). A failure
      // here costs nothing: the evaluation job settles it before scoring.
      if (result.intake) {
        const settling = settleEarlierCopy(
          db,
          { communityId: community.id, contributionId: result.intake.contributionId },
          deps,
        ).catch((e: unknown) =>
          console.error(
            JSON.stringify({ integration: "daily_post_copy_check", error: (e as Error).name }),
          ),
        );
        (deps.background ?? (() => {}))(settling);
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
