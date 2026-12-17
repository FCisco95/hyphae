import {
  communities,
  type Db,
  epochs,
  holdChecks,
  holdRulings,
  members as membersTable,
  rewardConfigs,
  rewardDecisions,
  rewardEpochSnapshots,
  rewardSnapshotEntries,
  rewardSnapshotMembers,
  sharedHandleClearances,
} from "@hyphae/db";
import { and, eq, sql } from "drizzle-orm";
import { sharedHandleMembers } from "../bot/commands/handles.js";
import { walletAt } from "../link/wallet-links.js";
import { isoUs, readOnly } from "../pg.js";
import { RewardConfigPayload } from "../rewards/config.js";
import { selectEffective } from "../rewards/effective.js";
import { passesBefore, type RulesTest, rulesTestFor } from "./rules-test.js";

// The payout gate (docs/handoffs/2026-09-26-rules-test-scope-proposal.md): whether a closed epoch
// may be allocated, and who is payable (P9). It fails closed: anything it cannot decide blocks.
export type Blocker =
  | "legacy_epoch"
  | "already_published"
  | "not_final"
  | "before_first_paid_epoch"
  | "no_rules_test_defined"
  | "snapshot_mismatch"
  | "duplicate_wallet"
  | "hold_checks_pending"
  | "no_payable_members";

export type MemberReason =
  | "no_points"
  | "no_verified_wallet"
  | "no_rules_test"
  | "shared_handle"
  | "below_hold"
  | "hold_pending"
  // The hold read never completed in the window and a recorded ruling says not payable.
  | "hold_unread_ruled";

// A hold result the gate applied: decided, for this wallet, mint and pinned threshold, and read in
// the window.
export interface AppliedHold {
  check: typeof holdChecks.$inferSelect & { status: "holder" | "below" };
  observedAt: string;
}

export interface MemberVerdict {
  memberId: string;
  pointUnits: string;
  wholePoints: string;
  // walletAt(closes_at) when it is signed, the only wallet a payout may use (D3).
  wallet: string | null;
  // held: the hold result is not confirmed yet and nothing else but a missing shared-handle
  // clearance stands in the way. A held member blocks the epoch, so a ready epoch's evidence can
  // no longer change.
  status: "payable" | "not_payable" | "held";
  reasons: MemberReason[];
  // The evidence behind the verdict, which publication commits as it is: the pass that counted
  // and the hold result applied, times in A3's microsecond form.
  rulesTestPassedAt: string | null;
  holdResult: AppliedHold | null;
}

// P9 asks for the balance "when the snapshot is taken". No RPC reads a past balance, so a result
// counts only if it was read within this window after closes_at; later reads cannot count.
export const HOLD_WINDOW_MS = 24 * 3_600_000;

// thresholdRaw 0n: the pinned rubric sets no hold condition.
export interface HoldRequirement {
  mint: string;
  thresholdRaw: bigint;
}

interface GateBase {
  epochIndex: number;
  closesAt: Date;
  // In member id order.
  members: MemberVerdict[];
  // The pinned rubric's per-member cap (MYCEL 1.4.0 on, daily posts); absent, P10's cap applies.
  memberCapBps?: bigint;
}

// The frozen snapshot a ready verdict was judged on, times in A3's microsecond form.
export interface JudgedSnapshot {
  opensAt: string;
  closesAt: string;
  closedAt: string;
  cutoffAssumption: string;
  entries: SnapshotEntry[];
}

export type PayoutGate =
  | (GateBase & {
      status: "ready";
      testId: string;
      hold: HoldRequirement;
      payable: number;
      snapshot: JudgedSnapshot;
    })
  | (GateBase & {
      status: "blocked";
      blockers: Blocker[];
      testId: string | null;
      hold: HoldRequirement | null;
      // Present when the member stage ran: the frozen snapshot the members were judged on.
      snapshot?: JudgedSnapshot;
    });

type Epoch = typeof epochs.$inferSelect;
type Community = typeof communities.$inferSelect;
type Snapshot = typeof rewardEpochSnapshots.$inferSelect;
type SnapshotEntry = typeof rewardSnapshotEntries.$inferSelect;
type SnapshotMember = typeof rewardSnapshotMembers.$inferSelect;

export interface PayTerms {
  hold: HoldRequirement;
  // The pinned rubric's per-member cap in basis points; undefined: P10's cap.
  memberCapBps: bigint | undefined;
  published: boolean;
  // At or after the community's first paid epoch.
  paidEpoch: boolean;
  test: RulesTest | undefined;
}

