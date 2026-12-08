import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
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
    return /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [path] : [];
  });
}

// Static imports and re-exports that run at load time. `import type` and `export type` are
// erased; a dynamic import() does not load at import time, so it cannot close a load cycle.
export function runtimeImports(text: string): string[] {
  const found: string[] = [];
  const statement = /^(?:import|export)\s+(type\s+)?(?:[^;]*?\sfrom\s+)?"([^"]+)";?/gms;
  for (const m of text.matchAll(statement)) {
    if (m[1]) continue;
    const spec = m[2] as string;
    if (spec.startsWith(".")) found.push(spec);
  }
  return found;
}

export function importGraph(files: string[], root: string): Map<string, string[]> {
  const known = new Set(files.map((f) => relative(root, f).split(sep).join("/")));
  const graph = new Map<string, string[]>();
  for (const file of files) {
    const from = relative(root, file).split(sep).join("/");
    const edges = runtimeImports(readFileSync(file, "utf8"))
      .map((spec) =>
        relative(root, resolve(dirname(file), spec.replace(/\.js$/, ".ts")))
          .split(sep)
          .join("/"),
      )
      .filter((to) => known.has(to));
    graph.set(from, edges);
  }
  return graph;
}

// One shortest path from `start` back to itself, or null.
export function cycleThrough(graph: Map<string, string[]>, start: string): string[] | null {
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

  it("keeps the effort and submit commands off the reward job runner", () => {
    for (const command of ["bot/commands/effort.ts", "bot/commands/submit.ts"]) {
      expect(graph.get(command)).toContain("jobs/reward-send.ts");
      expect(graph.get(command)).not.toContain("jobs/reward-jobs.ts");
    }
    expect(graph.get("jobs/reward-send.ts")).not.toContain("bot/index.ts");
  });

  it("reads the edges a cycle is made of, and ignores type-only and dynamic imports", () => {
    const text = [
      'import { a } from "./a.js";',
      'import {\n  b,\n  type C,\n} from "../b.js";',
      'import type { D } from "./d.js";',
      'export { e } from "./e.js";',
      'export type { F } from "./f.js";',
      'import "./side.js";',
      'const g = await import("./g.js");',
      'import { z } from "zod";',
    ].join("\n");
    expect(runtimeImports(text)).toEqual(["./a.js", "../b.js", "./e.js", "./side.js"]);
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
