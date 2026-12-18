import { canonicalJson } from "@hyphae/core";
import type { Db } from "@hyphae/db";
import type { RewardDeps } from "../rewards/config.js";
import {
  addDailyPostReach,
  admitDailyPost,
  communityByMint,
  dailyPostStatus,
  type QueueCopyCheckIn,
  type QueueEvaluationIn,
  retractDailyPost,
} from "../rewards/daily-posts.js";
import type {
  DailyPostAccepted,
  DailyPostError,
  DailyPostReachAnswer,
  DailyPostRequest,
  DailyPostRetraction,
  DailyPostRetractionAnswer,
  DailyPostStatus,
  ReachSnapshot,
} from "./daily-posts-contract.js";
import { sha256Hex } from "./hmac.js";

// The daily-post routes' service (contract addendum 2026-12-17): the signed route hands it a
// parsed request; it answers with the contract's status and body.

// What the idempotency key binds: the request without its reach snapshot. A retry whose first
// answer was lost may carry a fresher view count; it is the same post, so it answers the first
// 201 (the snapshot it carried stays the admission's; a fresher one goes to the reach route).
export const dailyPostRequestHash = (request: DailyPostRequest): string => {
  const { reach: _reach, ...post } = request;
  return sha256Hex(canonicalJson(post));
};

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
  retract(
    mint: string,
    contributionId: string,
    retraction: DailyPostRetraction,
  ): Promise<ServiceAnswer<DailyPostRetractionAnswer, 200>>;
}

export interface DailyPostServiceDeps extends RewardDeps {
  // Queues the post's evaluation in the admission's transaction (reward-send.ts sendEvaluationIn).
  queue: QueueEvaluationIn;
  // Queues the post's cross-week copy check in the same transaction (sendCopyCheckIn).
  queueCopyCheck: QueueCopyCheckIn;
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
          requestHash: dailyPostRequestHash(request),
          // A failed queue insert throws and rolls the admission back: the route answers 503
          // unavailable and Organic's retry is admitted afresh.
          queue: deps.queue,
          queueCopyCheck: deps.queueCopyCheck,
        },
        deps,
      );
      if (result.status !== 201) return result;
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
    async retract(mint, contributionId, retraction) {
      const community = await communityByMint(db, mint);
      if (!community) return { status: 403, error: "community_not_registered" };
      return retractDailyPost(
        db,
        { communityId: community.id, contributionId, reason: retraction.reason },
        deps,
      );
    },
  };
}
