import {
  type CaptureSource,
  type ClaimV1,
  type CommunityV1,
  type ContributionRowV1,
  type ContributionsV1,
  type ContributionV1,
  creditRule,
  type EpochV1,
  exactPoints,
  type LeaderboardV1,
  type PointUnits,
  type RevisionV1,
  type SelectedV1,
  type WalletClaimsV1,
  type WalletRecordEpochV1,
  type WalletRecordV1,
  wholePoints,
} from "@hyphae/core";
import {
  communities,
  contributions,
  type Db,
  dailyPosts,
  distributionPublications,
  epochPayoutDecisions,
  epochPublications,
  epochs,
  leaves,
  memberWalletLinks,
  rewardConfigs,
  rewardDecisions,
  rewardDispatches,
  rewardEpochSnapshots,
  rewardIntakes,
  rewardNominations,
  rewardSnapshotEntries,
  rewardSnapshotMembers,
} from "@hyphae/db";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { type DistributionIntent, loadDistributionIntent } from "../payout/distribution-intent.js";
import { HOLD_WINDOW_MS } from "../payout/gate.js";
import { loadIntent, type PublicationIntent } from "../payout/intent.js";
import { StoredIntentInconsistent } from "../payout/stored-intent-error.js";
import { isoUs, readOnly } from "../pg.js";
import { amendmentsOf } from "../rewards/amendment.js";
import { RewardConfigPayload } from "../rewards/config.js";
import { correctionRecord, effortCriteriaRecord } from "../rewards/decisions.js";
import { selectEffective } from "../rewards/effective.js";
import { type AllTimeLeaderboard, addMsUs, type EpochApi } from "./schemas.js";
import {
  byDeadline,
  CHAIN_DEADLINE_MS,
  claimOf,
  firstV1Section,
  LOOKUPS_AT_ONCE,
  mapLimit,
  type PublicationFacts,
  type SettlementReader,
  settlementIntentOf,
  settlementIntentOfDistribution,
  settlementOf,
  walletClaimOf,
  walletPayoutOf,
} from "./settlement.js";
import { readVault } from "./vault.js";

// The public read API v1 (H-CONTRACT Part A). Every function selects named columns only, so no
// Telegram id, username, session, proof or idempotency key can reach a response (A5), and none
// takes a row lock (A12): an open epoch is provisional anyway, and final numbers come from the
// snapshot that close wrote under the lock.

type State = ContributionRowV1["state"];
type EpochRow = typeof epochs.$inferSelect;

export interface Page {
  offset: number;
  limit: number;
  member?: string | undefined;
}

export const dateUs = (d: Date) => d.toISOString().replace("Z", "000Z");

export async function findCommunity(tx: Db, mint: string) {
  const [row] = await tx
    .select({
      id: communities.id,
      mint: communities.mint,
      name: communities.name,
      pausedAt: communities.rewardIntakePausedAt,
      firstPaidEpoch: communities.firstPaidEpoch,
      chainAddress: communities.chainAddress,
    })
    .from(communities)
    .where(eq(communities.mint, mint));
  return row;
}

interface EpochView {
  row: EpochRow;
  opensAt: string;
  closesAt: string;
  snapshot: { id: string; closedAt: string; cutoffAssumption: string } | null;
}

export async function findEpochs(
  tx: Db,
  communityId: string,
  index?: number,
): Promise<EpochView[]> {
  const rows = await tx
    .select({
      row: epochs,
      opensAt: isoUs(epochs.opensAt),
      closesAt: isoUs(epochs.closesAt),
      snapshotId: rewardEpochSnapshots.id,
      closedAt: isoUs(rewardEpochSnapshots.closedAt),
      cutoffAssumption: rewardEpochSnapshots.cutoffAssumption,
    })
    .from(epochs)
    .leftJoin(rewardEpochSnapshots, eq(rewardEpochSnapshots.epochId, epochs.id))
    .where(
      and(
        eq(epochs.communityId, communityId),
        // Legacy epochs have no reward configuration and are never served.
        isNotNull(epochs.rewardConfigId),
        index === undefined ? undefined : eq(epochs.index, index),
      ),
    )
    .orderBy(desc(epochs.index));
  return rows.map((r) => ({
    row: r.row,
    opensAt: r.opensAt,
    closesAt: r.closesAt,
    snapshot:
      r.snapshotId && r.cutoffAssumption !== null
        ? { id: r.snapshotId, closedAt: r.closedAt, cutoffAssumption: r.cutoffAssumption }
        : null,
  }));
}

const isClosed = (e: EpochRow, now: Date) => now.getTime() >= e.closesAt.getTime();

// The time a read is as of: a fixed time, or the database's clock read as the first statement of
// the read's transaction, so `closed` and `as_of` agree with the snapshot the read sees.
export type ReadClock = Date | ((tx: Db) => Promise<Date>);
export const timeIn = (tx: Db, clock: ReadClock) =>
  clock instanceof Date ? Promise.resolve(clock) : clock(tx);

function epochStatus(e: EpochView, now: Date): EpochV1["status"] {
  if (e.snapshot) return "closed";
  if (isClosed(e.row, now)) return "closing";
  return now.getTime() < e.row.opensAt.getTime() ? "scheduled" : "open";
}

async function findEpoch(tx: Db, mint: string, index: number) {
  const community = await findCommunity(tx, mint);
  if (!community) return undefined;
  const [epoch] = await findEpochs(tx, community.id, index);
  return epoch ? { community, epoch } : undefined;
}

interface Entry {
  contributionId: string;
  memberId: string;
  state: State;
  decisionId: string | null;
  acceptedAt: string;
  taskId: string | null;
}

const intakeColumns = {
  contributionId: rewardIntakes.contributionId,
  memberId: rewardIntakes.memberId,
  acceptedAt: isoUs(rewardIntakes.acceptedAt),
  taskId: rewardIntakes.taskId,
};
const intakeOrder = [asc(rewardIntakes.acceptedAt), asc(rewardIntakes.contributionId)];
const intakeScope = (epoch: EpochView, member?: string) =>
  and(
    eq(rewardIntakes.epochId, epoch.row.id),
    member ? eq(rewardIntakes.memberId, member) : undefined,
  );

type EntryState = { state: State; decisionId: string | null };

