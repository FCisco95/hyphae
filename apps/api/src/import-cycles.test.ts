import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    if (spec && ts.isStringLiteral(spec) && spec.text.startsWith(".")) found.push(spec.text);
  }
  const loads = (arg: ts.Expression | undefined) => {
    let target = arg;
    while (target && ts.isParenthesizedExpression(target)) target = target.expression;
    if (!target || !ts.isStringLiteralLike(target)) found.push(UNRESOLVED);
    else if (target.text.startsWith(".")) found.push(target.text);
  };
  // CommonJS loads count too: require() and `import x = require()` (a .cts module, or a JS one).
  // A require made by createRequire is refused, as the guard cannot follow what it is called as.
  const atLoad = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
      loads(node.arguments[0]);
    else if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "require"
    )
      loads(node.arguments[0]);
    else if (
      ts.isImportEqualsDeclaration(node) &&
      !node.isTypeOnly &&
      ts.isExternalModuleReference(node.moduleReference)
    )
      loads(node.moduleReference.expression);
    else if (ts.isIdentifier(node) && node.text === "createRequire") found.push(UNRESOLVED);
    ts.forEachChild(node, atLoad);
  };
  ts.forEachChild(file, atLoad);
  return found;
}

function importGraph(files: string[], root: string): Map<string, string[]> {
  const known = new Set(files.map((f) => relative(root, f).split(sep).join("/")));
  const graph = new Map<string, string[]>();
  for (const file of files) {
    const from = relative(root, file).split(sep).join("/");
    const edges = runtimeImports(readFileSync(file, "utf8"))
      .map((spec) =>
        spec === UNRESOLVED
          ? UNRESOLVED
          : relative(
              root,
              resolve(
                dirname(file),
                spec.replace(/\.(m|c)?js$/, (_, kind = "") => `.${kind}ts`),
              ),
            )
              .split(sep)
              .join("/"),
      )
      .filter((to) => to === UNRESOLVED || known.has(to));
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

  it("can see where every load-time import leads", () => {
    expect([...graph].filter(([, edges]) => edges.includes(UNRESOLVED)).map(([f]) => f)).toEqual(
      [],
    );
  });

  it("keeps the effort and submit commands off the reward job runner", () => {
    for (const command of ["bot/commands/effort.ts", "bot/commands/submit.ts"]) {
      expect(graph.get(command)).toContain("jobs/reward-send.ts");
      expect(graph.get(command)).not.toContain("jobs/reward-jobs.ts");
    }
    expect(graph.get("jobs/reward-send.ts")).not.toContain("bot/index.ts");
  });

  it("still checks the scorer configuration when the API boots", () => {
    const reach = (start: string) => {
      const seen = new Set([start]);
      const queue = [start];
      for (const node of queue)
        for (const next of graph.get(node) ?? [])
          if (!seen.has(next) && seen.add(next)) queue.push(next);
      return seen;
    };
    expect(reach("server.ts").has("jobs/reward-jobs.ts")).toBe(false);
    expect(reach("worker.ts").has("jobs/reward-jobs.ts")).toBe(true);
    expect(graph.get("server.ts")).toContain("scoring/boot-check.ts");
    expect(readFileSync(join(SRC, "server.ts"), "utf8")).toMatch(/^assertScoringConfig\(env\);$/m);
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
    ].join("\n");
    expect(runtimeImports(text)).toEqual([
      "./a.js",
      "../b.js",
      "./e.js",
      "./side.js",
      "./h.js",
      "./k.js",
      "./m.js",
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
      UNRESOLVED,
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
