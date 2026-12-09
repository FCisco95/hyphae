import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// The bot's import graph, read from the source. `bot/index.ts` builds the Bot and registers every
// command, and fund-moving code imports it (AGENTS.md, Code gotchas), so no module it loads may
// load it back: the cycle bot/commands/{effort,submit} -> jobs/reward-jobs -> bot/index was broken
// on 2026-12-08 by moving the job senders to jobs/reward-send.ts, and this keeps it broken.
const SRC = dirname(fileURLToPath(import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.[mc]?ts$/.test(entry.name) && !/\.test\.[mc]?ts$/.test(entry.name) ? [path] : [];
  });
}

// A module's runtime imports, read with TypeScript's own parser: static imports and re-exports, and
// every import() anywhere in the module, inside a function or not (an import() in a function
// called at load, awaited, can stall a cycle as surely as a top-level one; the API has no lazy
// import() today, so counting them all costs nothing). An `import type`/`export type`, or one
// whose every named binding is `type`, is erased (no verbatimModuleSyntax here). An import() whose
// target is not a plain literal (after parentheses) is recorded as UNRESOLVED, and the graph test
// refuses it: the guard cannot see where it leads.
const UNRESOLVED = "<unresolved import()>";

function runtimeImports(text: string): string[] {
  const file = ts.createSourceFile("x.ts", text, ts.ScriptTarget.Latest, false);
  const found: string[] = [];
  // A relative specifier, or a workspace package (@hyphae/*, bundled into the API by tsup.config.ts),
  // is followed; a package import (#...), an absolute path or a file: URL is
  // local too but not followed, so it is refused; a bare package name is outside the API.
  // Loading node:module is refused too: its createRequire makes a loader the guard cannot follow.
  const local = (text: string) => {
    if (text.startsWith(".") || text.startsWith("@hyphae/")) found.push(text);
    else if (text === "module" || text === "node:module") found.push(UNRESOLVED);
    else if (/^(#|\/|file:)/.test(text)) found.push(UNRESOLVED);
  };
  const onlyTypes = (elements: ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier>) =>
    elements.length > 0 && elements.every((e) => e.isTypeOnly);
  for (const node of file.statements) {
    let spec: ts.Expression | undefined;
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (clause?.isTypeOnly) continue;
      const named = clause?.namedBindings;
      if (clause && !clause.name && named && ts.isNamedImports(named) && onlyTypes(named.elements))
        continue;
      spec = node.moduleSpecifier;
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      if (node.isTypeOnly) continue;
      const named = node.exportClause;
      if (named && ts.isNamedExports(named) && onlyTypes(named.elements)) continue;
      spec = node.moduleSpecifier;
    }
    if (spec && ts.isStringLiteral(spec)) local(spec.text);
  }
  const loads = (arg: ts.Expression | undefined) => {
    let target = arg;
    while (target && ts.isParenthesizedExpression(target)) target = target.expression;
    if (!target || !ts.isStringLiteralLike(target)) found.push(UNRESOLVED);
    else local(target.text);
  };
  // A CommonJS loader, however it is written: require, (require), module.require.
  const isRequire = (callee: ts.Expression): boolean => {
    while (ts.isParenthesizedExpression(callee)) callee = callee.expression;
    return (
      (ts.isIdentifier(callee) && callee.text === "require") ||
      (ts.isPropertyAccessExpression(callee) &&
        callee.name.text === "require" &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === "module")
    );
  };
  // CommonJS loads count too: require() and `import x = require()` (a .cts module, or a JS one).
  const atLoad = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
      loads(node.arguments[0]);
    else if (ts.isCallExpression(node) && isRequire(node.expression)) loads(node.arguments[0]);
    else if (
      ts.isImportEqualsDeclaration(node) &&
      !node.isTypeOnly &&
      ts.isExternalModuleReference(node.moduleReference)
    )
      loads(node.moduleReference.expression);
    ts.forEachChild(node, atLoad);
  };
  ts.forEachChild(file, atLoad);
  return found;
}