// The state of each named contribution: the snapshot's once final; otherwise the O6 selection at
// closes_at, and once closes_at has passed, the reason close.ts will freeze (an unresolved model
// call outranks a late decision, which outranks nothing at all).
async function statesFor(
  tx: Db,
  epoch: EpochView,
  ids: string[],
  now: Date,
): Promise<Map<string, EntryState>> {
  const states = new Map<string, EntryState>();
  if (ids.length === 0) return states;
  if (epoch.snapshot) {
    const rows = await tx
      .select({
        contributionId: rewardSnapshotEntries.contributionId,
        decisionId: rewardSnapshotEntries.decisionId,
        reason: rewardSnapshotEntries.reason,
      })
      .from(rewardSnapshotEntries)
      .where(
        and(
          eq(rewardSnapshotEntries.snapshotId, epoch.snapshot.id),
          inArray(rewardSnapshotEntries.contributionId, ids),
        ),
      );
    for (const r of rows) {
      states.set(r.contributionId, { state: r.reason ?? "counted", decisionId: r.decisionId });
    }
    return states;
  }

  const cutoff = epoch.row.closesAt.getTime();
  const decisions = await tx
    .select({
      id: rewardDecisions.id,
      contributionId: rewardDecisions.contributionId,
      acceptedAt: rewardDecisions.acceptedAt,
    })
    .from(rewardDecisions)
    .where(inArray(rewardDecisions.contributionId, ids))
    .orderBy(asc(rewardDecisions.revision));
  const lineages = new Map<string, typeof decisions>();
  for (const d of decisions) {
    lineages.set(d.contributionId, [...(lineages.get(d.contributionId) ?? []), d]);
  }
  const selected = new Map(
    ids.map((id) => [
      id,
      (lineages.get(id) ?? []).findLast((d) => d.acceptedAt.getTime() < cutoff)?.id ?? null,
    ]),
  );
  const closing = isClosed(epoch.row, now);
  const undecided = ids.filter((id) => !selected.get(id));
  const uncertain = new Set(
    closing && undecided.length
      ? (
          await tx
            .select({ contributionId: rewardDispatches.contributionId })
            .from(rewardDispatches)
            .where(
              and(
                inArray(rewardDispatches.contributionId, undecided),
                inArray(rewardDispatches.state, ["dispatched", "pending_reconciliation"]),
              ),
            )
        ).map((d) => d.contributionId)
      : [],
  );
  for (const id of ids) {
    const decisionId = selected.get(id) ?? null;
    const state: State = decisionId
      ? "counted"
      : !closing
        ? "pending"
        : uncertain.has(id)
          ? "pending_reconciliation"
          : lineages.has(id)
            ? "excluded"
            : "pending_at_close";
    states.set(id, { state, decisionId });
  }
  return states;
}

function withStates(
  intakes: Omit<Entry, "state" | "decisionId">[],
  states: Map<string, EntryState>,
): Entry[] {
  return intakes.map((i) => {
    const s = states.get(i.contributionId);
    if (!s) throw new Error(`read: contribution ${i.contributionId} has no state`);
    return { ...i, ...s };
  });
}

// Every admitted contribution of the epoch, in intake order. Epoch counts and the leaderboard need
// all of them; a list page uses pageEntries instead.
async function epochEntries(tx: Db, epoch: EpochView, now: Date): Promise<Entry[]> {
  const intakes = await tx
    .select(intakeColumns)
    .from(rewardIntakes)
    .where(intakeScope(epoch))
    .orderBy(...intakeOrder);
  return withStates(
    intakes,
    await statesFor(
      tx,
      epoch,
      intakes.map((i) => i.contributionId),
      now,
    ),
  );
}

// One page, paged in SQL, with states computed for that page only.
async function pageEntries(
  tx: Db,
  epoch: EpochView,
  page: Page,
  now: Date,
): Promise<{ total: number; entries: Entry[] }> {
  const [count] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(rewardIntakes)
    .where(intakeScope(epoch, page.member));
  const intakes = await tx
    .select(intakeColumns)
    .from(rewardIntakes)
    .where(intakeScope(epoch, page.member))
    .orderBy(...intakeOrder)
    .limit(page.limit)
    .offset(page.offset);
  const states = await statesFor(
    tx,
    epoch,
    intakes.map((i) => i.contributionId),
    now,
  );
  return { total: Number(count?.n ?? 0), entries: withStates(intakes, states) };
}

type Wallet = Pick<ContributionRowV1, "wallet" | "wallet_status">;

// A wallet is served only if the link valid at `at` was signed (A5, D3).
async function publicWallets(tx: Db, memberIds: string[], at: Date): Promise<Map<string, Wallet>> {
  const out = new Map<string, Wallet>(
    memberIds.map((m) => [m, { wallet: null, wallet_status: "none" }]),
  );
  if (memberIds.length === 0) return out;
  const rows = await tx
    .select({
      memberId: memberWalletLinks.memberId,
      wallet: memberWalletLinks.wallet,
      method: memberWalletLinks.method,
    })
    .from(memberWalletLinks)
    .where(
      and(
        inArray(memberWalletLinks.memberId, memberIds),
        lte(memberWalletLinks.validFrom, at),
        or(isNull(memberWalletLinks.validTo), gt(memberWalletLinks.validTo, at)),
      ),
    );
  for (const r of rows) {
    out.set(
      r.memberId,
      r.method === "signature"
        ? { wallet: r.wallet, wallet_status: "verified" }
        : { wallet: null, wallet_status: "unverified" },
    );
  }
  return out;
}

const walletTime = (e: EpochRow, now: Date) => (isClosed(e, now) ? e.closesAt : now);

type Decision = typeof rewardDecisions.$inferSelect & { acceptedAtUs: string };

async function decisionsById(tx: Db, ids: string[]): Promise<Map<string, Decision>> {
  if (ids.length === 0) return new Map();
  const rows = await tx
    .select({ d: rewardDecisions, acceptedAtUs: isoUs(rewardDecisions.acceptedAt) })
    .from(rewardDecisions)
    .where(inArray(rewardDecisions.id, ids));
  return new Map(rows.map((r) => [r.d.id, { ...r.d, acceptedAtUs: r.acceptedAtUs }]));
}

const flagsOf = (d: Decision) => (d.flags as string[]).slice();

function selectedView(d: Decision): SelectedV1 {
  const flags = flagsOf(d);
  return {
    revision: d.revision,
    raw_quality: d.rawQuality,
    credited_quality: d.creditedQuality,
    credit_rule: creditRule(d.rawQuality, flags, d.creditedQuality),
    flags,
    effort: d.effort,
    timing_bps: d.timingBps,
    multiplier_bps: d.multiplierBps,
    point_units: d.pointUnits.toString(),
    points: exactPoints(d.pointUnits),
    explanation: d.explanation,
    corrected: d.correctionActor !== null,
  };
}

