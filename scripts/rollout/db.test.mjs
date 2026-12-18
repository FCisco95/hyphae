// Rehearses scripts/rollout/db.mjs against disposable local Postgres databases (never Neon).
// Each database is migrated to 0023 and seeded to the shape production has: Hyphae Lab, epochs 1
// to 6 at their real windows (2 and 3 published), weekly closed epochs after them, one open epoch,
// evidence for epochs 4 and 5, a payout policy and a live reward-recovery queue. The shipped
// script pins no production digest, so it runs as shipped; the weeks after the sixth are laid out
// from the test's clock, so the release window and the deadline hold whatever today's date.
//
// Run: pnpm test:rollout (starts a postgres:18 container on a free loopback port; needs Docker).
// ROLLOUT_TEST_PG_URL=<url of a loopback superuser connection> uses an existing server instead.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dbDir = join(here, "../../packages/db");
const SCRIPT = join(here, "db.mjs");
const requireOrm = createRequire(createRequire(join(dbDir, "package.json")).resolve("drizzle-orm"));
const pg = requireOrm("pg");
const { drizzle } = requireOrm("drizzle-orm/node-postgres");
const { migrate } = requireOrm("drizzle-orm/node-postgres/migrator");

const MINT = "HudkzEWpcUnTYFZMMcbNdwk1S5Am26J2SyEh4NfFworg";
const RELEASE_TAG = "0024_daily_posts";
const DAILY_TABLES = ["daily_post_reach", "daily_posts", "organic_members"];

const work = mkdtempSync(join(tmpdir(), "rollout-db-"));
let container = null;
let adminUrl;
let dbCounter = 0;

async function waitForServer(url) {
  for (let i = 0; i < 120; i++) {
    const c = new pg.Client({ connectionString: url });
    try {
      await c.connect();
      await c.query("select 1");
      await c.end();
      return;
    } catch {
      await c.end().catch(() => {});
      await sleep(500);
    }
  }
  throw new Error("local Postgres did not start");
}

async function admin(sql, values) {
  const c = new pg.Client({ connectionString: adminUrl });
  await c.connect();
  try {
    return await c.query(sql, values);
  } finally {
    await c.end();
  }
}

const urlFor = (name) => {
  const u = new URL(adminUrl);
  u.pathname = `/${name}`;
  return u.toString();
};

async function sql(name, text, values) {
  const c = new pg.Client({ connectionString: urlFor(name) });
  await c.connect();
  try {
    return await c.query(text, values);
  } finally {
    await c.end();
  }
}