// The epoch-level terms the gate pays under. The read API's payout status uses them too, so the
// two cannot disagree about which epochs pay.
export function payTerms(
  epoch: Pick<Epoch, "index" | "status" | "root">,
  community: Pick<Community, "mint" | "firstPaidEpoch">,
  rubric: {
    community: string;
    version: string;
    minHoldUnits: string;
    memberCapBps?: number | undefined;
  },
  tests?: readonly RulesTest[],
): PayTerms {
  return {
    hold: { mint: community.mint, thresholdRaw: BigInt(rubric.minHoldUnits) },
    memberCapBps: rubric.memberCapBps === undefined ? undefined : BigInt(rubric.memberCapBps),
    published: epoch.status === "published" || epoch.root !== null,
    paidEpoch: community.firstPaidEpoch !== null && epoch.index >= community.firstPaidEpoch,
    test: rulesTestFor(rubric, tests),
  };
}

// The frozen snapshot must still be the O6 selection at closes_at: every decision accepted before
// the close is the one it selected, and nothing accepted later claims to change the allocation.
async function consistentSnapshot(
  tx: Db,
  epoch: Epoch,
  snapshot: Snapshot,
): Promise<{ entries: SnapshotEntry[]; totals: SnapshotMember[] } | null> {
  if (snapshot.closesAt.getTime() !== epoch.closesAt.getTime()) return null;
  const entries = await tx
    .select()
    .from(rewardSnapshotEntries)
    .where(eq(rewardSnapshotEntries.snapshotId, snapshot.id));
  const totals = await tx
    .select()
    .from(rewardSnapshotMembers)
    .where(eq(rewardSnapshotMembers.snapshotId, snapshot.id));
  const selection = await selectEffective(tx, epoch.id, epoch.closesAt);

  if (entries.length !== selection.entries.length) return null;
  const entryOf = new Map(entries.map((e) => [e.contributionId, e]));
  for (const s of selection.entries) {
    const e = entryOf.get(s.contributionId);
    if (!e || e.memberId !== s.memberId) return null;
    if (s.state === "scored") {
      if (
        e.decisionId !== s.decisionId ||
        e.revision !== s.revision ||
        e.pointUnits !== BigInt(s.pointUnits)
      ) {
        return null;
      }
    } else if (e.decisionId !== null || e.pointUnits !== 0n || e.reason === null) {
      return null;
    } else if (e.reason === "excluded" && s.state !== "late") {
      return null;
    }
  }

  if (totals.length !== selection.totals.length) return null;
  const totalOf = new Map(selection.totals.map((m) => [m.memberId, m]));
  for (const m of totals) {
    const s = totalOf.get(m.memberId);
    if (!s || m.pointUnits !== BigInt(s.pointUnits) || m.wholePoints !== BigInt(s.wholePoints)) {
      return null;
    }
  }

  const [misflagged] = await tx
    .select({ id: rewardDecisions.id })
    .from(rewardDecisions)
    .innerJoin(epochs, eq(epochs.id, rewardDecisions.epochId))
    .where(
      and(
        eq(rewardDecisions.epochId, epoch.id),
        sql`${rewardDecisions.affectsAllocation} <> (${rewardDecisions.acceptedAt} < ${epochs.closesAt})`,
      ),
    )
    .limit(1);
  if (misflagged) return null;

  totals.sort((a, b) => (a.memberId < b.memberId ? -1 : a.memberId > b.memberId ? 1 : 0));
  return { entries, totals };
}

export interface GateDeps {
  tests?: readonly RulesTest[];
  // Only decides whether the hold window is over for a member waiting for clearance.
  clock?: () => Date;
}

// Read-only and lock-free: the snapshot is frozen, and passes and hold results only move forward.
export async function evaluatePayoutGate(
  db: Db,
  ref: { communityId: string; epochId: string },
  deps: GateDeps = {},
): Promise<PayoutGate> {
  return readOnly(db, (tx) => payoutGateIn(tx, ref, deps));
}