type Withdrawn = NonNullable<ContributionRowV1["withdrawn"]>;

// Organic's daily posts withdrawn before their score (rewards/daily-posts.ts retractDailyPost).
// Only Organic's are asked, so an image running before migration 0024 never reads its tables.
async function withdrawnPosts(tx: Db, ids: string[]): Promise<Map<string, Withdrawn>> {
  if (ids.length === 0) return new Map();
  const found = await tx
    .select({
      id: dailyPosts.contributionId,
      reason: dailyPosts.retractionReason,
      at: isoUs(dailyPosts.retractedAt),
    })
    .from(dailyPosts)
    .where(and(inArray(dailyPosts.contributionId, ids), isNotNull(dailyPosts.retractedAt)));
  return new Map(
    found.map((r) => [r.id, { reason: r.reason as Withdrawn["reason"], at: r.at }] as const),
  );
}

async function rows(
  tx: Db,
  epoch: EpochView,
  entries: Entry[],
  now: Date,
): Promise<ContributionRowV1[]> {
  const ids = entries.map((e) => e.contributionId);
  const contribs = ids.length
    ? await tx
        .select({
          id: contributions.id,
          kind: contributions.kind,
          url: contributions.url,
          source: sql<string | null>`${rewardIntakes.capture}->>'source'`,
        })
        .from(contributions)
        .leftJoin(rewardIntakes, eq(rewardIntakes.contributionId, contributions.id))
        .where(inArray(contributions.id, ids))
    : [];
  const byId = new Map(contribs.map((c) => [c.id, c]));
  const withdrawn = await withdrawnPosts(
    tx,
    contribs.flatMap((c) => (c.source === "organic_x_api" ? [c.id] : [])),
  );
  const decisions = await decisionsById(
    tx,
    entries.flatMap((e) => (e.decisionId ? [e.decisionId] : [])),
  );
  const memberIds = [...new Set(entries.map((e) => e.memberId))];
  const wallets = await publicWallets(tx, memberIds, walletTime(epoch.row, now));
  const closed = isClosed(epoch.row, now);
  return entries.map((e) => {
    const c = byId.get(e.contributionId);
    if (!c) throw new Error(`read: contribution ${e.contributionId} missing`);
    const d = e.state === "counted" && e.decisionId ? decisions.get(e.decisionId) : undefined;
    if (e.state === "counted" && !d) throw new Error(`read: decision ${e.decisionId} missing`);
    const wallet = wallets.get(e.memberId) ?? { wallet: null, wallet_status: "none" as const };
    const gone = withdrawn.get(e.contributionId);
    return {
      id: e.contributionId,
      epoch: {
        index: epoch.row.index,
        closes_at: epoch.closesAt,
        closed,
        final: epoch.snapshot !== null,
      },
      member_id: e.memberId,
      ...wallet,
      kind: c.kind,
      url: gone ? null : c.url,
      raid_id: e.taskId,
      accepted_at: e.acceptedAt,
      state: e.state,
      selected: d ? selectedView(d) : null,
      ...(gone ? { withdrawn: gone } : {}),
    };
  });
}

export async function readCommunity(
  db: Db,
  mint: string,
  clock: ReadClock,
  chain?: SettlementReader,
): Promise<CommunityV1 | null> {
  const until = Date.now() + CHAIN_DEADLINE_MS;
  const read = await readOnly(db, async (tx) => {
    const now = await timeIn(tx, clock);
    const community = await findCommunity(tx, mint);
    if (!community) return null;
    const list = await findEpochs(tx, community.id);
    const current = list.find(
      (e) => e.row.opensAt.getTime() <= now.getTime() && !isClosed(e.row, now),
    );
    const payouts = await payoutDecisionsOf(
      tx,
      list.map((e) => e.row.id),
    );
    return {
      mint: community.mint,
      name: community.name,
      reward_intake: (community.pausedAt ? "paused" : "open") as CommunityV1["reward_intake"],
      current_epoch: current?.row.index ?? null,
      epochs: list.map((e) =>
        withPayout(
          {
            index: e.row.index,
            opens_at: e.opensAt,
            closes_at: e.closesAt,
            status: epochStatus(e, now),
          },
          payouts.get(e.row.id),
        ),
      ),
      chainAddress: community.chainAddress,
      now,
    };
  });
  if (!read) return null;
  const { chainAddress, now, ...body } = read;
  const vault = await readVault({ mint: body.mint, chainAddress }, chain, until);
  return { ...body, vault, as_of: dateUs(now) };
}

// The recorded publication of an epoch, as the settlement sections need it: the epoch's own
// publication, or the distribution published under its index (the settle loop's, which pays every
// epoch rolled over before it).
export async function publicationFacts(
  tx: Db,
  epoch: EpochRow,
  firstPaidEpoch: number | null,
): Promise<PublicationFacts> {
  const published = epoch.publishTx !== null;
  const [row] = published
    ? await tx
        .select({ at: isoUs(epochs.publishedAt) })
        .from(epochs)
        .where(eq(epochs.id, epoch.id))
    : [];
  return {
    index: epoch.index,
    firstPaidEpoch,
    publishTx: epoch.publishTx,
    publishedAt: row?.at ?? null,
    intent: published ? await storedIntent(tx, epoch) : null,
  };
}

// The stored intent the epoch was recorded with. An epoch can hold an unsent single-epoch plan
// beside the distribution later published under its index (review F1, 2026-11-03), so neither is
// preferred: the recorded root picks one, and the chosen intent is loaded in full, every stored
// byte checked (a distribution's B7 manifests included). Only the roots are read first, so a
// publication whose root does not match is never parsed. The audit hash is then checked against
// the epoch account by the settlement read.
//
// When both roots match, both intents are loaded and validated in full before either is
// preferred (Codex round 2, 2026-11-04): the pot the epoch recorded must equal exactly one
// intent's gross. A candidate that fails validation, a pot that fits both, neither, or was never
// recorded serves no intent.
export interface IntentLoaders {
  own: (tx: Db, epochId: string) => Promise<PublicationIntent | null>;
  distribution: (tx: Db, epochId: string) => Promise<DistributionIntent | null>;
}

const DEFAULT_LOADERS: IntentLoaders = {
  own: loadIntent,
  distribution: loadDistributionIntent,
};