// A migrations folder that ends at 0023, as production's journal does before this release.
function folderAt0023() {
  const dir = join(work, "drizzle-0023");
  cpSync(join(dbDir, "drizzle"), dir, { recursive: true });
  const journalPath = join(dir, "meta/_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  assert.equal(journal.entries.at(-1).tag, RELEASE_TAG);
  journal.entries = journal.entries.slice(0, -1);
  writeFileSync(journalPath, JSON.stringify(journal));
  return dir;
}

const C = "00000000-0000-4000-8000-0000000000c1";
const M1 = "00000000-0000-4000-8000-0000000000a1";
const M2 = "00000000-0000-4000-8000-0000000000a2";
const CONFIG_OLD = "d265af98-202c-4425-9d7b-dfdd5d5715fa";
const CONFIG_NEW = "bd8e5f63-6010-4f0f-8872-476d8323efc4";
const uuidEnd = (tail) => `00000000-0000-4000-8000-${tail.padStart(12, "0")}`;
const epochId = (i) => uuidEnd(`e${String(i).padStart(3, "0")}`);
const snapId = (i) => uuidEnd(`5${String(i).padStart(3, "0")}`);
const DAY = 86_400_000;
// Epochs 1 to 6 at production's windows; then weeks until the last close is at least two days
// back (past the 26-hour wait after a close); then the open epoch, ten days from now to its close.
const WINDOWS = (() => {
  const w = {
    1: ["2026-09-25T00:00:00.000Z", "2026-10-02T00:00:00.000Z"],
    2: ["2026-10-02T00:00:00.000Z", "2026-10-10T00:00:00.000Z"],
    3: ["2026-10-10T00:00:00.000Z", "2026-10-17T00:00:00.000Z"],
    4: ["2026-10-17T00:00:00.000Z", "2026-10-24T00:00:00.000Z"],
    5: ["2026-10-24T00:00:00.000Z", "2026-10-31T00:00:00.000Z"],
    6: ["2026-10-31T00:00:00.000Z", "2026-11-07T00:00:00.000Z"],
  };
  const now = Math.floor(Date.now() / 1000) * 1000;
  let opens = Date.parse(w[6][1]);
  let i = 7;
  for (; opens + 7 * DAY <= now - 2 * DAY; i++, opens += 7 * DAY)
    w[i] = [new Date(opens).toISOString(), new Date(opens + 7 * DAY).toISOString()];
  w[i] = [new Date(opens).toISOString(), new Date(now + 10 * DAY).toISOString()];
  return w;
})();
const OPEN = Math.max(...Object.keys(WINDOWS).map(Number));
const LAST_CLOSED = OPEN - 1;
const STATUS = (i) => (i === OPEN ? "open" : i === 2 || i === 3 ? "published" : "closed");

// The reward-recovery job the worker completed `ago` seconds back.
const recoveryDone = (ago) =>
  `insert into pgboss.job (name, state, created_on, start_after, started_on, completed_on)
   values ('reward-recovery', 'completed', now() - make_interval(secs => ${ago}),
     now() - make_interval(secs => ${ago}), now() - make_interval(secs => ${ago}),
     now() - make_interval(secs => ${ago - 1}))`;
// The worker stopped: the scheduler's next reward-recovery job waits untaken past its start.
const workerStopped = `insert into pgboss.job (name, state, created_on, start_after)
  values ('reward-recovery', 'created', now() - interval '150 seconds',
    now() - interval '150 seconds')`;
// The worker started again and took it.
const workerStarted =
  "update pgboss.job set state = 'completed', started_on = now(), completed_on = now() where state = 'created'";

async function seed(name) {
  const indexes = Object.keys(WINDOWS).map(Number);
  const stmts = [
    `insert into communities (id, mint, name, telegram_chat_id, admin_telegram_user_id,
       rubric_version, rubric, publisher_pubkey, chain_address, first_paid_epoch, created_at)
     values ('${C}', '${MINT}', 'Hyphae Lab', -1001, 7, 'v1', '{"rules": []}', 'pub', 'chain', 2,
       '2026-09-20T00:00:00Z')`,
    ...[
      [CONFIG_OLD, "a"],
      [CONFIG_NEW, "b"],
    ].map(
      ([id, d]) => `insert into reward_configs (id, community_id, payload_version, payload, digest,
         config_hash, created_at)
       values ('${id}', '${C}', 1, '{"scoring": {"promptVersion": "reward-eval/2"}}', '${d}',
         '${d.repeat(64)}', '2026-09-21T00:00:00Z')`,
    ),
    ...indexes.map(
      (i) => `insert into epochs (id, community_id, index, status, opens_at, closes_at, root,
         publish_tx, reward_config_id)
       values ('${epochId(i)}', '${C}', ${i}, '${STATUS(i)}', '${WINDOWS[i][0]}',
         '${WINDOWS[i][1]}', ${STATUS(i) === "published" ? `'${"r".repeat(64)}'` : "null"},
         ${STATUS(i) === "published" ? `'tx${i}'` : "null"},
         '${i === OPEN ? CONFIG_NEW : CONFIG_OLD}')`,
    ),
    ...indexes
      .filter((i) => i !== OPEN)
      .map(
        (i) => `insert into reward_epoch_snapshots (id, community_id, epoch_id, closes_at,
           closed_at, cutoff_assumption)
         values ('${snapId(i)}', '${C}', '${epochId(i)}', '${WINDOWS[i][1]}',
           timestamptz '${WINDOWS[i][1]}' + interval '15.5 seconds', 'scheduled')`,
      ),
    `insert into members (id, community_id, telegram_user_id, linked_at)
     values ('${M1}', '${C}', 11, null), ('${M2}', '${C}', 12, null)`,
    `insert into reward_snapshot_members (id, snapshot_id, member_id, point_units, whole_points)
     values ('00000000-0000-4000-8000-0000000000b4', '${snapId(4)}', '${M1}', 150000000, 2),
       ('00000000-0000-4000-8000-0000000000b5', '${snapId(5)}', '${M2}', 90000000, 1)`,
    `insert into hold_checks (id, community_id, epoch_id, member_id, wallet, mint, threshold_raw,
       check_round, status, reason, attempts, raw_amount, decimals, provider, slot, observed_at,
       checked_at, created_at)
     values ('00000000-0000-4000-8000-0000000000d4', '${C}', '${epochId(4)}', '${M1}', 'w1',
       '${MINT}', 1000, '00000000-0000-4000-8000-0000000000f4', 'holder', null, 1, 5000, 6,
       'helius', 123, '2026-10-24T01:00:00Z', '2026-10-24T01:00:00Z', '2026-10-24T00:30:00Z'),
       ('00000000-0000-4000-8000-0000000000d5', '${C}', '${epochId(5)}', '${M2}', 'w2',
       '${MINT}', 1000, '00000000-0000-4000-8000-0000000000f5', 'uncertain', 'outage', 22, null,
       null, null, null, null, '2026-10-31T23:55:00Z', '2026-10-31T00:30:00Z')`,
    `insert into shared_handle_clearances (id, community_id, epoch_id, member_id, note, cleared_at)
     values ('00000000-0000-4000-8000-0000000000c4', '${C}', '${epochId(4)}', '${M1}', 'own member',
       '2026-10-29T12:00:00Z')`,
    // 0023's tables may hold rows by now; the release must leave them alone.
    `insert into payout_policies (community_id, effective_from_index, threshold_volume_lamports,
       basis) values ('${C}', 7, 1, 'cumulative')`,
    // pgboss.job carries only the columns the script reads.
    "create schema pgboss",
    `create table pgboss.job (name text not null, state text not null,
       created_on timestamptz not null default now(),
       start_after timestamptz not null default now(), started_on timestamptz,
       completed_on timestamptz)`,
    // The worker's last sweep, eight minutes back: inside the precheck's ten.
    recoveryDone(480),
  ];
  for (const s of stmts) await sql(name, s);
}

// A fresh database at 0023, seeded.
async function freshDb() {
  const name = `rollout_${process.pid}_${++dbCounter}`;
  await admin(`create database ${name}`);
  const pool = new pg.Pool({ connectionString: urlFor(name), max: 1 });
  try {
    await migrate(drizzle(pool), { migrationsFolder: folderAt0023() });
  } finally {
    await pool.end();
  }
  await seed(name);
  return name;
}

// What the live API would serve for this seed.
function liveFixture() {
  const epochs = Object.entries(WINDOWS).map(([i, [opens, closes]]) => ({
    index: Number(i),
    opens_at: opens,
    closes_at: closes,
    status: STATUS(Number(i)) === "open" ? "open" : "closed",
  }));
  const detail = (i) => ({
    ...epochs[i - 1],
    closed: i !== OPEN,
    final: i !== OPEN,
    config: { id: i === OPEN ? CONFIG_NEW : CONFIG_OLD, prompt_version: "reward-eval/2" },
    amendments: [],
    settlement:
      i === 3 ? { allocation: { status: "published", publish_tx: "tx3" } } : { allocation: null },
  });
  const path = join(work, "live.json");
  writeFileSync(
    path,
    JSON.stringify({
      community: { name: "Hyphae Lab", reward_intake: "open", epochs },
      epoch3: detail(3),
      open: detail(OPEN),
    }),
  );
  return path;
}

function run(script, name, mode, arg, extraEnv = {}) {
  const env = { ...process.env, DATABASE_URL: urlFor(name), ROLLOUT_LIVE_FIXTURE: liveFixture() };
  delete env.ROLLOUT_DEADLINE;
  Object.assign(env, extraEnv);
  const res = spawnSync(process.execPath, [script, mode, ...(arg ? [arg] : [])], {
    cwd: dbDir,
    env,
    encoding: "utf8",
  });
  const out = { code: res.status, stdout: res.stdout, stderr: res.stderr };
  if (mode !== "migrate" && res.stdout.trim().startsWith("{")) out.report = JSON.parse(res.stdout);
  return out;
}

function precheckFile(name, extraEnv) {
  const res = run(SCRIPT, name, "precheck", undefined, extraEnv);
  const path = join(work, `${name}-pre.json`);
  writeFileSync(path, res.stdout);
  return { ...res, path };
}

const journalRows = async (name) =>
  (await sql(name, "select count(*)::int as n from drizzle.__drizzle_migrations")).rows[0].n;

// The release as the plan runs it: precheck with the worker up, its next sweep, the worker
// stopped, migrate, the worker started again.
async function released(name) {
  const pre = precheckFile(name);
  assert.equal(pre.code, 0, JSON.stringify(problemsOf(pre)));
  await sql(name, recoveryDone(180));
  await sql(name, workerStopped);
  const applied = run(SCRIPT, name, "migrate", pre.path);
  assert.equal(applied.code, 0, applied.stderr);
  await sql(name, workerStarted);
  return pre;
}

// A copy of the script changed by `mutate`.
function mutatedCopy(mutate) {
  const src = readFileSync(SCRIPT, "utf8");
  const changed = mutate(src);
  assert.notEqual(changed, src);
  const path = join(work, `db-mutated-${++dbCounter}.mjs`);
  writeFileSync(path, changed);
  return path;
}

before(async () => {
  if (process.env.ROLLOUT_TEST_PG_URL) {
    adminUrl = process.env.ROLLOUT_TEST_PG_URL;
  } else {
    container = `hyphae-rollout-test-${process.pid}`;
    execFileSync("docker", [
      "run",
      "-d",
      "--rm",
      "--name",
      container,
      "-p",
      // Docker picks a free port, so a parallel run or another container cannot collide.
      "127.0.0.1::5432",
      "-e",
      "POSTGRES_PASSWORD=test",
      "postgres:18",
    ]);
    const port = execFileSync("docker", ["port", container, "5432/tcp"], { encoding: "utf8" })
      .trim()
      .split("\n")[0]
      .split(":")
      .at(-1);
    adminUrl = `postgres://postgres:test@127.0.0.1:${port}/postgres`;
  }
  assert.ok(["127.0.0.1", "localhost"].includes(new URL(adminUrl).hostname), "loopback only");
  await waitForServer(adminUrl);
});

after(() => {
  if (container) spawnSync("docker", ["stop", container]);
  rmSync(work, { recursive: true, force: true });
});

const problemsOf = (res) => res.report?.problems ?? [];
const names = (problems, want) =>
  problems.some((p) => (want instanceof RegExp ? want.test(p) : p === want));

// The rehearsal is a gate, not a habit: CI runs it on the job's own Postgres service.
test("the CI gate runs this rehearsal against its Postgres service", () => {
  const ci = readFileSync(join(here, "..", "..", ".github", "workflows", "ci.yml"), "utf8");
  assert.match(
    ci,
    /\n {8}run: pnpm test:rollout\n {8}env:\n {10}ROLLOUT_TEST_PG_URL: postgres:\/\/postgres:test@127\.0\.0\.1:5432\/postgres\n/,
  );
});

test("the shipped script is pinned to 0024 and pins no production digest", () => {
  const src = readFileSync(SCRIPT, "utf8");
  const sha = execFileSync(process.execPath, [
    "-e",
    `process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(${JSON.stringify(
      join(dbDir, "drizzle", `${RELEASE_TAG}.sql`),
    )})).digest("hex"))`,
  ]).toString();
  assert.match(src, new RegExp(`"${RELEASE_TAG}":\\s*"${sha}"`));
  assert.doesNotMatch(src, /const (FROZEN|EPOCH6|COMMUNITY_RULES_DIGEST|RELEASE_DEADLINE) =/);
  assert.match(src, /const RELEASE_AFTER_CLOSE_HOURS = HOLD_WINDOW_HOURS \+ 2;/);
  assert.match(src, /const DEADLINE_MARGIN_HOURS = 2;/);
});

test("a database at 0023 passes precheck, migrates to 0024 with the worker stopped and passes postcheck", async () => {
  const name = await freshDb();
  const pre = precheckFile(name);
  assert.deepEqual(problemsOf(pre), []);
  assert.equal(pre.code, 0);
  assert.equal(pre.report.verdict, "PASS");
  assert.equal(pre.report.state.journal.length, 24);
  assert.equal(
    pre.report.deadline,
    new Date(Date.parse(WINDOWS[OPEN][1]) - 2 * 60 * 60_000).toISOString(),
  );

  // The worker has not swept since the precheck, and it is running: nothing is applied.
  const early = run(SCRIPT, name, "migrate", pre.path);
  assert.equal(early.code, 1);
  assert.match(early.stderr, /NOT MIGRATING \(nothing changed\)/);
  assert.match(early.stderr, /no reward-recovery completion newer than the baseline/);
  assert.match(early.stderr, /the worker is not stopped/);
  assert.equal(await journalRows(name), 24);

  // It swept since, but it is still running: nothing is applied.
  await sql(name, recoveryDone(180));
  const running = run(SCRIPT, name, "migrate", pre.path);
  assert.equal(running.code, 1);
  assert.doesNotMatch(running.stderr, /no reward-recovery completion newer/);
  assert.match(running.stderr, /the worker is not stopped/);
  assert.equal(await journalRows(name), 24);

  // Stopped: a due sweep waits untaken. The API's scheduler still works pg-boss's own queue,
  // which says nothing about the worker.
  await sql(name, workerStopped);
  await sql(
    name,
    "insert into pgboss.job (name, state, started_on) values ('__pgboss__send-it', 'active', now())",
  );
  const applied = run(SCRIPT, name, "migrate", pre.path);
  assert.equal(applied.code, 0, applied.stderr);
  assert.match(applied.stderr, /APPLIED: journal 24 -> 25 rows, ending 0024_daily_posts/);

  // Until the worker is up again, the postcheck fails.
  const down = run(SCRIPT, name, "postcheck", pre.path);
  assert.equal(down.code, 1);
  assert.ok(
    names(problemsOf(down), "a reward-recovery job has waited over 2 min: is the worker up?"),
    JSON.stringify(problemsOf(down)),
  );

  await sql(name, workerStarted);
  const post = run(SCRIPT, name, "postcheck", pre.path);
  assert.deepEqual(problemsOf(post), []);
  assert.equal(post.code, 0);
  assert.equal(post.report.liveness, true);
  for (const t of DAILY_TABLES) assert.equal(post.report.count_deltas[t], 0, t);
  for (const t of ["epochs", "hold_checks", "payout_policies", "reward_config_amendments"])
    assert.equal(post.report.count_deltas[t], 0, t);

  // A second apply is refused: the journal is past 0023 and 0024's tables exist.
  await sql(name, workerStopped);
  const again = run(SCRIPT, name, "migrate", pre.path);
  assert.equal(again.code, 1);
  assert.match(again.stderr, /NOT MIGRATING/);
  assert.match(again.stderr, /daily_posts already exists/);
});

// Each case changes one fact on a seeded 0023 database; precheck must name it.
const PRE_TAMPERS = [
  [
    "a 0024 table already exists",
    "create table organic_members (id uuid)",
    "organic_members already exists",
  ],
  [
    "a 0024 index name already exists",
    "create index reward_decisions_allocation_revision on members (telegram_user_id)",
    "reward_decisions_allocation_revision already exists",
  ],
  [
    "a Telegram column already nullable",
    "alter table members alter column telegram_user_id drop not null",
    "members.telegram_user_id is not NOT NULL",
  ],
  [
    "an extra table",
    "create table public.daily_extra (id int)",
    "public has table(s) this release does not expect: daily_extra",
  ],
  [
    "an extra view",
    "create view public.daily_view as select 1 as x",
    "public has table(s) this release does not expect: daily_view",
  ],
  [
    "two open daily tasks for one community and day, which 0024's unique index would refuse",
    `insert into tasks (community_id, kind, status, opens_at, closes_at)
     values ('${C}', 'open', 'open', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z'),
       ('${C}', 'open', 'open', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z')`,
    `tasks has 2 open daily tasks of community ${C} opening 2026-12-01T00:00:00.000Z: 0024's unique index tasks_daily_post_day would refuse them`,
  ],
  [
    "0023's check weakened",
    "alter table payout_policies drop constraint payout_policies_reward_bps, add constraint payout_policies_reward_bps check (reward_bps_of_volume is null or reward_bps_of_volume between 0 and 10000)",
    "payout_policies is not exactly 0023's table",
  ],
  [
    "0022's check weakened",
    "alter table integration_raid_requests drop constraint integration_raid_requests_role, add constraint integration_raid_requests_role check (actor_role in ('admin', 'steward', 'member'))",
    "integration_raid_requests is not exactly 0022's table",
  ],
  [
    "an early epoch's window moved",
    "update epochs set closes_at = closes_at + interval '1 second' where index = 4",
    "epoch 5 does not open when epoch 4 closes",
  ],
  [
    "epoch 2 no longer published",
    "update epochs set status = 'closed', root = null, publish_tx = null where index = 2",
    "epoch 2 is not published",
  ],
  [
    "a closed epoch without its snapshot",
    `delete from reward_snapshot_members where snapshot_id = '${snapId(4)}';
     delete from reward_epoch_snapshots where id = '${snapId(4)}'`,
    "epoch 4 is not closed with 1 snapshot",
  ],
  [
    "a second open epoch",
    `update epochs set status = 'open' where index = ${LAST_CLOSED}`,
    `epoch ${LAST_CLOSED} is not closed with 1 snapshot`,
  ],
  [
    "a hold check for the open epoch",
    `insert into hold_checks (community_id, epoch_id, member_id, wallet, mint, threshold_raw,
       check_round, status, reason, attempts) values ('${C}', '${epochId(OPEN)}', '${M1}', 'w1',
       '${MINT}', 1000, '00000000-0000-4000-8000-0000000000f9', 'uncertain', 'outage', 1)`,
    `epoch ${OPEN} already has an intent, leaf, root, pot, publish_tx, hold check or clearance`,
  ],
  [
    "inside the wait after the latest close",
    `update epochs set closes_at = now() - interval '1 hour' where index = ${LAST_CLOSED};
     update epochs set opens_at = now() - interval '1 hour' where index = ${OPEN}`,
    new RegExp(
      `^the database clock .* is within 26 h after epoch ${LAST_CLOSED}'s close: wait until `,
    ),
  ],
  [
    "a failed queue job",
    "insert into pgboss.job (name, state) values ('reward-evaluation', 'failed')",
    "1 failed queue job(s)",
  ],
  [
    "the worker down",
    workerStopped,
    "a reward-recovery job has waited over 2 min: is the worker up?",
  ],
  [
    "no sweep for over 10 minutes",
    "update pgboss.job set completed_on = now() - interval '11 minutes'",
    "reward-recovery has not completed in the last 10 min",
  ],
];

for (const [label, tamper, message] of PRE_TAMPERS) {
  test(`precheck refuses: ${label}`, async () => {
    const name = await freshDb();
    await sql(name, tamper);
    const res = run(SCRIPT, name, "precheck");
    assert.equal(res.code, 1);
    assert.ok(names(problemsOf(res), message), JSON.stringify(problemsOf(res)));
  });
}

test("precheck and migrate refuse past the deadline", async () => {
  const name = await freshDb();
  const pre = precheckFile(name);
  assert.equal(pre.code, 0, JSON.stringify(problemsOf(pre)));
  const past = { ROLLOUT_DEADLINE: "2026-01-01T00:00:00Z" };
  const late = run(SCRIPT, name, "precheck", undefined, past);
  assert.equal(late.code, 1);
  assert.ok(
    names(problemsOf(late), /^at the state read, .* is past 2026-01-01T00:00:00.000Z$/),
    JSON.stringify(problemsOf(late)),
  );
  await sql(name, recoveryDone(180));
  await sql(name, workerStopped);
  const migrate = run(SCRIPT, name, "migrate", pre.path, past);
  assert.equal(migrate.code, 1);
  assert.match(migrate.stderr, /NOT MIGRATING \(nothing changed\)/);
  assert.match(migrate.stderr, /is past 2026-01-01T00:00:00.000Z/);
  assert.equal(await journalRows(name), 24);
  // A later override cannot extend the computed deadline.
  const later = precheckFile(name, { ROLLOUT_DEADLINE: "2999-01-01T00:00:00Z" });
  assert.equal(
    later.report.deadline,
    new Date(Date.parse(WINDOWS[OPEN][1]) - 2 * 60 * 60_000).toISOString(),
  );
});

test("migrate refuses what moved after the precheck, and duplicate daily tasks added since", async () => {
  const name = await freshDb();
  const pre = precheckFile(name);
  assert.equal(pre.code, 0, JSON.stringify(problemsOf(pre)));
  await sql(name, recoveryDone(180));
  await sql(name, workerStopped);
  await sql(name, "update communities set rubric_version = 'v2'");
  await sql(
    name,
    `update hold_checks set attempts = attempts + 1 where epoch_id = '${epochId(5)}'`,
  );
  await sql(
    name,
    `insert into tasks (community_id, kind, status, opens_at, closes_at)
     values ('${C}', 'open', 'open', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z'),
       ('${C}', 'open', 'open', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z')`,
  );
  const res = run(SCRIPT, name, "migrate", pre.path);
  assert.equal(res.code, 1);
  assert.match(res.stderr, /NOT MIGRATING \(nothing changed\)/);
  assert.match(
    res.stderr,
    /the community's rubric, publisher or chain address changed since the precheck/,
  );
  assert.match(res.stderr, /epoch 5 changed since the precheck/);
  assert.match(res.stderr, /0024's unique index tasks_daily_post_day would refuse them/);
  assert.equal(await journalRows(name), 24);
});

test("every mode refuses a migrations folder whose 0024 differs from the pinned hash", async () => {
  const name = await freshDb();
  precheckFile(name);
  const wrongHash = mutatedCopy((s) => s.replace(/"5655a709[0-9a-f]{56}"/, `"${"0".repeat(64)}"`));
  for (const mode of ["precheck", "migrate", "postcheck"]) {
    const res = run(wrongHash, name, mode, join(work, `${name}-pre.json`));
    assert.equal(res.code, 1);
    assert.match(res.stderr, /does not end with this release's pinned migrations/);
  }
});

// Each case changes one fact after a real apply and reverts it; postcheck must name it.
const POST_TAMPERS = [
  [
    "a weakened 0024 check",
    "alter table daily_posts drop constraint daily_posts_retraction, add constraint daily_posts_retraction check ((retracted_at is null) = (retraction_reason is null))",
    "alter table daily_posts drop constraint daily_posts_retraction, add constraint daily_posts_retraction check ((retracted_at is null) = (retraction_reason is null) and (retraction_reason is null or retraction_reason in ('deleted', 'withdrawn')))",
    "daily_posts is not exactly 0024's table",
  ],
  [
    "a dropped 0024 index",
    "drop index daily_posts_x_author",
    "create index daily_posts_x_author on daily_posts using btree (community_id, x_author_id)",
    "daily_posts_x_author is not exactly 0024's index",
  ],
  [
    "0024's partial index made whole",
    "drop index reward_decisions_allocation_revision; create index reward_decisions_allocation_revision on reward_decisions (contribution_id, revision)",
    "drop index reward_decisions_allocation_revision; create index reward_decisions_allocation_revision on reward_decisions (contribution_id, revision) where affects_allocation",
    "reward_decisions_allocation_revision is not exactly 0024's index",
  ],
  [
    "0024's daily task index with another predicate",
    "drop index tasks_daily_post_day; create unique index tasks_daily_post_day on tasks (community_id, opens_at) where kind = 'open' and target_url is null",
    "drop index tasks_daily_post_day; create unique index tasks_daily_post_day on tasks (community_id, opens_at) where kind = 'open' and target_url is null and telegram_message_id is null",
    "tasks_daily_post_day is not exactly 0024's index",
  ],
  [
    "a Telegram column NOT NULL again",
    "alter table contributions alter column telegram_message_id set not null",
    "alter table contributions alter column telegram_message_id drop not null",
    "contributions.telegram_message_id is not nullable",
  ],
  [
    "row security on a 0024 table",
    "alter table organic_members enable row level security",
    "alter table organic_members disable row level security",
    "organic_members is not exactly 0024's table",
  ],
  [
    "a 0024 table set unlogged",
    "alter table daily_post_reach set unlogged",
    "alter table daily_post_reach set logged",
    "daily_post_reach is not exactly 0024's table",
  ],
  [
    "a row in a 0024 table",
    `insert into organic_members (community_id, organic_user_id, member_id) values ('${C}', '${M1}', '${M1}')`,
    "delete from organic_members",
    "organic_members has 1 row(s): it must be empty in this release",
  ],
  [
    "an extra table",
    "create table public.daily_extra (id int)",
    "drop table public.daily_extra",
    "public has table(s) this release does not expect: daily_extra",
  ],
  [
    "a payout policy recorded",
    `insert into payout_policies (community_id, effective_from_index, threshold_volume_lamports, basis) values ('${C}', 9, 1, 'cumulative')`,
    "delete from payout_policies where effective_from_index = 9",
    "payout_policies changed by 1",
  ],
  [
    "an epoch 4 hold row changed",
    `update hold_checks set attempts = attempts + 1 where epoch_id = '${epochId(4)}'`,
    `update hold_checks set attempts = attempts - 1 where epoch_id = '${epochId(4)}'`,
    "epoch 4 changed since the precheck",
  ],
  [
    "an epoch 4 clearance removed",
    "delete from shared_handle_clearances",
    `insert into shared_handle_clearances (id, community_id, epoch_id, member_id, note, cleared_at) values ('00000000-0000-4000-8000-0000000000c4', '${C}', '${epochId(4)}', '${M1}', 'own member', '2026-10-29T12:00:00Z')`,
    "shared_handle_clearances lost rows or is invalid (delta -1)",
  ],
];

test("postcheck refuses each tampered fact after a real apply", async (t) => {
  const name = await freshDb();
  const pre = await released(name);
  assert.deepEqual(problemsOf(run(SCRIPT, name, "postcheck", pre.path)), []);
  for (const [label, tamper, revert, message] of POST_TAMPERS) {
    await t.test(label, async () => {
      await sql(name, tamper);
      try {
        const res = run(SCRIPT, name, "postcheck", pre.path);
        assert.equal(res.code, 1);
        assert.ok(names(problemsOf(res), message), JSON.stringify(problemsOf(res)));
      } finally {
        await sql(name, revert);
      }
      // Reverted, the database passes again, so the next case changes only its own fact.
      const clean = run(SCRIPT, name, "postcheck", pre.path);
      assert.deepEqual(problemsOf(clean), []);
    });
  }
});