// The gate inside the caller's transaction: publication builds from the same snapshot it judged.
export async function payoutGateIn(
  tx: Db,
  ref: { communityId: string; epochId: string },
  deps: GateDeps = {},
): Promise<PayoutGate> {
  const [row] = await tx
    .select({
      epoch: epochs,
      community: communities,
      opensAt: isoUs(epochs.opensAt),
      closesAt: isoUs(epochs.closesAt),
    })
    .from(epochs)
    .innerJoin(communities, eq(communities.id, epochs.communityId))
    .where(and(eq(epochs.id, ref.epochId), eq(epochs.communityId, ref.communityId)));
  if (!row) {
    throw new Error(`payout: epoch ${ref.epochId} is not in community ${ref.communityId}`);
  }
  const { epoch, community } = row;
  const blocked = (
    blockers: Blocker[],
    found: { testId?: string; hold?: HoldRequirement; memberCapBps?: bigint } = {},
    members: MemberVerdict[] = [],
    snapshot?: JudgedSnapshot,
  ): PayoutGate => ({
    status: "blocked",
    epochIndex: epoch.index,
    closesAt: epoch.closesAt,
    blockers,
    testId: found.testId ?? null,
    hold: found.hold ?? null,
    members,
    ...(found.memberCapBps !== undefined && { memberCapBps: found.memberCapBps }),
    ...(snapshot && { snapshot }),
  });

  if (!epoch.rewardConfigId) return blocked(["legacy_epoch"]);
  const [config] = await tx
    .select({ payload: rewardConfigs.payload })
    .from(rewardConfigs)
    .where(eq(rewardConfigs.id, epoch.rewardConfigId));
  const payload = RewardConfigPayload.safeParse(config?.payload);
  if (!payload.success) return blocked(["legacy_epoch"]);
  const terms = payTerms(epoch, community, payload.data.rubric, deps.tests);
  const { hold } = terms;

  if (terms.published) return blocked(["already_published"], { hold });
  const [frozen] = await tx
    .select({ snapshot: rewardEpochSnapshots, closedAt: isoUs(rewardEpochSnapshots.closedAt) })
    .from(rewardEpochSnapshots)
    .where(eq(rewardEpochSnapshots.epochId, epoch.id));
  if (!frozen || epoch.status !== "closed") return blocked(["not_final"], { hold });
  if (!terms.paidEpoch) return blocked(["before_first_paid_epoch"], { hold });
  const { test } = terms;
  if (!test) return blocked(["no_rules_test_defined"], { hold });
  const found = {
    testId: test.id,
    hold,
    ...(terms.memberCapBps !== undefined && { memberCapBps: terms.memberCapBps }),
  };
  const judged = await consistentSnapshot(tx, epoch, frozen.snapshot);
  if (!judged) return blocked(["snapshot_mismatch"], found);

  const members = await judgeMembers(tx, {
    epoch,
    totals: judged.totals,
    testId: test.id,
    hold,
    now: (deps.clock ?? (() => new Date()))(),
  });

  const payable = members.filter((m) => m.status === "payable");
  const held = members.some((m) => m.status === "held");
  const blockers: Blocker[] = [];
  if (new Set(payable.map((m) => m.wallet)).size !== payable.length) {
    blockers.push("duplicate_wallet");
  }
  if (held) blockers.push("hold_checks_pending");
  else if (payable.length === 0) blockers.push("no_payable_members");
  const snapshot: JudgedSnapshot = {
    opensAt: row.opensAt,
    closesAt: row.closesAt,
    closedAt: frozen.closedAt,
    cutoffAssumption: frozen.snapshot.cutoffAssumption,
    entries: judged.entries,
  };
  if (blockers.length > 0) return blocked(blockers, found, members, snapshot);
  return {
    status: "ready",
    epochIndex: epoch.index,
    closesAt: epoch.closesAt,
    ...found,
    members,
    payable: payable.length,
    snapshot,
  };
}

// The members of an epoch with a recorded hold ruling. The gate runs before migration 0023 is
// applied, so the table is probed by name: without it no ruling can exist, and every verdict is
// exactly what it was before rulings existed. With it, every error propagates.
async function ruledMembers(tx: Db, epochId: string): Promise<Set<string>> {
  const [probe] = await tx
    .select({ table: sql<string | null>`to_regclass('public.hold_rulings')::text` })
    .from(epochs)
    .where(eq(epochs.id, epochId));
  if (!probe?.table) return new Set();
  const rows = await tx
    .select({ memberId: holdRulings.memberId })
    .from(holdRulings)
    .where(and(eq(holdRulings.epochId, epochId), eq(holdRulings.verdict, "not_payable")));
  return new Set(rows.map((r) => r.memberId));
}