export async function storedIntent(
  tx: Db,
  epoch: EpochRow,
  loaders: IntentLoaders = DEFAULT_LOADERS,
) {
  if (epoch.root === null) return null;
  const [own] = await tx
    .select({ root: epochPublications.root })
    .from(epochPublications)
    .where(eq(epochPublications.epochId, epoch.id));
  const ownMatches = own?.root === epoch.root;
  if (ownMatches) {
    const [distribution] = await tx
      .select({ root: distributionPublications.root })
      .from(distributionPublications)
      .where(eq(distributionPublications.epochId, epoch.id));
    if (distribution?.root === epoch.root) return bothMatching(tx, epoch, loaders);
    const intent = await loaders.own(tx, epoch.id);
    return intent ? settlementIntentOf(intent) : null;
  }
  const [distribution] = await tx
    .select({ root: distributionPublications.root })
    .from(distributionPublications)
    .where(eq(distributionPublications.epochId, epoch.id));
  if (distribution?.root === epoch.root) {
    const intent = await loaders.distribution(tx, epoch.id);
    return intent ? settlementIntentOfDistribution(intent) : null;
  }
  return null;
}

async function bothMatching(tx: Db, epoch: EpochRow, loaders: IntentLoaders) {
  const own = await validated(() => loaders.own(tx, epoch.id));
  const distribution = await validated(() => loaders.distribution(tx, epoch.id));
  if (!own || !distribution || epoch.potLamports === null) return null;
  const pot = epoch.potLamports.toString();
  const ownFits = own.audit.settlement.gross_lamports === pot;
  const distributionFits = distribution.audit.settlement.gross_lamports === pot;
  if (ownFits === distributionFits) return null;
  return ownFits ? settlementIntentOf(own) : settlementIntentOfDistribution(distribution);
}

// A stored intent that fails its own consistency checks is no intent (matched by class, whatever
// the message); any other error (the database, say) is not a verdict on the intent and propagates.
async function validated<T>(load: () => Promise<T | null>): Promise<T | null> {
  try {
    return await load();
  } catch (error) {
    if (error instanceof StoredIntentInconsistent) return null;
    throw error;
  }
}

type PayoutDecision = NonNullable<EpochV1["payout"]>;

// What the settle loop decided for each of `epochIds`, by epoch id; an epoch without a decision
// is absent. `distributed_in` is the index of the epoch the distribution is published under.
async function payoutDecisionsOf(
  tx: Db,
  epochIds: readonly string[],
): Promise<Map<string, PayoutDecision>> {
  if (epochIds.length === 0) return new Map();
  const rows = await tx
    .select({
      epochId: epochPayoutDecisions.epochId,
      outcome: epochPayoutDecisions.outcome,
      distributedIn: epochs.index,
    })
    .from(epochPayoutDecisions)
    .leftJoin(epochs, eq(epochs.id, epochPayoutDecisions.distributionEpochId))
    .where(inArray(epochPayoutDecisions.epochId, [...epochIds]));
  const out = new Map<string, PayoutDecision>();
  for (const r of rows) {
    const status = r.outcome as PayoutDecision["status"];
    out.set(r.epochId, {
      status,
      distributed_in: status === "rolled_over" ? null : r.distributedIn,
    });
  }
  return out;
}

const withPayout = <T>(body: T, payout: PayoutDecision | undefined): T =>
  payout ? { ...body, payout } : body;

// The database is read in one snapshot; the chain is read after it, with no transaction open.
export async function readEpoch(
  db: Db,
  mint: string,
  index: number,
  clock: ReadClock,
  chain?: SettlementReader,
  deadlineMs = CHAIN_DEADLINE_MS,
): Promise<EpochApi | null> {
  const read = await readOnly(db, async (tx) => {
    const now = await timeIn(tx, clock);
    const found = await findEpoch(tx, mint, index);
    if (!found) return null;
    const { community, epoch } = found;
    const [config] = await tx
      .select({ id: rewardConfigs.id, payload: rewardConfigs.payload })
      .from(rewardConfigs)
      .where(eq(rewardConfigs.id, epoch.row.rewardConfigId ?? ""));
    if (!config) throw new Error(`read: config of epoch ${epoch.row.id} missing`);
    const payload = RewardConfigPayload.parse(config.payload);

    const entries = await epochEntries(tx, epoch, now);
    const count = (s: State) => entries.filter((e) => e.state === s).length;
    const decisions = await decisionsById(
      tx,
      entries.flatMap((e) => (e.state === "counted" && e.decisionId ? [e.decisionId] : [])),
    );
    const total = [...decisions.values()].reduce((sum, d) => sum + d.pointUnits, 0n);

    const body: Omit<EpochV1, "allocation" | "payment" | "settlement"> = {
      community: { mint: community.mint, name: community.name },
      index: epoch.row.index,
      opens_at: epoch.opensAt,
      closes_at: epoch.closesAt,
      status: epochStatus(epoch, now),
      closed: isClosed(epoch.row, now),
      final: epoch.snapshot !== null,
      as_of: dateUs(now),
      config: {
        id: config.id,
        rubric_version: payload.rubric.version,
        prompt_version: payload.scoring.promptVersion,
        effort_multiplier_bps: payload.effort.multiplierBps,
        slot_limit: payload.effort.slotLimit,
        payload: config.payload as Record<string, unknown>,
      },
      amendments: (await amendmentsOf(tx, epoch.row.id)).map(
        ({ row: a, effectiveAtUs, recordedAtUs }) => ({
          effective_at: effectiveAtUs,
          recorded_at: recordedAtUs,
          actor: a.actor,
          reason: a.reason,
          from: {
            config_id: a.fromConfigId,
            prompt_version: a.fromPromptVersion,
            prompt_template_hash: a.fromPromptTemplateHash,
          },
          to: {
            config_id: a.toConfigId,
            prompt_version: a.toPromptVersion,
            prompt_template_hash: a.toPromptTemplateHash,
          },
        }),
      ),
      counts: {
        contributions: entries.length,
        members: new Set(entries.map((e) => e.memberId)).size,
        counted: count("counted"),
        pending: count("pending"),
        pending_at_close: count("pending_at_close"),
        pending_reconciliation: count("pending_reconciliation"),
        excluded: count("excluded"),
      },
      totals: { point_units: total.toString(), points: exactPoints(total) },
      snapshot: epoch.snapshot
        ? {
            status: "frozen",
            closed_at: epoch.snapshot.closedAt,
            cutoff_assumption: epoch.snapshot.cutoffAssumption,
          }
        : { status: "not_frozen" },
    };
    const hold = {
      min_hold_units: BigInt(payload.rubric.minHoldUnits).toString(),
      hold_checked_from: epoch.closesAt,
      hold_checked_until: addMsUs(epoch.closesAt, HOLD_WINDOW_MS),
    };
    return {
      body: withPayout(body, (await payoutDecisionsOf(tx, [epoch.row.id])).get(epoch.row.id)),
      hold,
      facts: await publicationFacts(tx, epoch.row, community.firstPaidEpoch),
    };
  });
  if (!read) return null;
  const [settlement, decimals] = await Promise.all([
    settlementOf(read.facts, chain, deadlineMs),
    mintDecimalsOf(mint, chain, deadlineMs),
  ]);
  return {
    ...read.body,
    allocation: firstV1Section(settlement.allocation),
    payment: firstV1Section(settlement.payment),
    settlement,
    eligibility: { ...read.hold, mint_decimals: decimals },
  };
}

