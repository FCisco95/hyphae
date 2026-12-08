import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { HOOKS_PATH, sessionCheck } from "./session-check.mjs";

const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function git(repo, ...args) {
  return execFileSync(
    "git",
    ["-C", repo, "-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

function commit(repo, file, text = file) {
  writeFileSync(join(repo, file), text);
  git(repo, "add", file);
  git(repo, "commit", "--quiet", "-m", file);
}

// A bare origin with one commit on main, and two clones of it ("machines").
function setup() {
  const root = mkdtempSync(join(tmpdir(), "session-check-"));
  roots.push(root);
  const origin = join(root, "origin.git");
  execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  const a = join(root, "a");
  const b = join(root, "b");
  execFileSync("git", ["clone", "--quiet", origin, a], { stdio: "ignore" });
  git(a, "checkout", "--quiet", "-b", "main");
  commit(a, "README.md");
  git(a, "push", "--quiet", "-u", "origin", "main");
  execFileSync("git", ["clone", "--quiet", origin, b], { stdio: "ignore" });
  return { root, a, b };
}

test("a clean main equal to origin passes", () => {
  const { a } = setup();
  const result = sessionCheck(a, { mode: "end" });
  assert.deepEqual(result.problems, []);
  assert.equal(result.ok, true);
});

test("start fast-forwards a clean main that is behind origin", () => {
  const { a, b } = setup();
  commit(b, "from-b.md");
  git(b, "push", "--quiet", "origin", "main");

  assert.match(sessionCheck(a, { mode: "end" }).problems.join(), /1 commit\(s\) behind/);

  const result = sessionCheck(a, { mode: "start" });
  assert.equal(result.ok, true);
  assert.deepEqual(result.actions, ["fast-forwarded main by 1 commit(s)"]);
  assert.equal(git(a, "rev-parse", "main"), git(b, "rev-parse", "main"));
});

test("start does not fast-forward a dirty tree", () => {
  const { a, b } = setup();
  commit(b, "from-b.md");
  git(b, "push", "--quiet", "origin", "main");
  writeFileSync(join(a, "README.md"), "edited");

  const result = sessionCheck(a, { mode: "start" });
  assert.equal(result.ok, false);
  assert.deepEqual(result.actions, []);
  assert.match(result.problems.join("\n"), /1 uncommitted change/);
  assert.match(result.problems.join("\n"), /behind origin\/main/);
});

test("unpushed and diverged main fail", () => {
  const { a, b } = setup();
  commit(a, "local.md");
  assert.match(sessionCheck(a).problems.join(), /1 unpushed commit\(s\) on main/);

  commit(b, "from-b.md");
  git(b, "push", "--quiet", "origin", "main");
  const result = sessionCheck(a, { mode: "start" });
  assert.match(result.problems.join(), /diverged \(1 ahead, 1 behind\)/);
  assert.deepEqual(result.actions, []);
});

test("another branch fails while it holds unique commits and is only a note once merged", () => {
  const { a } = setup();
  git(a, "checkout", "--quiet", "-b", "side");
  commit(a, "side.md");
  git(a, "push", "--quiet", "origin", "side");
  git(a, "checkout", "--quiet", "main");

  const problems = sessionCheck(a).problems.join("\n");
  assert.match(problems, /local branch side has 1 commit\(s\) not in origin\/main/);
  assert.match(problems, /origin\/side has 1 commit\(s\) not in origin\/main/);

  git(a, "merge", "--quiet", "--ff-only", "side");
  git(a, "push", "--quiet", "origin", "main");
  const merged = sessionCheck(a);
  assert.equal(merged.ok, true);
  assert.match(merged.notes.join("\n"), /local branch side is fully in origin\/main/);
  assert.match(merged.notes.join("\n"), /origin\/side is fully in origin\/main/);
});

test("being on another branch, an extra worktree and a stash all fail", () => {
  const { root, a } = setup();
  git(a, "worktree", "add", "--quiet", "--detach", join(root, "wt"));
  writeFileSync(join(a, "README.md"), "stashed");
  git(a, "stash", "--quiet");
  git(a, "checkout", "--quiet", "--detach");

  const problems = sessionCheck(a).problems.join("\n");
  assert.match(problems, /on "HEAD", not main/);
  assert.match(problems, /1 extra worktree/);
  assert.match(problems, /1 stash/);
});

test("start points git at the committed hooks", () => {
  const { a } = setup();
  mkdirSync(join(a, HOOKS_PATH));
  commit(a, `${HOOKS_PATH}/pre-push`, "#!/bin/sh\n");
  git(a, "push", "--quiet", "origin", "main");

  assert.deepEqual(sessionCheck(a, { mode: "start" }).actions, [
    `set core.hooksPath to ${HOOKS_PATH} (pre-push gate)`,
  ]);
  assert.equal(git(a, "config", "--local", "core.hooksPath"), HOOKS_PATH);
  assert.deepEqual(sessionCheck(a, { mode: "start" }).actions, []);
});

// A parked ref Cisco keeps on purpose, recorded in the private allowlist with the exact commit.
function writeAllowlist(repo, entries) {
  const path = join(repo, "..", `allowlist-${entries.length}.md`);
  writeFileSync(
    path,
    [
      "# Parked refs",
      "",
      ...entries.map(([ref, sha, reason]) => `- \`${ref}\` at \`${sha}\`: ${reason}`),
      "",
    ].join("\n"),
  );
  return path;
}

function parkSide(a) {
  git(a, "checkout", "--quiet", "-b", "side");
  commit(a, "side.md");
  git(a, "push", "--quiet", "origin", "side");
  git(a, "checkout", "--quiet", "main");
  return git(a, "rev-parse", "side");
}

test("a parked ref at its recorded commit passes, with its reason as a note", () => {
  const { a } = setup();
  const sha = parkSide(a);
  const allowlist = writeAllowlist(a, [
    ["refs/remotes/origin/side", sha, "parked for a product decision"],
    ["refs/heads/side", sha, "kept on purpose"],
  ]);

  const result = sessionCheck(a, { allowlist });
  assert.deepEqual(result.problems, []);
  assert.equal(result.ok, true);
  const notes = result.notes.join("\n");
  assert.match(
    notes,
    /origin\/side is parked at [0-9a-f]{7} \(1 commit\(s\) not in origin\/main\): parked for a product decision/,
  );
  assert.match(
    notes,
    /local branch side is parked at [0-9a-f]{7} \(1 commit\(s\) not in origin\/main\): kept on purpose/,
  );
});

test("a parked ref fails once it moves, local or on origin", () => {
  const { a } = setup();
  const sha = parkSide(a);
  const allowlist = writeAllowlist(a, [
    ["refs/remotes/origin/side", sha, "parked"],
    ["refs/heads/side", sha, "parked"],
  ]);
  assert.equal(sessionCheck(a, { allowlist }).ok, true);

  git(a, "checkout", "--quiet", "side");
  commit(a, "more.md");
  git(a, "checkout", "--quiet", "main");
  const local = sessionCheck(a, { allowlist });
  assert.equal(local.ok, false);
  assert.match(
    local.problems.join("\n"),
    /local branch side moved: allowlist records [0-9a-f]{7}, it is at [0-9a-f]{7}/,
  );

  git(a, "push", "--quiet", "origin", "side");
  const remote = sessionCheck(a, { allowlist });
  assert.match(
    remote.problems.join("\n"),
    /origin\/side moved: allowlist records [0-9a-f]{7}, it is at [0-9a-f]{7}/,
  );
});

test("a parked ref fully in origin/main at its commit is a note, not a delete hint", () => {
  const { a } = setup();
  const sha = git(a, "rev-parse", "main");
  git(a, "branch", "held", sha);
  const allowlist = writeAllowlist(a, [["refs/heads/held", sha, "a held ref"]]);

  const result = sessionCheck(a, { allowlist });
  assert.equal(result.ok, true);
  const notes = result.notes.join("\n");
  assert.match(
    notes,
    /local branch held is parked at [0-9a-f]{7} \(fully in origin\/main\): a held ref/,
  );
  assert.doesNotMatch(notes, /held is fully in origin\/main; delete it/);
});

test("a new stray still fails next to a parked ref, and a gone entry is a note", () => {
  const { a } = setup();
  const sha = parkSide(a);
  const allowlist = writeAllowlist(a, [
    ["refs/remotes/origin/side", sha, "parked"],
    ["refs/heads/side", sha, "parked"],
    ["refs/heads/gone", sha, "deleted since"],
  ]);
  git(a, "checkout", "--quiet", "-b", "stray");
  commit(a, "stray.md");
  git(a, "checkout", "--quiet", "main");

  const result = sessionCheck(a, { allowlist });
  assert.equal(result.ok, false);
  assert.deepEqual(result.problems, ["local branch stray has 1 commit(s) not in origin/main"]);
  assert.match(
    result.notes.join("\n"),
    /allowlist entry refs\/heads\/gone: the ref no longer exists; remove the entry/,
  );
});

test("a malformed allowlist line or a short commit fails instead of being skipped", () => {
  const { a } = setup();
  const sha = parkSide(a);
  const allowlist = join(a, "..", "malformed.md");
  writeFileSync(
    allowlist,
    [
      `- \`refs/remotes/origin/side\` at \`${sha.slice(0, 7)}\`: short commit`,
      "- `refs/heads/side` parked without a commit",
      "",
    ].join("\n"),
  );
  const result = sessionCheck(a, { allowlist });
  assert.equal(result.ok, false);
  const problems = result.problems.join("\n");
  assert.match(problems, /allowlist line 1 is not "- `<ref>` at `<40-hex commit>`: <reason>"/);
  assert.match(problems, /allowlist line 2 is not/);
  assert.match(problems, /origin\/side has 1 commit\(s\) not in origin\/main/);
});

test("a missing allowlist file changes nothing", () => {
  const { a } = setup();
  parkSide(a);
  const result = sessionCheck(a, { allowlist: join(a, "nope.md") });
  assert.match(result.problems.join("\n"), /origin\/side has 1 commit\(s\) not in origin\/main/);
});