const posix = (path: string) => path.split(sep).join("/");

// Where a relative specifier leads on disk: the TypeScript source for a .js/.mjs/.cjs specifier,
// the file itself, and, as a bundler resolves an extensionless or directory load, the file with
// each extension and the directory's index. Every file that exists is an edge (a bundler picks one
// of them; the guard cannot know which).
// A directory with a package.json loads its main (and module) file, if it names one.
function packageMain(dir: string): string[] {
  const manifest = join(dir, "package.json");
  if (!existsSync(manifest)) return [];
  const { main, module } = JSON.parse(readFileSync(manifest, "utf8"));
  return [main, module]
    .filter((f): f is string => typeof f === "string")
    .map((f) => resolve(dir, f));
}

const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"];

function resolveLocal(from: string, spec: string): string[] {
  const base = resolve(dirname(from), spec);
  const candidates = [
    ...(/\.[mc]?js$/.test(spec)
      ? [base.replace(/\.(m|c)?js$/, (_, kind = "") => `.${kind}ts`)]
      : []),
    base,
    ...EXTENSIONS.map((ext) => base + ext),
    ...packageMain(base),
    ...EXTENSIONS.map((ext) => join(base, `index${ext}`)),
  ];
  return candidates.filter((path) => existsSync(path) && statSync(path).isFile());
}

// The workspace packages the API bundles, by name: packages/<dir> with its package.json name.
const PACKAGES = join(SRC, "..", "..", "..", "packages");
const WORKSPACE = new Map(
  readdirSync(PACKAGES, { withFileTypes: true })
    .filter(
      (entry) => entry.isDirectory() && existsSync(join(PACKAGES, entry.name, "package.json")),
    )
    .map((entry) => {
      const dir = join(PACKAGES, entry.name);
      return [JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name as string, dir];
    }),
);

// Where @hyphae/<name>[/<sub>] leads: the files its package.json exports for that subpath. None if
// the package or the subpath is unknown.
function resolveWorkspace(spec: string, packages: Map<string, string>): string[] {
  const [scope, name, ...rest] = spec.split("/");
  const dir = packages.get(`${scope}/${name}`);
  if (!dir) return [];
  const exportsMap = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).exports ?? {};
  const entry = exportsMap[rest.length > 0 ? `./${rest.join("/")}` : "."];
  // Every target the entry names, under any condition (require, import, default, nested): the
  // build picks one by the importer's kind, and the guard follows them all.
  const targets = (value: unknown): string[] =>
    typeof value === "string"
      ? [value]
      : value && typeof value === "object"
        ? Object.values(value).flatMap(targets)
        : [];
  return [...new Set(targets(entry))]
    .map((target) => resolve(dir, target))
    .filter((path) => existsSync(path) && statSync(path).isFile());
}

// The graph of every module under `root` and of every file they load, wherever it is (a JS module,
// or a source outside `root`, keyed by its path relative to `root`). A local edge that resolves to
// no file is UNRESOLVED, which the graph test refuses, instead of being dropped.
function importGraph(
  files: string[],
  root: string,
  packages: Map<string, string> = WORKSPACE,
): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  const queue = [...files];
  for (const file of queue) {
    const from = posix(relative(root, file));
    if (graph.has(from)) continue;
    const edges: string[] = [];
    if (/\.[mc]?[jt]sx?$/.test(file))
      for (const spec of runtimeImports(readFileSync(file, "utf8"))) {
        const targets =
          spec === UNRESOLVED
            ? []
            : spec.startsWith("@hyphae/")
              ? resolveWorkspace(spec, packages)
              : resolveLocal(file, spec);
        if (targets.length === 0) edges.push(UNRESOLVED);
        for (const target of targets) {
          edges.push(posix(relative(root, target)));
          queue.push(target);
        }
      }
    graph.set(from, edges);
  }
  return graph;
}