// The hold is a balance of the community's mint, so its decimals come from the chain.
async function mintDecimalsOf(
  mint: string,
  chain: SettlementReader | undefined,
  deadlineMs: number,
): Promise<number | null> {
  if (!chain?.mintDecimals) return null;
  const work = chain.mintDecimals(mint).catch(() => null);
  return byDeadline(work, Date.now() + deadlineMs, null);
}

export async function readClaim(
  db: Db,
  mint: string,
  index: number,
  wallet: string,
  clock: ReadClock,
  chain?: SettlementReader,
  deadlineMs = CHAIN_DEADLINE_MS,
): Promise<ClaimV1 | null> {
  const { now, facts } = await readOnly(db, async (tx) => {
    const now = await timeIn(tx, clock);
    const found = await findEpoch(tx, mint, index);
    return {
      now,
      facts: found
        ? await publicationFacts(tx, found.epoch.row, found.community.firstPaidEpoch)
        : null,
    };
  });
  const claim = facts && (await claimOf(facts, chain, wallet, deadlineMs));
  return claim ? { community: { mint }, ...claim, as_of: dateUs(now) } : null;
}

// Every leaf of `wallet` in a recorded publication of a served epoch, in any community, newest
// publication first. The page bounds the chain reads; they share one deadline.
export async function readWalletClaims(
  db: Db,
  wallet: string,
  page: { offset: number; limit: number },
  clock: ReadClock,
  chain?: SettlementReader,
  deadlineMs = CHAIN_DEADLINE_MS,
): Promise<WalletClaimsV1> {
  const { now, total, rows } = await readOnly(db, async (tx) => {
    const now = await timeIn(tx, clock);
    // A recorded publication is the epoch's own intent or a distribution under its index.
    const published = and(
      eq(leaves.wallet, wallet),
      isNotNull(epochs.publishTx),
      isNotNull(epochs.rewardConfigId),
      or(isNotNull(epochPublications.id), isNotNull(distributionPublications.id)),
      or(isNull(communities.firstPaidEpoch), gte(epochs.index, communities.firstPaidEpoch)),
    );
    const [counted] = await tx
      .select({ total: count() })
      .from(leaves)
      .innerJoin(epochs, eq(epochs.id, leaves.epochId))
      .innerJoin(communities, eq(communities.id, epochs.communityId))
      .leftJoin(epochPublications, eq(epochPublications.epochId, epochs.id))
      .leftJoin(distributionPublications, eq(distributionPublications.epochId, epochs.id))
      .where(published);
    const found = await tx
      .select({ mint: communities.mint, firstPaidEpoch: communities.firstPaidEpoch, epoch: epochs })
      .from(leaves)
      .innerJoin(epochs, eq(epochs.id, leaves.epochId))
      .innerJoin(communities, eq(communities.id, epochs.communityId))
      .leftJoin(epochPublications, eq(epochPublications.epochId, epochs.id))
      .leftJoin(distributionPublications, eq(distributionPublications.epochId, epochs.id))
      .where(published)
      .orderBy(desc(epochs.publishedAt), asc(communities.mint), desc(epochs.index))
      .offset(page.offset)
      .limit(page.limit);
    const rows: { mint: string; facts: PublicationFacts }[] = [];
    for (const r of found) {
      rows.push({ mint: r.mint, facts: await publicationFacts(tx, r.epoch, r.firstPaidEpoch) });
    }
    return { now, total: counted?.total ?? 0, rows };
  });
  const until = Date.now() + deadlineMs;
  const claims = await mapLimit(rows, LOOKUPS_AT_ONCE, async ({ mint, facts }) => {
    const claim = await walletClaimOf(facts, chain, wallet, until);
    // The leaves table is recorded from the stored intent, so a leaf missing from it is corrupt.
    if (!claim) throw new Error(`read: epoch ${facts.index} of ${mint} lacks a recorded leaf`);
    return { community: { mint }, ...claim };
  });
  return {
    wallet,
    as_of: dateUs(now),
    total_claims: Number(total),
    offset: page.offset,
    limit: page.limit,
    claims,
  };
}

type RecordItem = WalletRecordEpochV1["contributions"][number];

function tally(items: RecordItem[]): WalletRecordEpochV1["totals"] {
  const counted = items.flatMap((i) => (i.credited_quality === null ? [] : [i.credited_quality]));
  const units = items.reduce((sum, i) => sum + BigInt(i.point_units ?? 0), 0n);
  const quality = counted.reduce((sum, q) => sum + q, 0);
  return {
    contributions: items.length,
    counted: counted.length,
    credited: counted.filter((q) => q > 0).length,
    average_credited_quality: counted.length
      ? Math.round((quality * 100) / counted.length) / 100
      : null,
    point_units: units.toString(),
    points: exactPoints(units),
  };
}