// The gate's member stage (P9, P16) over `totals`, in their order. The gate runs it on the frozen
// totals; the read API runs it on an open epoch's live totals, where the link valid at closes_at
// is the current one and no hold result can count yet.
export async function judgeMembers(
  tx: Db,
  input: {
    epoch: Pick<Epoch, "id" | "communityId" | "closesAt">;
    totals: { memberId: string; pointUnits: bigint; wholePoints: bigint }[];
    testId: string;
    hold: HoldRequirement;
    now?: Date;
  },
): Promise<MemberVerdict[]> {
  const { epoch, hold } = input;
  // After the window no hold result can be recorded, so waiting for one would hold the epoch for
  // ever; a member waiting for clearance is then simply not paid.
  const windowOver =
    (input.now ?? new Date()).getTime() > epoch.closesAt.getTime() + HOLD_WINDOW_MS;
  const passed = await passesBefore(tx, {
    memberIds: input.totals.map((m) => m.memberId),
    testId: input.testId,
    before: epoch.closesAt,
  });
  const holdOf = new Map(
    (
      await tx
        .select({ check: holdChecks, observedAt: isoUs(holdChecks.observedAt) })
        .from(holdChecks)
        .where(eq(holdChecks.epochId, epoch.id))
    ).map((h) => [h.check.memberId, h]),
  );
  // Handles are bound for good and a new bind is refused when another member holds the handle,
  // so the current bindings are the ones the epoch was earned under.
  const shared = sharedHandleMembers(
    await tx
      .select({ id: membersTable.id, xHandles: membersTable.xHandles })
      .from(membersTable)
      .where(eq(membersTable.communityId, epoch.communityId)),
  );
  const cleared = new Set(
    (
      await tx
        .select({ memberId: sharedHandleClearances.memberId })
        .from(sharedHandleClearances)
        .where(eq(sharedHandleClearances.epochId, epoch.id))
    ).map((c) => c.memberId),
  );
  const ruled = await ruledMembers(tx, epoch.id);

  const members: MemberVerdict[] = [];
  for (const m of input.totals) {
    let reasons: MemberReason[] = [];
    if (m.pointUnits <= 0n) reasons.push("no_points");
    const link = await walletAt(tx, m.memberId, epoch.closesAt);
    const wallet = link?.method === "signature" ? link.wallet : null;
    if (!wallet) reasons.push("no_verified_wallet");
    const rulesTestPassedAt = passed.get(m.memberId) ?? null;
    if (rulesTestPassedAt === null) reasons.push("no_rules_test");
    // The balance matters only for a member who is otherwise payable (P16's candidates), and
    // only a decided result for exactly this wallet, mint and pinned threshold, read in the
    // window, counts.
    let applied: AppliedHold | null = null;
    if (reasons.length === 0 && hold.thresholdRaw > 0n) {
      const h = holdOf.get(m.memberId);
      const read = h?.check.observedAt?.getTime();
      if (
        h !== undefined &&
        (h.check.status === "holder" || h.check.status === "below") &&
        h.check.wallet === wallet &&
        h.check.mint === hold.mint &&
        BigInt(h.check.thresholdRaw) === hold.thresholdRaw &&
        read !== undefined &&
        read >= epoch.closesAt.getTime() &&
        read <= epoch.closesAt.getTime() + HOLD_WINDOW_MS
      ) {
        applied = h as AppliedHold;
      }
      // A recorded ruling decides only a read that never completed (pending or uncertain) once
      // the window is over; a holder or below observation is never overridden by one.
      const unread =
        h !== undefined && (h.check.status === "pending" || h.check.status === "uncertain");
      if (applied?.check.status === "below") reasons.push("below_hold");
      else if (!applied && windowOver && unread && ruled.has(m.memberId)) {
        reasons.push("hold_unread_ruled");
      } else if (!applied) reasons.push("hold_pending");
    }
    let status: MemberVerdict["status"] =
      reasons.length === 0
        ? "payable"
        : reasons.length === 1 && reasons[0] === "hold_pending"
          ? "held"
          : "not_payable";
    if (shared.has(m.memberId) && !cleared.has(m.memberId)) {
      // Uncleared, the balance only decides whether to wait: inside the window an unread one holds
      // the epoch, so the hold job reads it and a clearance can still pay the member. It never
      // enters the verdict, so a result committed at the window's edge cannot change a stored plan.
      const waiting = status === "held" && !windowOver;
      reasons = waiting
        ? ["hold_pending", "shared_handle"]
        : [...reasons.filter((r) => r !== "hold_pending" && r !== "below_hold"), "shared_handle"];
      status = waiting ? "held" : "not_payable";
      applied = null;
    }
    members.push({
      memberId: m.memberId,
      pointUnits: m.pointUnits.toString(),
      wholePoints: m.wholePoints.toString(),
      wallet,
      status,
      reasons,
      rulesTestPassedAt,
      holdResult: applied,
    });
  }
  return members;
}