// One shortest path from `start` back to itself, or null.
function cycleThrough(graph: Map<string, string[]>, start: string): string[] | null {
  const parent = new Map<string, string>();
  const queue = [...(graph.get(start) ?? [])];
  for (const next of queue) parent.set(next, start);
  while (queue.length > 0) {
    const node = queue.shift() as string;
    if (node === start) {
      const path = [start];
      let at = parent.get(start) as string;
      while (at !== start) {
        path.unshift(at);
        at = parent.get(at) as string;
      }
      return [start, ...path];
    }
    for (const next of graph.get(node) ?? []) {
      if (parent.has(next)) continue;
      parent.set(next, node);
      queue.push(next);
    }
  }
  return null;
}

// Whether a boot module checks the scorer configuration, unconditionally at its top level, before
// it runs anything else of its own: a bad configuration must stop the API before it takes any job,
// whatever the queue start is called. Only imports, declarations (functions, types) and the proof
// check (assertProofConfig(), which reads env only) may come first.
function checksBeforeQueue(text: string): boolean {
  const file = ts.createSourceFile("x.ts", text, ts.ScriptTarget.Latest, false);
  const callOf = (s: ts.Statement, name: string, arg?: string) =>
    ts.isExpressionStatement(s) &&
    ts.isCallExpression(s.expression) &&
    ts.isIdentifier(s.expression.expression) &&
    s.expression.expression.text === name &&
    s.expression.arguments.length === (arg ? 1 : 0) &&
    (!arg || s.expression.arguments[0]?.getText(file) === arg);
  const checkAt = file.statements.findIndex((s) => callOf(s, "assertScoringConfig", "env"));
  return (
    checkAt >= 0 &&
    file.statements
      .slice(0, checkAt)
      .every(
        (s) =>
          ts.isImportDeclaration(s) ||
          ts.isFunctionDeclaration(s) ||
          ts.isInterfaceDeclaration(s) ||
          ts.isTypeAliasDeclaration(s) ||
          callOf(s, "assertProofConfig"),
      )
  );
}

// Every module loaded, directly or not, from `starts` (themselves included).
function reach(graph: Map<string, string[]>, starts: string[]): Set<string> {
  const seen = new Set(starts);
  const queue = [...starts];
  for (const node of queue)
    for (const next of graph.get(node) ?? [])
      if (!seen.has(next) && seen.add(next)) queue.push(next);
  return seen;
}

// The modules, among those `entries` load, that have an import the guard cannot follow. Only
// these matter: a module none of them loads (the wallet page's browser bundle, link/page) cannot
// close a cycle through bot/index.ts or change what the API and the worker load.
function blindSpots(graph: Map<string, string[]>, entries: string[]): string[] {
  return [...reach(graph, entries)].filter((m) => graph.get(m)?.includes(UNRESOLVED));
}