// A wallet's public record: every epoch whose public reads show `wallet` for a member (the signed
// link valid at the close, or now while open, as publicWallets serves it) or a leaf of `wallet` in
// a recorded publication, across communities, newest first. Null when there is none, so the route
// cannot tell whether a wallet is linked at all.
export async function readWalletRecord(
  db: Db,
  wallet: string,
  page: { offset: number; limit: number },
  clock: ReadClock,
  chain?: SettlementReader,
  deadlineMs = CHAIN_DEADLINE_MS,
): Promise<WalletRecordV1 | null> {
  const read = await readOnly(db, async (tx) => {
    const now = await timeIn(tx, clock);
    // One statement finds the public intakes. A wallet with none, signed or not, costs this query
    // and the leaves query alone, so the route's timing cannot reveal a private link. The link must be valid at
    // walletTime, least(closes_at, now), spelled out so `now` stays a typed parameter.
    const intakes = await tx
      .select({ ...intakeColumns, epochId: rewardIntakes.epochId, communityId: epochs.communityId })
      .from(memberWalletLinks)
      .innerJoin(epochs, eq(epochs.communityId, memberWalletLinks.communityId))
      .innerJoin(
        rewardIntakes,
        and(
          eq(rewardIntakes.epochId, epochs.id),
          eq(rewardIntakes.memberId, memberWalletLinks.memberId),
        ),
      )
      .where(
        and(
          eq(memberWalletLinks.wallet, wallet),
          eq(memberWalletLinks.method, "signature"),
          isNotNull(epochs.rewardConfigId),
          lte(memberWalletLinks.validFrom, epochs.closesAt),
          lte(memberWalletLinks.validFrom, now),
          or(
            isNull(memberWalletLinks.validTo),
            gt(memberWalletLinks.validTo, epochs.closesAt),
            gt(memberWalletLinks.validTo, now),
          ),
        ),
      )
      .orderBy(...intakeOrder);
    // The wallet's leaves in recorded publications, as readWalletClaims serves them. A distribution
    // pays members with no intake in its index epoch, so its leaf adds that epoch (review F3,
    // 2026-11-03). Always run, so the cost is the same for every wallet.
    const paid = await tx
      .select({
        epochId: leaves.epochId,
        memberId: leaves.memberId,
        communityId: epochs.communityId,
      })
      .from(leaves)
      .innerJoin(epochs, eq(epochs.id, leaves.epochId))
      .innerJoin(communities, eq(communities.id, epochs.communityId))
      .where(
        and(
          eq(leaves.wallet, wallet),
          isNotNull(epochs.publishTx),
          isNotNull(epochs.rewardConfigId),
          or(isNull(communities.firstPaidEpoch), gte(epochs.index, communities.firstPaidEpoch)),
        ),
      );
    if (intakes.length === 0 && paid.length === 0) return null;
    const found = await tx
      .select({
        id: communities.id,
        mint: communities.mint,
        name: communities.name,
        firstPaidEpoch: communities.firstPaidEpoch,
      })
      .from(communities)
      .where(
        inArray(communities.id, [...new Set([...intakes, ...paid].map((i) => i.communityId))]),
      );

    // One row per epoch and member: a member with intake and a leaf in the same epoch is shown
    // once, so a payout appears once.
    const shown: { community: (typeof found)[number]; epoch: EpochView; memberId: string }[] = [];
    for (const community of found) {
      for (const epoch of await findEpochs(tx, community.id)) {
        const members = [...intakes, ...paid]
          .filter((i) => i.epochId === epoch.row.id)
          .map((i) => i.memberId);
        for (const memberId of new Set(members)) shown.push({ community, epoch, memberId });
      }
    }
    const kinds = new Map(
      (
        await tx
          .select({ id: contributions.id, kind: contributions.kind })
          .from(contributions)
          .where(
            inArray(
              contributions.id,
              intakes.map((i) => i.contributionId),
            ),
          )
      ).map((c) => [c.id, c.kind]),
    );

    const taken: { epoch: Omit<WalletRecordEpochV1, "payout">; source: (typeof shown)[number] }[] =
      [];
    for (const s of shown) {
      const mine = intakes.filter((i) => i.epochId === s.epoch.row.id && i.memberId === s.memberId);
      const entries = withStates(
        mine,
        await statesFor(
          tx,
          s.epoch,
          mine.map((i) => i.contributionId),
          now,
        ),
      );
      const decisions = await decisionsById(
        tx,
        entries.flatMap((e) => (e.state === "counted" && e.decisionId ? [e.decisionId] : [])),
      );
      const items = entries.map((e): RecordItem => {
        const kind = kinds.get(e.contributionId);
        if (!kind) throw new Error(`read: contribution ${e.contributionId} missing`);
        const d = e.state === "counted" && e.decisionId ? decisions.get(e.decisionId) : undefined;
        if (e.state === "counted" && !d) throw new Error(`read: decision ${e.decisionId} missing`);
        return {
          id: e.contributionId,
          kind,
          accepted_at: e.acceptedAt,
          state: e.state,
          credited_quality: d ? d.creditedQuality : null,
          point_units: d ? d.pointUnits.toString() : null,
          points: d ? exactPoints(d.pointUnits) : null,
        };
      });
      taken.push({
        epoch: {
          community: { mint: s.community.mint, name: s.community.name },
          index: s.epoch.row.index,
          opens_at: s.epoch.opensAt,
          closes_at: s.epoch.closesAt,
          status: epochStatus(s.epoch, now),
          member_id: s.memberId,
          totals: tally(items),
          contributions: items,
        },
        source: s,
      });
    }
    // Newest first. The timestamps share one format, so they order as strings.
    taken.sort(({ epoch: a }, { epoch: b }) =>
      a.closes_at !== b.closes_at
        ? a.closes_at < b.closes_at
          ? 1
          : -1
        : a.community.mint !== b.community.mint
          ? a.community.mint < b.community.mint
            ? -1
            : 1
          : b.index - a.index,
    );
    const slice: { epoch: Omit<WalletRecordEpochV1, "payout">; facts: PublicationFacts }[] = [];
    for (const { epoch, source } of taken.slice(page.offset, page.offset + page.limit)) {
      const facts = await publicationFacts(tx, source.epoch.row, source.community.firstPaidEpoch);
      slice.push({ epoch, facts });
    }
    return { now, all: taken.map((e) => e.epoch), slice };
  });
  if (!read) return null;
  const { now } = read;

  const until = Date.now() + deadlineMs;
  const shownEpochs = await mapLimit(read.slice, LOOKUPS_AT_ONCE, async ({ epoch, facts }) => ({
    ...epoch,
    payout: await walletPayoutOf(facts, chain, wallet, epoch.member_id, until),
  }));
  const byMint = new Map<string, { name: string; epochs: typeof read.all }>();
  for (const e of read.all) {
    const c = byMint.get(e.community.mint) ?? { name: e.community.name, epochs: [] };
    c.epochs.push(e);
    byMint.set(e.community.mint, c);
  }
  const items = (of: typeof read.all) => of.flatMap((e) => e.contributions);
  return {
    wallet,
    as_of: dateUs(now),
    totals: { communities: byMint.size, epochs: read.all.length, ...tally(items(read.all)) },
    communities: [...byMint]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([mint, c]) => ({
        mint,
        name: c.name,
        totals: { epochs: c.epochs.length, ...tally(items(c.epochs)) },
      })),
    total_epochs: read.all.length,
    offset: page.offset,
    limit: page.limit,
    epochs: shownEpochs,
  };
}

