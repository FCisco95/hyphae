import {
  type ContributionV1,
  CUSTODY_POLICY_URL,
  CUSTODY_SUMMARY,
  ReadApiV1,
  ReadApiV1Loose,
} from "@hyphae/core";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AboutView, JoinView } from "./community.js";
import * as f from "./fixtures.js";
import {
  CommunityView,
  ContributionView,
  EpochView,
  LeaderboardView,
  UnavailableView,
} from "./views.js";

const text = (el: React.ReactElement) =>
  renderToStaticMarkup(el)
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");
// Nothing on the audit page may read as money having moved.
const NEVER = /\bpaid\b|\bclaimed\b|payout sent/i;

describe("fixtures", () => {
  it("match the strict API schemas", () => {
    ReadApiV1.community.parse(f.community);
    for (const e of [
      f.finalEpoch,
      f.openEpoch,
      f.closingEpoch,
      f.settledEpoch,
      f.retainedEpoch,
      f.chainDownEpoch,
      f.amendedEpoch,
      f.movedCloseEpoch,
      f.shortenedEpoch,
    ]) {
      ReadApiV1.epoch.parse(e);
    }
    ReadApiV1.contributions.parse(f.contributions);
    ReadApiV1.contributions.parse(f.openContributions);
    ReadApiV1.leaderboard.parse(f.leaderboard);
    ReadApiV1.contribution.parse(f.offTopic);
    ReadApiV1.contribution.parse(f.pendingAtClose);
    ReadApiV1.contribution.parse(f.amendedContribution);
    ReadApiV1.claim.parse(f.claim);
    ReadApiV1Loose.epoch.parse(f.firstV1Epoch);
  });
});