describe("the bot's import graph", () => {
  const graph = importGraph(sources(SRC), SRC);

  it("never loads bot/index.ts back from a module it loads", () => {
    expect(graph.get("bot/index.ts")?.length).toBeGreaterThan(10);
    expect(cycleThrough(graph, "bot/index.ts")).toBeNull();
  });

  it("follows .mts and .cts modules too", () => {
    const dir = mkdtempSync(join(tmpdir(), "hyphae-cycles-"));
    try {
      mkdirSync(join(dir, "bot", "commands"), { recursive: true });
      writeFileSync(join(dir, "bot", "index.ts"), 'import "./commands/effort.js";');
      writeFileSync(join(dir, "bot", "commands", "effort.ts"), 'import "../bridge.mjs";');
      writeFileSync(join(dir, "bot", "bridge.mts"), 'export { x } from "./tail.cjs";');
      writeFileSync(join(dir, "bot", "tail.cts"), 'export { bot } from "./index.js";');
      expect(cycleThrough(importGraph(sources(dir), dir), "bot/index.ts")).toEqual([
        "bot/index.ts",
        "bot/commands/effort.ts",
        "bot/bridge.mts",
        "bot/tail.cts",
        "bot/index.ts",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("follows a CommonJS load: require() and import = require()", () => {
    const dir = mkdtempSync(join(tmpdir(), "hyphae-cycles-"));
    try {
      mkdirSync(join(dir, "bot", "commands"), { recursive: true });
      writeFileSync(join(dir, "bot", "index.ts"), 'import "./commands/effort.js";');
      writeFileSync(join(dir, "bot", "commands", "effort.ts"), 'import "../bridge.cjs";');
      writeFileSync(join(dir, "bot", "bridge.cts"), 'import tail = require("./tail.cjs");');
      writeFileSync(join(dir, "bot", "tail.cts"), 'module.exports = require("./index.js");');
      expect(cycleThrough(importGraph(sources(dir), dir), "bot/index.ts")).toEqual([
        "bot/index.ts",
        "bot/commands/effort.ts",
        "bot/bridge.cts",
        "bot/tail.cts",
        "bot/index.ts",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("follows a local import to wherever it resolves, and refuses one it cannot resolve", () => {
    const dir = mkdtempSync(join(tmpdir(), "hyphae-cycles-"));
    try {
      const src = join(dir, "src");
      mkdirSync(join(src, "bot", "commands"), { recursive: true });
      mkdirSync(join(dir, "shared"));
      writeFileSync(join(src, "bot", "index.ts"), 'import "./commands/effort.js";');
      writeFileSync(
        join(src, "bot", "commands", "effort.ts"),
        'import "../bridge.mjs";\nimport "../../../shared/x.js";\nimport "./gone.js";\nimport "#bot";',
      );
      writeFileSync(join(src, "bot", "bridge.mjs"), 'import "./index.js";');
      writeFileSync(join(dir, "shared", "x.ts"), 'export * from "../src/bot/index.js";');
      const graph = importGraph(sources(src), src);
      expect(graph.get("bot/commands/effort.ts")).toEqual([
        "bot/bridge.mjs",
        "../shared/x.ts",
        UNRESOLVED,
        UNRESOLVED,
      ]);
      expect(graph.get("bot/bridge.mjs")).toEqual(["bot/index.ts"]);
      expect(graph.get("../shared/x.ts")).toEqual(["bot/index.ts"]);
      expect(cycleThrough(graph, "bot/index.ts")).toEqual([
        "bot/index.ts",
        "bot/commands/effort.ts",
        "bot/bridge.mjs",
        "bot/index.ts",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("can see where every load-time import of the bot, the API and the worker leads", () => {
    expect(blindSpots(graph, ["bot/index.ts", "server.ts", "worker.ts"])).toEqual([]);
  });

  it("follows a bundled workspace package (@hyphae/*) through its exports", () => {
    const dir = mkdtempSync(join(tmpdir(), "hyphae-cycles-"));
    try {
      const src = join(dir, "src");
      const core = join(dir, "packages", "core");
      mkdirSync(join(src, "bot", "commands"), { recursive: true });
      mkdirSync(join(core, "src"), { recursive: true });
      writeFileSync(
        join(core, "package.json"),
        JSON.stringify({ exports: { ".": "./src/index.ts" } }),
      );
      writeFileSync(join(core, "src", "index.ts"), 'import "../../../src/bot/index.js";');
      writeFileSync(join(src, "bot", "index.ts"), 'import "./commands/raid.js";');
      writeFileSync(
        join(src, "bot", "commands", "raid.ts"),
        'import { a } from "@hyphae/core";\nimport "@hyphae/nope";\nimport "zod";',
      );
      const graph = importGraph(sources(src), src, new Map([["@hyphae/core", core]]));
      expect(graph.get("bot/commands/raid.ts")).toEqual([
        "../packages/core/src/index.ts",
        UNRESOLVED,
      ]);
      expect(cycleThrough(graph, "bot/index.ts")).toEqual([
        "bot/index.ts",
        "bot/commands/raid.ts",
        "../packages/core/src/index.ts",
        "bot/index.ts",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("follows every condition a workspace package exports, whichever the build picks", () => {
    const dir = mkdtempSync(join(tmpdir(), "hyphae-cycles-"));
    try {
      const src = join(dir, "src");
      const core = join(dir, "packages", "core");
      mkdirSync(join(src, "bot"), { recursive: true });
      mkdirSync(core, { recursive: true });
      const exportsMap = { ".": { require: "./runner.cjs", default: "./safe.js" } };
      writeFileSync(join(core, "package.json"), JSON.stringify({ exports: exportsMap }));
      writeFileSync(join(core, "runner.cjs"), 'require("../../src/bot/index.js");');
      writeFileSync(join(core, "safe.js"), "export const a = 1;");
      writeFileSync(join(src, "bot", "index.ts"), 'require("@hyphae/core");');
      const graph = importGraph(sources(src), src, new Map([["@hyphae/core", core]]));
      expect(graph.get("bot/index.ts")).toEqual([
        "../packages/core/runner.cjs",
        "../packages/core/safe.js",
      ]);
      expect(cycleThrough(graph, "bot/index.ts")).not.toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves an extensionless or directory load as a bundler does", () => {
    const dir = mkdtempSync(join(tmpdir(), "hyphae-cycles-"));
    try {
      mkdirSync(join(dir, "bot", "dir"), { recursive: true });
      writeFileSync(join(dir, "bot", "index.ts"), 'import "./bridge.cjs";');
      writeFileSync(
        join(dir, "bot", "bridge.cts"),
        'require("./config");\nrequire("./dir");\nrequire("./adapter");',
      );
      writeFileSync(join(dir, "bot", "config.js"), "module.exports = {};");
      writeFileSync(join(dir, "bot", "dir", "index.ts"), 'import "../index.js";');
      mkdirSync(join(dir, "bot", "adapter"));
      writeFileSync(join(dir, "bot", "adapter", "package.json"), '{ "main": "runner.cjs" }');
      writeFileSync(join(dir, "bot", "adapter", "runner.cjs"), 'require("../index.js");');
      writeFileSync(join(dir, "bot", "adapter", "index.js"), "module.exports = {};");
      const graph = importGraph(sources(dir), dir);
      expect(graph.get("bot/bridge.cts")).toEqual([
        "bot/config.js",
        "bot/dir/index.ts",
        "bot/adapter/runner.cjs",
        "bot/adapter/index.js",
      ]);
      expect(cycleThrough(graph, "bot/index.ts")).toEqual([
        "bot/index.ts",
        "bot/bridge.cts",
        "bot/dir/index.ts",
        "bot/index.ts",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a module that loads node:module (createRequire), and nothing merely named so", () => {
    for (const text of [
      'import { createRequire as cr } from "node:module";',
      'import * as m from "module";',
      'const m = await import("node:module");',
      'const m = require("module");',
    ])
      expect(runtimeImports(text)).toEqual([UNRESOLVED]);
    expect(runtimeImports("module.exports = { createRequire: false };")).toEqual([]);
    expect(runtimeImports('import type { createRequire } from "node:module";')).toEqual([]);
  });

  it("refuses an unresolved import only in a module the protected entry points load", () => {
    const graph = new Map([
      ["bot/index.ts", ["bot/a.ts"]],
      ["bot/a.ts", [UNRESOLVED]],
      ["link/page/client.ts", [UNRESOLVED]],
    ]);
    expect(blindSpots(graph, ["bot/index.ts"])).toEqual(["bot/a.ts"]);
    expect(blindSpots(graph, ["server.ts"])).toEqual([]);
  });

  it("keeps the effort and submit commands off the reward job runner", () => {
    for (const command of ["bot/commands/effort.ts", "bot/commands/submit.ts"]) {
      expect(graph.get(command)).toContain("jobs/reward-send.ts");
      expect(graph.get(command)).not.toContain("jobs/reward-jobs.ts");
    }
    expect(graph.get("jobs/reward-send.ts")).not.toContain("bot/index.ts");
  });

  it("still checks the scorer configuration when the API boots", () => {
    expect(reach(graph, ["server.ts"]).has("jobs/reward-jobs.ts")).toBe(false);
    expect(reach(graph, ["worker.ts"]).has("jobs/reward-jobs.ts")).toBe(true);
    expect(graph.get("server.ts")).toContain("scoring/boot-check.ts");
    expect(checksBeforeQueue(readFileSync(join(SRC, "server.ts"), "utf8"))).toBe(true);
  });

  it("knows a boot that starts the queue before checking the scorer", () => {
    const check = "assertScoringConfig(env);";
    const queue = "await startQueue();";
    expect(checksBeforeQueue([check, queue].join("\n"))).toBe(true);
    expect(checksBeforeQueue([queue, check].join("\n"))).toBe(false);
    expect(checksBeforeQueue(queue)).toBe(false);
    expect(checksBeforeQueue(`if (later) ${check}\n${queue}`)).toBe(false);
    expect(checksBeforeQueue(`function boot() { ${check} }\n${queue}`)).toBe(false);
    // An early queue start under another name, and a helper only declared before the check.
    const alias = 'import { startQueue as sq } from "./jobs/queue.js";';
    expect(checksBeforeQueue([alias, "await sq();", check, queue].join("\n"))).toBe(false);
    expect(checksBeforeQueue([alias, "const go = sq;", check, "await go();"].join("\n"))).toBe(
      false,
    );
    const helper = "async function boot() { await startQueue(); }";
    expect(
      checksBeforeQueue([helper, "assertProofConfig();", check, "await boot();"].join("\n")),
    ).toBe(true);
  });

  it("reads the edges a cycle is made of: every import() counts, type-only imports do not", () => {
    const text = [
      'import { a } from "./a.js";',
      'import {\n  b,\n  type C,\n} from "../b.js";',
      'import type { D } from "./d.js";',
      'export { e } from "./e.js";',
      'export type { F } from "./f.js";',
      'import "./side.js";',
      'const g = await import("./g.js");',
      'export async function later() { return import("./later.js"); }',
      'const lazy = () => import("./lazy.js");',
      'await (async () => import(("./iife.js")))();',
      "const t = await import(`./t.js`);",
      'const p = await import(("./p.js"));',
      "const v = await import(name);",
      'const w = await import("zod");',
      'import { z } from "zod";',
      'export { bot } from /* singleton */ "./h.js";',
      'import { type I, type J } from "./i.js";',
      'import k, { type K } from "./k.js";',
      'export { type L } from "./l.js";',
      'export * from "./m.js";',
      '// import { n } from "./n.js";',
      'const r = require("./r.cjs");',
      'import s = require("./s.cjs");',
      'import type S2 = require("./s2.cjs");',
      "const u = require(name);",
      'const y = require("zod");',
      'import { createRequire } from "node:module";',
      'const pr = (require)("./pr.cjs");',
      'const mr = module.require("./mr.cjs");',
      "policy.require(true);",
    ].join("\n");
    expect(runtimeImports(text)).toEqual([
      "./a.js",
      "../b.js",
      "./e.js",
      "./side.js",
      "./h.js",
      "./k.js",
      "./m.js",
      UNRESOLVED,
      "./g.js",
      "./later.js",
      "./lazy.js",
      "./iife.js",
      "./t.js",
      "./p.js",
      UNRESOLVED,
      "./r.cjs",
      "./s.cjs",
      UNRESOLVED,
      "./pr.cjs",
      "./mr.cjs",
    ]);
    const cyclic = new Map([
      ["a", ["b"]],
      ["b", ["c"]],
      ["c", ["a", "d"]],
      ["d", []],
    ]);
    expect(cycleThrough(cyclic, "a")).toEqual(["a", "b", "c", "a"]);
    expect(cycleThrough(cyclic, "d")).toBeNull();
  });
});