export async function readContributions(
  db: Db,
  mint: string,
  index: number,
  page: Page,
  clock: ReadClock,
): Promise<ContributionsV1 | null> {
  return readOnly(db, async (tx) => {
    const now = await timeIn(tx, clock);
    const found = await findEpoch(tx, mint, index);
    if (!found) return null;
    const { community, epoch } = found;
    const { total, entries } = await pageEntries(tx, epoch, page, now);
    return {
      community: { mint: community.mint },
      epoch: {
        index: epoch.row.index,
        closed: isClosed(epoch.row, now),
        final: epoch.snapshot !== null,
      },
      as_of: dateUs(now),
      total_contributions: total,
      offset: page.offset,
      limit: page.limit,
      contributions: await rows(tx, epoch, entries, now),
    };
  });
}

interface MemberTotal {
  memberId: string;
  units: bigint;
  whole: bigint;
}
interface MemberCounts {
  contributions: number;
  counted: number;
  pending: number;
}
const noCounts = (): MemberCounts => ({ contributions: 0, counted: 0, pending: 0 });

// One epoch's points per member: the frozen snapshot once it exists, else the live selection.
export async function epochTotals(tx: Db, epoch: EpochView): Promise<MemberTotal[]> {
  if (epoch.snapshot) {
    return tx
      .select({
        memberId: rewardSnapshotMembers.memberId,
        units: rewardSnapshotMembers.pointUnits,
        whole: rewardSnapshotMembers.wholePoints,
      })
      .from(rewardSnapshotMembers)
      .where(eq(rewardSnapshotMembers.snapshotId, epoch.snapshot.id));
  }
  const { totals } = await selectEffective(tx, epoch.row.id, epoch.row.closesAt);
  return totals.map((m) => ({
    memberId: m.memberId,
    units: BigInt(m.pointUnits),
    whole: BigInt(m.wholePoints),
  }));
}

function countEntries(entries: Entry[], into = new Map<string, MemberCounts>()) {
  for (const e of entries) {
    const c = into.get(e.memberId) ?? noCounts();
    c.contributions += 1;
    if (e.state === "counted") c.counted += 1;
    if (e.state === "pending") c.pending += 1;
    into.set(e.memberId, c);
  }
  return into;
}

// Highest points first, then member id; competition ranking, so ties share the rank of their first
// position. The page's rows, each with its rank, counts and wallet.
async function boardPage(
  tx: Db,
  totals: MemberTotal[],
  counts: Map<string, MemberCounts>,
  page: Page,
  walletsAt: Date,
): Promise<LeaderboardV1["entries"]> {
  totals.sort((a, b) =>
    a.units !== b.units ? (a.units > b.units ? -1 : 1) : a.memberId < b.memberId ? -1 : 1,
  );
  const ranks: number[] = [];
  totals.forEach((m, i) => {
    const prev = totals[i - 1];
    ranks.push(prev && prev.units === m.units ? (ranks[i - 1] ?? i + 1) : i + 1);
  });
  const slice = totals.slice(page.offset, page.offset + page.limit);
  const wallets = await publicWallets(
    tx,
    slice.map((m) => m.memberId),
    walletsAt,
  );
  return slice.map((m, i) => {
    if (m.whole !== wholePoints(m.units as PointUnits)) {
      throw new Error(`read: member ${m.memberId} whole points disagree with their units`);
    }
    return {
      rank: ranks[page.offset + i] ?? page.offset + i + 1,
      member_id: m.memberId,
      ...(wallets.get(m.memberId) ?? { wallet: null, wallet_status: "none" as const }),
      point_units: m.units.toString(),
      points: exactPoints(m.units),
      whole_points: m.whole.toString(),
      ...(counts.get(m.memberId) ?? noCounts()),
    };
  });
}

export async function readLeaderboard(
  db: Db,
  mint: string,
  index: number,
  page: Page,
  clock: ReadClock,
): Promise<LeaderboardV1 | null> {
  return readOnly(db, async (tx) => {
    const now = await timeIn(tx, clock);
    const found = await findEpoch(tx, mint, index);
    if (!found) return null;
    const { community, epoch } = found;
    const entries = await epochEntries(tx, epoch, now);
    const totals = await epochTotals(tx, epoch);
    return {
      community: { mint: community.mint },
      epoch: { index: epoch.row.index, opens_at: epoch.opensAt, closes_at: epoch.closesAt },
      closed: isClosed(epoch.row, now),
      final: epoch.snapshot !== null,
      as_of: dateUs(now),
      total_entries: totals.length,
      total_contributions: entries.length,
      offset: page.offset,
      limit: page.limit,
      entries: await boardPage(tx, totals, countEntries(entries), page, walletTime(epoch.row, now)),
    };
  });
}

// Every served epoch summed per member. Whole points are those of the summed units, rounded once,
// like an epoch's; wallets are the signed links valid now.
export async function readAllTimeLeaderboard(
  db: Db,
  mint: string,
  page: Page,
  clock: ReadClock,
): Promise<AllTimeLeaderboard | null> {
  return readOnly(db, async (tx) => {
    const now = await timeIn(tx, clock);
    const community = await findCommunity(tx, mint);
    if (!community) return null;
    const served = await findEpochs(tx, community.id);
    const sums = new Map<string, bigint>();
    const counts = new Map<string, MemberCounts>();
    let contributionCount = 0;
    for (const epoch of served) {
      const entries = await epochEntries(tx, epoch, now);
      contributionCount += entries.length;
      countEntries(entries, counts);
      for (const m of await epochTotals(tx, epoch))
        sums.set(m.memberId, (sums.get(m.memberId) ?? 0n) + m.units);
    }
    const totals = [...sums].map(([memberId, units]) => ({
      memberId,
      units,
      whole: wholePoints(units as PointUnits),
    }));
    return {
      community: { mint: community.mint },
      epoch: null,
      closed: served.length > 0 && served.every((e) => isClosed(e.row, now)),
      final: served.length > 0 && served.every((e) => e.snapshot !== null),
      as_of: dateUs(now),
      total_entries: totals.length,
      total_contributions: contributionCount,
      offset: page.offset,
      limit: page.limit,
      entries: await boardPage(tx, totals, counts, page, now),
    };
  });
}