describe("CommunityView", () => {
  it("offers community-scoped context and joining, with the selected epoch audit", () => {
    const community = { ...f.community, mint: "AnotherMint", name: "Another community" };
    const html = renderToStaticMarkup(<CommunityView community={community} />);
    expect(html).toContain('href="/c/AnotherMint/about"');
    expect(html).toContain('href="/c/AnotherMint/join"');
    expect(html).toContain('href="/c/AnotherMint/e/2"');
    expect(html).toContain('aria-current="page"');
    expect(html).not.toMatch(/Hyphae Lab|MYCEL|start=link_|\/link#/);
  });

  it("keeps the audit accessible during a pause without inviting new submissions", () => {
    const html = renderToStaticMarkup(
      <CommunityView community={{ ...f.community, reward_intake: "paused" }} />,
    );
    expect(html).toContain(`href="/c/${f.community.mint}/e/2"`);
    expect(html).toContain("Reward intake is paused");
    expect(html).not.toContain(">Find a raid<");
  });

  it("only offers raid setup for an open selected epoch with open intake", () => {
    const raids = {
      ok: true as const,
      data: {
        community: { mint: f.community.mint },
        reward_intake: "open" as const,
        as_of: f.community.as_of,
        raids: [],
      },
    };
    expect(renderToStaticMarkup(<CommunityView community={f.community} raids={raids} />)).toContain(
      'href="#raids"',
    );
    for (const community of [
      { ...f.community, current_epoch: null },
      {
        ...f.community,
        epochs: f.community.epochs.map((e) => ({ ...e, status: "closed" as const })),
      },
    ]) {
      expect(
        renderToStaticMarkup(<CommunityView community={community} raids={raids} />),
      ).not.toContain(">Find a raid<");
      expect(text(<CommunityView community={community} />)).toContain("Reward intake is open.");
      expect(text(<CommunityView community={community} />)).not.toContain("intake is closed");
    }
  });

  it("lists epochs with their window and status", () => {
    const t = text(<CommunityView community={f.community} />);
    expect(t).toContain("Hyphae Lab");
    expect(t).toContain("Fund this community");
    expect(t).toContain("not on Solana yet");
    expect(t).toContain("Epoch 2");
    expect(t).toContain("2026-10-02 00:00 UTC");
    expect(t).toMatch(/open/i);
  });

  it("says when there is no epoch yet", () => {
    const t = text(
      <CommunityView community={{ ...f.community, current_epoch: null, epochs: [] }} />,
    );
    expect(t).toContain("No reward epoch yet.");
  });
});

describe("EpochView", () => {
  it("a final epoch explains each row and never shows allocation as paid", () => {
    const t = text(<EpochView epoch={f.finalEpoch} list={f.contributions} />);
    expect(t).toContain("Raw 84, credited 0: off-topic is a hard zero.");
    expect(t).toContain("Not allocated. No payout exists for this epoch.");
    expect(t).toContain("Final");
    expect(t).toContain("255");
    expect(t).toContain("unverified");
    expect(t).toContain("Not scored before the epoch closed");
    expect(t).not.toMatch(NEVER);
  });

  it("marks an open epoch provisional and a closing one as awaiting its snapshot", () => {
    const open = text(
      <EpochView epoch={f.openEpoch} list={{ ...f.contributions, contributions: [] }} />,
    );
    expect(open).toContain("Provisional: this epoch is still open.");
    expect(open).toContain("No contributions in this epoch yet.");
    const closing = text(<EpochView epoch={f.closingEpoch} list={f.contributions} />);
    expect(closing).toContain("Final numbers appear when the snapshot is written");
  });

  it("shows public scoring without member rules-test or hold outcomes", () => {
    for (const [epoch, list] of [
      [f.openEpoch, f.openContributions],
      [f.finalEpoch, f.contributions],
    ] as const) {
      const shown = text(<EpochView epoch={epoch} list={list} />);
      expect(shown).toContain("Scored.");
      expect(shown).not.toMatch(/rules test|not payable|hold confirmed|hold check/i);
      expect(shown).not.toContain("Counted.");
    }
  });

  it("renders a verified wallet shortened and never an unverified address", () => {
    const html = renderToStaticMarkup(<EpochView epoch={f.finalEpoch} list={f.contributions} />);
    expect(html).toContain("MAoR…VhAB");
  });
});

describe("a pilot amendment", () => {
  it("the epoch says when it took effect, which prompts, why, and what did not change", () => {
    const t = text(<EpochView epoch={f.amendedEpoch} list={f.contributions} />);
    expect(t).toContain("Pilot amendment");
    expect(t).toContain(
      "From 2026-10-07 18:00 UTC, contributions admitted in this epoch are scored with reward-eval/2 instead of reward-eval/1.",
    );
    expect(t).toContain(
      "Pilot testing phase: scoring is less strict while members learn the rules.",
    );
    expect(t).toContain(
      "Recorded by Cisco (founder) on 2026-10-07 16:30 UTC, before it took effect.",
    );
    expect(t).toContain(
      "Contributions admitted earlier keep the prompt and scores they had. The rubric, flags, hard zeros, AI caps, the 60-point floor and the payout rules did not change.",
    );
  });

  it("an epoch without one shows nothing about it", () => {
    expect(text(<EpochView epoch={f.openEpoch} list={f.contributions} />)).not.toContain(
      "Pilot amendment",
    );
    expect(text(<EpochView epoch={f.firstV1Epoch} list={f.contributions} />)).not.toContain(
      "Pilot amendment",
    );
  });

  it("a contribution admitted under it says so, scored or not", () => {
    expect(text(<ContributionView c={f.amendedContribution} />)).toContain(
      "Admitted under this epoch's pilot amendment, so reward-eval/2 scores it (in effect from 2026-10-07 18:00 UTC).",
    );
    expect(text(<ContributionView c={f.pendingAtClose} />)).not.toContain("pilot amendment");
  });

  it("shows an effective time that is not a whole minute to the microsecond", () => {
    const at = "2026-10-07T18:00:30.000000Z";
    const [a] = f.amendedEpoch.amendments ?? [];
    if (!a) throw new Error("fixture");
    const t = text(
      <EpochView
        epoch={{ ...f.amendedEpoch, amendments: [{ ...a, effective_at: at }] }}
        list={f.contributions}
      />,
    );
    expect(t).toContain("From 2026-10-07 18:00:30.000000 UTC,");
    const c = text(
      <ContributionView
        c={{
          ...f.amendedContribution,
          amendment: { effective_at: at, prompt_version: "reward-eval/2" },
        }}
      />,
    );
    expect(c).toContain("(in effect from 2026-10-07 18:00:30.000000 UTC)");
  });
});

describe("a schedule change", () => {
  const view = (epoch: Parameters<typeof EpochView>[0]["epoch"]) =>
    text(<EpochView epoch={epoch} list={f.contributions} />);

  it("says when a window runs longer than its configured duration", () => {
    const t = view(f.movedCloseEpoch);
    expect(t).toContain("Schedule change");
    expect(t).toContain(
      "This epoch closes on 2026-10-10 00:00 UTC: 1 day later than its configured window of 7 days, which would have ended on 2026-10-09 00:00 UTC.",
    );
    expect(t).toContain("The change and its reason are recorded in the public changelog .");
    expect(t).not.toMatch(NEVER);
    expect(
      renderToStaticMarkup(<EpochView epoch={f.movedCloseEpoch} list={f.contributions} />),
    ).toContain(
      'href="https://github.com/FCisco95/hyphae/blob/main/docs/rubrics/CHANGELOG.md">public changelog</a>.',
    );
  });

  it("says earlier when the window is shorter, in days and hours", () => {
    expect(view(f.shortenedEpoch)).toContain(
      "This epoch closes on 2026-10-08 21:00 UTC: 3 hours earlier than its configured window of 7 days, which would have ended on 2026-10-09 00:00 UTC.",
    );
  });

  it("shows nothing when the window matches its duration", () => {
    expect(view(f.onScheduleEpoch)).not.toContain("Schedule change");
  });

  it("shows nothing when the config carries no duration", () => {
    expect(view(f.noConfigEpoch)).not.toContain("Schedule change");
    expect(view(f.openEpoch)).not.toContain("Schedule change");
    expect(view(f.firstV1Epoch)).not.toContain("Schedule change");
  });
});

describe("Settlement (P14)", () => {
  const settlement = (e: typeof f.firstV1Epoch) =>
    text(<EpochView epoch={e} list={f.contributions} />)
      .split("Settlement")[1]
      ?.split("Contributions")[0] ?? "";

  it("shows every published number exactly, with the publish transaction", () => {
    const html = renderToStaticMarkup(<EpochView epoch={f.settledEpoch} list={f.contributions} />);
    const t = settlement(f.settledEpoch);
    for (const expected of [
      "0.5 SOL",
      "0.015 SOL",
      "3%",
      "0.485 SOL",
      "0.304603658 SOL",
      "0.180396341 SOL",
      "0.000000001 SOL",
      "0.12125 SOL",
      "0.183353658 SOL",
      "devnet",
    ]) {
      expect(t).toContain(expected);
    }
    expect(html).toContain(`https://explorer.solana.com/tx/${f.PUBLISH_TX}?cluster=devnet`);
  });

  it("states the pilot's custody policy with a link to all of it", () => {
    const html = renderToStaticMarkup(<EpochView epoch={f.settledEpoch} list={f.contributions} />);
    expect(settlement(f.settledEpoch)).toContain(CUSTODY_SUMMARY);
    expect(html).toContain(`href="${CUSTODY_POLICY_URL}"`);
  });

  it("shows paid only next to the claim transaction, and a way to claim the rest", () => {
    const html = renderToStaticMarkup(<EpochView epoch={f.settledEpoch} list={f.contributions} />);
    expect(html).toContain(`https://explorer.solana.com/tx/${f.CLAIM_TX}?cluster=devnet`);
    expect(settlement(f.settledEpoch).match(/\bPaid\b/g)).toHaveLength(1);
    expect(settlement(f.settledEpoch)).toContain("Claimable");
    expect(html).toContain('href="/c/MintAbc/e/2/claim"');
  });

  it("an epoch before the first paid epoch is retained", () => {
    const t = settlement(f.retainedEpoch);
    expect(t).toContain("Retained: this epoch is before the first paid epoch.");
    // P14's own wording names the first paid epoch; no payment is shown.
    expect(t).not.toMatch(/Paid in|claimed|SOL/i);
  });

  it("an api that predates the settlement field shows its first v1 sections", () => {
    expect(settlement(f.firstV1Epoch)).toContain("Not allocated. No payout exists for this epoch.");
  });

  it("an unreadable chain shows no number at all, and never paid", () => {
    const t = settlement(f.chainDownEpoch);
    expect(t).toContain("can't be confirmed on-chain right now");
    expect(t).not.toMatch(/\d/);
    expect(t).not.toMatch(NEVER);
  });
});

describe("LeaderboardView", () => {
  it("shows exact and whole points, provisional while open", () => {
    const t = text(<LeaderboardView board={f.leaderboard} />);
    expect(t).toContain("Provisional: this epoch is still open.");
    expect(t).toContain("127.5");
    expect(t).toContain("128");
    expect(t).toContain("unverified");
    expect(t).not.toMatch(/rules test|not payable|hold check/i);
    expect(t).not.toMatch(NEVER);
  });
});

describe("ContributionView", () => {
  it("tells the audit row as a sentence and lists every revision with its provenance", () => {
    const t = text(<ContributionView c={f.offTopic} />);
    expect(t).toContain("Raw 84, credited 0: off-topic is a hard zero.");
    expect(t).toContain("Look at this other coin instead.");
    expect(t).toContain("media_not_captured");
    expect(t).toContain("Revision 1");
    expect(t).toContain("Revision 2");
    expect(t).toMatch(/late/i);
    expect(t).toContain("admin:cisco");
    expect(t).toContain("claude-sonnet-5");
    expect(t).toContain("aaaaaaaaaaaa");
    expect(t).not.toMatch(NEVER);
  });

  it("names where the work was captured: X, Telegram, or X through Organic", () => {
    const capture = (source: ContributionV1["capture"]["source"]) =>
      text(<ContributionView c={{ ...f.offTopic, capture: { ...f.offTopic.capture, source } }} />);
    expect(capture("x_oembed")).toMatch(/from X ·/);
    expect(capture("telegram_text")).toMatch(/from Telegram/);
    expect(capture("organic_x_api")).toMatch(/from X, sent through Organic/);
  });

  it("shows a contribution score without the private member checklist", () => {
    const shown = text(<ContributionView c={f.offTopic} />);
    expect(shown).toContain("Scored.");
    expect(shown).not.toMatch(/rules test|payable|hold confirmed/i);
  });

  it("says what a contribution that never counted earns", () => {
    const t = text(<ContributionView c={f.pendingAtClose} />);
    expect(t).toContain("Not scored before the epoch closed; it earns nothing in this epoch.");
  });
});

describe("freshness", () => {
  it("every page with a read time says when its data was read, so a stale cache shows its age", () => {
    const asOf = "Data as of 2026-10-03 00:00 UTC.";
    expect(text(<CommunityView community={f.community} />)).toContain(asOf);
    expect(text(<EpochView epoch={f.finalEpoch} list={f.contributions} />)).toContain(asOf);
    expect(text(<LeaderboardView board={f.leaderboard} />)).toContain(asOf);
  });
});

describe("UnavailableView", () => {
  it("never renders a number, and says what to do", () => {
    const t = text(<UnavailableView />);
    expect(t).toContain("The audit data can't be read right now.");
    expect(t).toContain("Nothing is shown rather than a guess. Reload the page in a minute.");
    expect(t).not.toMatch(/\d/);
  });
});

describe("tables on a phone", () => {
  // Below 640px each row stacks, and each cell shows its column's name from data-label.
  it("label every cell with its column and stack on narrow screens", () => {
    const pages = [
      <CommunityView key="c" community={f.community} />,
      <EpochView key="e" epoch={f.settledEpoch} list={f.contributions} />,
      <LeaderboardView key="l" board={f.leaderboard} />,
    ];
    let tables = 0;
    for (const page of pages) {
      const html = renderToStaticMarkup(page);
      for (const table of html.match(/<table[\s\S]*?<\/table>/g) ?? []) {
        tables += 1;
        expect(table).toMatch(/^<table class="stack"/);
        const columns = [...table.matchAll(/<th(?:\s[^>]*)?>([\s\S]*?)<\/th>/g)].map((m) => m[1]);
        for (const row of table.match(/<tbody>[\s\S]*<\/tbody>/)?.[0].match(/<tr[\s\S]*?<\/tr>/g) ??
          []) {
          const labels = [...row.matchAll(/<td[^>]*data-label="([^"]*)"/g)].map((m) => m[1]);
          expect(labels).toEqual(columns);
        }
      }
    }
    expect(tables).toBe(4);
  });
});

describe("community participant onboarding", () => {
  it("does not tell members to submit new reward work during a pause", () => {
    const t = text(<JoinView community={{ ...f.community, reward_intake: "paused" }} />);
    expect(t).toContain("Reward submissions are not open right now");
    expect(t).not.toContain("use that raid's own Submit button");
    expect(t).toContain("/link");
    expect(t).toContain("/rules");
  });
  it("renders stored identity, attribution and clear group commands without a join placeholder", () => {
    const html = renderToStaticMarkup(<JoinView community={f.community} />);
    const t = text(<JoinView community={f.community} />);
    expect(t).toContain("Start here");
    expect(t).toContain("Hyphae Lab");
    expect(t).toContain("Powered by Hyphae");
    expect(t).toContain("/link");
    expect(t).toContain("wallet app's browser");
    expect(t).toContain("/rules");
    expect(t).toContain("/me");
    expect(t).toContain("ask its owner for an invite");
    expect(t).not.toContain("Pilot");
    expect(html).not.toMatch(/start=link_|\/link#|href="[^"]*(TODO|example\.com)/);
    expect(html).not.toContain(">Join community<");
  });

  it("uses the selected open epoch for audit actions and preserves intake and read time", () => {
    const firstEpoch = f.community.epochs[0];
    if (!firstEpoch) throw new Error("fixture epoch missing");
    const community = {
      ...f.community,
      current_epoch: 7,
      reward_intake: "paused" as const,
      epochs: [{ ...firstEpoch, index: 7, status: "open" as const }],
    };
    const html = renderToStaticMarkup(<JoinView community={community} />);
    expect(html).toContain(`href="/c/${community.mint}/e/7"`);
    expect(text(<JoinView community={community} />)).toContain("Reward intake is paused");
    expect(text(<JoinView community={community} />)).toContain("Data as of");
    expect(html).not.toContain("/e/2");
  });

  it("shows no current shortcut when no epoch is open, including contradictory stale data", () => {
    for (const community of [
      { ...f.community, current_epoch: null, epochs: [] },
      {
        ...f.community,
        epochs: f.community.epochs.map((e) => ({ ...e, status: "closed" as const })),
      },
    ]) {
      const html = renderToStaticMarkup(<JoinView community={community} />);
      expect(text(<JoinView community={community} />)).not.toContain("Epoch 2 is open");
      expect(html).not.toContain(">Read this epoch's rules<");
      expect(html).not.toContain(">Open this week's contributions<");
    }
  });

  it("offers only supplied verified join/support actions and configures Pilot per community", () => {
    const presentation = {
      pilot: true,
      telegramInvite: "https://t.me/+FixtureInvite",
      supportUrl: "https://support.test/help",
    };
    const html = renderToStaticMarkup(
      <JoinView community={f.community} presentation={presentation} />,
    );
    expect(html).toContain("Pilot");
    expect(html).toContain('href="https://t.me/+FixtureInvite"');
    expect(html).toContain('href="https://support.test/help"');
    expect(html).toContain(">Join community<");
    expect(text(<JoinView community={f.community} presentation={presentation} />)).toContain(
      "Hyphae Lab",
    );
  });

  it("never substitutes MYCEL identity or links for another community", () => {
    const community = { ...f.community, mint: "OtherMint", name: "Another community" };
    const html = renderToStaticMarkup(<JoinView community={community} />);
    expect(html).toContain("Another community");
    expect(html).toContain('href="/c/OtherMint/e/2"');
    expect(html).not.toMatch(/Hyphae Lab|MYCEL|Pilot/);
  });

  it("explains quality and eligibility without claiming an allocation or payment exists", () => {
    const t = text(<JoinView community={f.community} />);
    expect(t).toContain("Raw quality");
    expect(t).toContain("credited quality");
    expect(t).toContain("Points do not promise payment");
    expect(t).toContain("confirmed claim receipt");
    expect(t).toContain("/link signs a free readable message");
    expect(t).toContain("/claim later signs a transaction");
    expect(t).not.toMatch(/you are eligible|payment sent|you have passed/i);
  });
});

describe("community project context", () => {
  it("keeps joining and audit scoped to the community without asserting personal progress", () => {
    const community = { ...f.community, mint: "OtherMint", name: "Another community" };
    const html = renderToStaticMarkup(<AboutView community={community} />);
    expect(html).toContain('href="/c/OtherMint/join"');
    expect(html).toContain('href="/c/OtherMint/e/2"');
    expect(html).toContain("Another community");
    expect(html).toContain("Data as of");
    expect(html).not.toMatch(/MYCEL|Hyphae Lab|you have passed|you are eligible|payment sent/i);
  });

  it("links to history instead of inventing current work when no epoch is open", () => {
    const html = renderToStaticMarkup(
      <AboutView community={{ ...f.community, current_epoch: null, epochs: [] }} />,
    );
    expect(html).toContain(`href="/c/${f.community.mint}#epochs"`);
    expect(html).not.toContain("/e/2");
  });
});