export async function readContribution(
  db: Db,
  contributionId: string,
  clock: ReadClock,
): Promise<ContributionV1 | null> {
  return readOnly(db, async (tx) => {
    const now = await timeIn(tx, clock);
    const [intake] = await tx
      .select({
        id: rewardIntakes.id,
        epochId: rewardIntakes.epochId,
        configId: rewardIntakes.configId,
        communityId: rewardIntakes.communityId,
        memberId: rewardIntakes.memberId,
        capture: rewardIntakes.capture,
        reentryOf: rewardIntakes.reentryOf,
        acceptedAt: rewardIntakes.acceptedAt,
      })
      .from(rewardIntakes)
      .where(eq(rewardIntakes.contributionId, contributionId));
    if (!intake) return null;
    const [community] = await tx
      .select({ mint: communities.mint, firstPaidEpoch: communities.firstPaidEpoch })
      .from(communities)
      .where(eq(communities.id, intake.communityId));
    const [epochRow] = await tx
      .select({ index: epochs.index })
      .from(epochs)
      .where(and(eq(epochs.id, intake.epochId), isNotNull(epochs.rewardConfigId)));
    if (!community || !epochRow) return null;
    const [epoch] = await findEpochs(tx, intake.communityId, epochRow.index);
    if (!epoch) return null;

    const [intakeRow] = await tx
      .select(intakeColumns)
      .from(rewardIntakes)
      .where(eq(rewardIntakes.contributionId, contributionId));
    const [entry] = intakeRow
      ? withStates([intakeRow], await statesFor(tx, epoch, [contributionId], now))
      : [];
    if (!entry) throw new Error(`read: contribution ${contributionId} missing from its epoch`);
    const [row] = await rows(tx, epoch, [entry], now);
    if (!row) throw new Error("read: row");

    const [content] = await tx
      .select({ text: contributions.text })
      .from(contributions)
      .where(eq(contributions.id, contributionId));

    const lineage = (
      await tx
        .select({ d: rewardDecisions, acceptedAtUs: isoUs(rewardDecisions.acceptedAt) })
        .from(rewardDecisions)
        .where(eq(rewardDecisions.contributionId, contributionId))
        .orderBy(asc(rewardDecisions.revision))
    ).map((r): Decision => ({ ...r.d, acceptedAtUs: r.acceptedAtUs }));
    const cutoff = epoch.row.closesAt.getTime();
    const selected = lineage.findLast((d) => d.acceptedAt.getTime() < cutoff);
    if (epoch.snapshot && (row.selected?.revision ?? null) !== (selected?.revision ?? null)) {
      throw new Error(`read: contribution ${contributionId} disagrees with its snapshot`);
    }

    const dispatchIds = lineage.flatMap((d) => (d.dispatchId ? [d.dispatchId] : []));
    const dispatches = dispatchIds.length
      ? await tx
          .select({
            id: rewardDispatches.id,
            model: rewardDispatches.model,
            promptVersion: rewardDispatches.promptVersion,
            promptHash: rewardDispatches.promptHash,
            inputHash: rewardDispatches.inputHash,
            outputHash: rewardDispatches.outputHash,
            latencyMs: rewardDispatches.latencyMs,
            costMicroUsd: rewardDispatches.costMicroUsd,
          })
          .from(rewardDispatches)
          .where(inArray(rewardDispatches.id, dispatchIds))
      : [];
    const dispatchById = new Map(dispatches.map((d) => [d.id, d]));

    const revisions = lineage.map((d): RevisionV1 => {
      const flags = flagsOf(d);
      const dispatch = d.dispatchId ? dispatchById.get(d.dispatchId) : undefined;
      if (d.dispatchId && !dispatch?.outputHash) {
        throw new Error(`read: decision ${d.id} has no completed dispatch`);
      }
      return {
        revision: d.revision,
        status:
          d.acceptedAt.getTime() >= cutoff
            ? "late"
            : d.id === selected?.id
              ? "selected"
              : "superseded",
        accepted_at: d.acceptedAtUs,
        affects_allocation: d.affectsAllocation,
        source: d.correctionActor ? "correction" : "model",
        raw_quality: d.rawQuality,
        credited_quality: d.creditedQuality,
        credit_rule: creditRule(d.rawQuality, flags, d.creditedQuality),
        flags,
        effort: d.effort,
        effort_criteria: effortCriteriaRecord(d),
        timing_bps: d.timingBps,
        multiplier_bps: d.multiplierBps,
        point_units: d.pointUnits.toString(),
        points: exactPoints(d.pointUnits),
        explanation: d.explanation,
        model:
          dispatch && !d.correctionActor
            ? {
                model: dispatch.model,
                prompt_version: dispatch.promptVersion,
                prompt_hash: dispatch.promptHash,
                input_hash: dispatch.inputHash,
                output_hash: dispatch.outputHash ?? "",
                latency_ms: dispatch.latencyMs,
                cost_micro_usd: dispatch.costMicroUsd,
              }
            : null,
        correction: correctionRecord(d),
      };
    });

    const linkedContribution = async (where: SQL | undefined) => {
      const [r] = await tx
        .select({ contributionId: rewardIntakes.contributionId })
        .from(rewardIntakes)
        .where(where);
      return r?.contributionId ?? null;
    };
    const [nomination] = await tx
      .select({ kind: rewardNominations.kind, state: rewardNominations.state })
      .from(rewardNominations)
      .where(eq(rewardNominations.contributionId, contributionId))
      .orderBy(desc(rewardNominations.acceptedAt))
      .limit(1);
    const capture = intake.capture as {
      source: CaptureSource;
      capturedAt: string;
      limitations: string[];
    };
    // Two amendments can pin one config (the way back); the later one in effect at admission rules.
    const admittedUnder = (await amendmentsOf(tx, intake.epochId)).findLast(
      (a) =>
        a.row.toConfigId === intake.configId &&
        a.row.effectiveAt.getTime() <= intake.acceptedAt.getTime(),
    );

    return {
      ...row,
      community: { mint: community.mint },
      // A withdrawn daily post keeps its record, not its words.
      text: row.withdrawn ? "" : (content?.text ?? ""),
      capture: {
        source: capture.source,
        captured_at: dateUs(new Date(capture.capturedAt)),
        limitations: capture.limitations,
      },
      reentry_of: intake.reentryOf
        ? await linkedContribution(eq(rewardIntakes.id, intake.reentryOf))
        : null,
      reentered_as: await linkedContribution(eq(rewardIntakes.reentryOf, intake.id)),
      nomination: nomination ?? null,
      revisions,
      amendment: admittedUnder
        ? {
            effective_at: admittedUnder.effectiveAtUs,
            prompt_version: admittedUnder.row.toPromptVersion,
          }
        : null,
    };
  });
}
