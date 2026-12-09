import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "tsup";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import tsupConfig from "../tsup.config.js";
import type { ProviderKeys } from "./scoring/provider.js";

// The import graph the API and the worker are really built from: tsup (esbuild) with the repo's own
// tsup.config.ts, writing esbuild's metafile. Every edge in it is one the bundler resolved, with its
// own resolver (extensions, package main/exports and conditions, symlinks, require(), import()), and
// a type-only import is not in it. The bundle is the code Fly runs (`node dist/server.js`,
// `node dist/worker.js`), so it is also what the boot test below starts.

const API = join(dirname(fileURLToPath(import.meta.url)), "..");
// Inside apps/api so the bundle finds its external packages in apps/api/node_modules, as on Fly.
const CACHE = join(API, "node_modules", ".cache");

type Metafile = {
  inputs: Record<string, { imports: { path: string; kind: string; external?: boolean }[] }>;
};

// The modules the 2026-12-08 fix named: the bot, the two commands, the reward job runner they no
// longer load, and the sender they load instead. None of them may sit on a cycle.
const FIX = [
  "src/bot/index.ts",
  "src/bot/commands/effort.ts",
  "src/bot/commands/submit.ts",
  "src/jobs/reward-jobs.ts",
  "src/jobs/reward-send.ts",
];

function graphOf(meta: Metafile): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  for (const [file, input] of Object.entries(meta.inputs))
    graph.set(
      file,
      input.imports.filter((i) => !i.external && i.path in meta.inputs).map((i) => i.path),
    );
  return graph;
}

// Strongly connected components with more than one module, or a module that loads itself (Tarjan).
function cycles(graph: Map<string, string[]>): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const out: string[][] = [];
  const visit = (v: string) => {
    index.set(v, index.size);
    low.set(v, index.get(v) as number);
    stack.push(v);
    onStack.add(v);
    for (const w of graph.get(v) ?? []) {
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v) as number, low.get(w) as number));
      } else if (onStack.has(w)) low.set(v, Math.min(low.get(v) as number, index.get(w) as number));
    }
    if (low.get(v) === index.get(v)) {
      const scc: string[] = [];
      let w: string;
      do {
        w = stack.pop() as string;
        onStack.delete(w);
        scc.push(w);
      } while (w !== v);
      if (scc.length > 1 || graph.get(v)?.includes(v)) out.push(scc.sort());
    }
  };
  for (const v of graph.keys()) if (!index.has(v)) visit(v);
  return out;
}

// Whether `id` is a reference to a binding nobody declared in an enclosing scope (a global such as
// require or module), not a property name, a declared name, a type, or a local of the same name.
function isFreeReference(id: ts.Identifier): boolean {
  const name = id.text;
  // Whether a declared name binds `name`, destructured ({ x }, [x], { a: x }) or not.
  const binds = (b: ts.BindingName): boolean =>
    ts.isIdentifier(b)
      ? b.text === name
      : b.elements.some((e) => ts.isBindingElement(e) && binds(e.name));
  const declares = (statements: ts.NodeArray<ts.Statement>) =>
    statements.some(
      (st) =>
        (ts.isVariableStatement(st) &&
          st.declarationList.declarations.some((d) => binds(d.name))) ||
        ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name?.text === name),
    );
  const p = id.parent;
  if (ts.isPropertyAccessExpression(p) && p.name === id) return false;
  if (ts.isQualifiedName(p) && p.right === id) return false;
  if (ts.isBindingElement(p) && p.propertyName === id) return false;
  if (
    (ts.isPropertyAssignment(p) ||
      ts.isMethodDeclaration(p) ||
      ts.isPropertyDeclaration(p) ||
      ts.isPropertySignature(p) ||
      ts.isVariableDeclaration(p) ||
      ts.isParameter(p) ||
      ts.isFunctionDeclaration(p) ||
      ts.isClassDeclaration(p) ||
      ts.isBindingElement(p)) &&
    p.name === id
  )
    return false;
  for (let q: ts.Node = p; q; q = q.parent) if (ts.isTypeNode(q)) return false;
  for (let q = id.parent; q; q = q.parent) {
    if (ts.isFunctionLike(q) && q.parameters.some((r) => binds(r.name))) return false;
    if ((ts.isBlock(q) || ts.isSourceFile(q) || ts.isModuleBlock(q)) && declares(q.statements))
      return false;
    if (ts.isCatchClause(q) && q.variableDeclaration && binds(q.variableDeclaration.name))
      return false;
  }
  return true;
}

// The lines of `text` with a load esbuild cannot follow. esbuild follows import() and require() called
// directly (parentheses aside) with a literal specifier. Refused: either with a computed specifier,
// any other use of the free require (aliased, `(0, require)`, passed on), and module.require.
function computedLoads(file: string, text: string): number[] {
  const src = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out = new Set<number>();
  const unwrap = (e: ts.Expression): ts.Expression =>
    ts.isParenthesizedExpression(e) ? unwrap(e.expression) : e;
  const literal = (e: ts.Expression | undefined) => !!e && ts.isStringLiteralLike(unwrap(e));
  const line = (n: ts.Node) => src.getLineAndCharacterOfPosition(n.getStart(src)).line + 1;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      if (callee.kind === ts.SyntaxKind.ImportKeyword && !literal(node.arguments[0]))
        out.add(line(node));
      // module.require / module["require"]: never followed, whatever the specifier.
      if (
        (ts.isPropertyAccessExpression(callee) && callee.name.text === "require") ||
        (ts.isElementAccessExpression(callee) &&
          ts.isStringLiteralLike(unwrap(callee.argumentExpression)) &&
          (unwrap(callee.argumentExpression) as ts.StringLiteralLike).text === "require")
      ) {
        const target = unwrap(callee.expression);
        if (ts.isIdentifier(target) && target.text === "module") out.add(line(node));
      }
    }
    if (ts.isIdentifier(node) && node.text === "require" && isFreeReference(node)) {
      let up: ts.Node = node;
      while (ts.isParenthesizedExpression(up.parent)) up = up.parent;
      const call = up.parent;
      const direct = ts.isCallExpression(call) && call.expression === up;
      if (!direct || !literal(call.arguments[0])) out.add(line(node));
    }
    ts.forEachChild(node, visit);
  };
  visit(src);
  return [...out].sort((x, y) => x - y);
}

// The lines of a built bundle file with a load left unresolved. Whatever spelling the source used, a
// load esbuild followed is gone from its output (inlined, or an import of an external package); one it
// did not follow is still there: a free require, __require (esbuild's shim), module or exports (an ESM
// bundle has none), an import() of a computed specifier, or getBuiltinModule (a way to createRequire).
// Not covered, by any check here: eval, new Function and other code built from strings at run time.
function unresolvedLoads(file: string, text: string): number[] {
  const src = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out = new Set<number>();
  const line = (n: ts.Node) => src.getLineAndCharacterOfPosition(n.getStart(src)).line + 1;
  const LOADERS = new Set(["require", "__require", "module", "exports"]);
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      !(node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]))
    )
      out.add(line(node));
    if (ts.isIdentifier(node) && LOADERS.has(node.text) && isFreeReference(node))
      out.add(line(node));
    if (ts.isIdentifier(node) && node.text === "getBuiltinModule") out.add(line(node));
    ts.forEachChild(node, visit);
  };
  visit(src);
  return [...out].sort((x, y) => x - y);
}

let outDir = "";
let meta: Metafile;

beforeAll(async () => {
  mkdirSync(CACHE, { recursive: true });
  outDir = mkdtempSync(join(CACHE, "hyphae-build-graph-"));
  await build({
    ...tsupConfig,
    config: false,
    outDir,
    metafile: true,
    sourcemap: false,
    silent: true,
  });
  meta = JSON.parse(readFileSync(join(outDir, "metafile-esm.json"), "utf8"));
}, 60_000);

afterAll(() => {
  if (outDir) rmSync(outDir, { recursive: true, force: true });
});

describe("the import graph of the real build", () => {
  it("is the API's and the worker's whole bundle, the fix's modules included", () => {
    const graph = graphOf(meta);
    for (const file of ["src/server.ts", "src/worker.ts", ...FIX])
      expect(graph.has(file)).toBe(true);
    expect(graph.get("src/bot/index.ts")?.length).toBeGreaterThan(10);
  });

  it("has no import cycle through the bot, its commands or the reward jobs", () => {
    const through = cycles(graphOf(meta)).filter((scc) => FIX.some((f) => scc.includes(f)));
    expect(through).toEqual([]);
  });

  // The whole bundle's cycles, pinned: a new one anywhere fails. The one there is older than the fix
  // and outside it (rewards/, a rule-7 path this change does not touch): copy.ts and decisions.ts
  // load each other's functions, used only at call time.
  it("has no other import cycle than the known one in rewards/", () => {
    expect(cycles(graphOf(meta))).toEqual([["src/rewards/copy.ts", "src/rewards/decisions.ts"]]);
  });

  // The fix itself: the commands load the sender, never the runner, whether or not the runner still
  // loads the bot (it does today, which is what made the cycle).
  it("keeps the effort and submit commands off the reward job runner", () => {
    const graph = graphOf(meta);
    for (const command of ["src/bot/commands/effort.ts", "src/bot/commands/submit.ts"]) {
      expect(graph.get(command)).toContain("src/jobs/reward-send.ts");
      expect(graph.get(command)).not.toContain("src/jobs/reward-jobs.ts");
    }
  });

  // createRequire() makes a loader the bundler does not follow: its loads happen at run time only.
  it("has no module that loads node:module (createRequire)", () => {
    const loaders = Object.entries(meta.inputs)
      .filter(([, i]) => i.imports.some((x) => x.external && /^(node:)?module$/.test(x.path)))
      .map(([file]) => file);
    expect(loaders).toEqual([]);
  });

  it("finds a cycle when one is there", () => {
    const graph = new Map([
      ["a", ["b"]],
      ["b", ["c"]],
      ["c", ["a"]],
      ["d", ["d"]],
      ["e", ["a"]],
    ]);
    expect(cycles(graph)).toEqual([["a", "b", "c"], ["d"]]);
  });

  // The check that does not depend on how a load is spelled: the bundle esbuild wrote, as Fly runs it.
  it("leaves no unresolved load in the built bundle", () => {
    const left = readdirSync(outDir)
      .filter((f) => f.endsWith(".js"))
      .flatMap((f) =>
        unresolvedLoads(f, readFileSync(join(outDir, f), "utf8")).map((line) => `${f}:${line}`),
      );
    expect(left).toEqual([]);
  });

  it("finds an unresolved load in bundle output, however it is called", () => {
    const lines = (text: string) => unresolvedLoads("out.js", text);
    expect(lines('import "./a.js";\nimport("pkg");\nconst s = "require";\no.require;')).toEqual([]);
    expect(lines('require?.("./a.js");')).toEqual([1]);
    expect(lines('__require("pkg");')).toEqual([1]);
    expect(lines("const r = require;")).toEqual([1]);
    expect(lines('module.require("./a.js");\nexports.x = 1;')).toEqual([1, 2]);
    expect(lines("import(name);")).toEqual([1]);
    expect(lines('process.getBuiltinModule("module");')).toEqual([1]);
    expect(lines("function f({ require }) {\n  return require(name);\n}")).toEqual([]);
    // esbuild's own renaming of such a parameter.
    expect(
      lines("(({ require: require2 }, name) => require2(name))({ require: String });"),
    ).toEqual([]);
  });

  // What the bundler cannot follow: a load whose specifier is computed at run time. esbuild leaves it
  // in the bundle unresolved, so it is in no metafile edge. Refused in every module the build loads.
  it("has no computed import() or require() in any module the build loads", () => {
    const computed = Object.keys(meta.inputs)
      .filter((file) => /\.[cm]?[jt]sx?$/.test(file))
      .flatMap((file) =>
        computedLoads(file, readFileSync(join(API, file), "utf8")).map((line) => `${file}:${line}`),
      );
    expect(computed).toEqual([]);
  });

  it("tells a computed or indirect load from one the bundler follows", () => {
    const lines = (text: string) => computedLoads("x.ts", text);
    // Followed by esbuild (checked: each is a metafile edge), so not refused.
    expect(
      lines('require("./a.js");\nimport("./b.js");\n(require)("./c.js");\nimport(("./d.js"));'),
    ).toEqual([]);
    expect(lines("import(`./e.js`);")).toEqual([]);
    // Computed or indirect: no edge, refused.
    expect(lines("require(name);")).toEqual([1]);
    expect(lines("import(name);")).toEqual([1]);
    expect(lines("(require)(name);")).toEqual([1]);
    expect(lines("((require))(name);")).toEqual([1]);
    expect(lines('(0, require)("./a.js");')).toEqual([1]);
    expect(lines("const load = require;\nload(name);")).toEqual([1]);
    expect(lines('module.require("./a.js");\nmodule["require"]("./b.js");')).toEqual([1, 2]);
    // A local binding named require is not the loader.
    expect(
      lines("function f(require: (n: string) => unknown) {\n  return require(name);\n}"),
    ).toEqual([]);
    expect(lines("{\n  const require = (n: string) => n;\n  require(name);\n}")).toEqual([]);
    expect(lines("const o = { require: 1 };\no.require;")).toEqual([]);
    // Destructured, too.
    expect(
      lines(
        "function f({ require }: { require: (n: string) => unknown }, name: string) {\n  return require(name);\n}",
      ),
    ).toEqual([]);
    expect(lines("const { a: [require] } = deps;\nrequire(name);")).toEqual([]);
    expect(lines("try {} catch ({ require }) {\n  require(name);\n}")).toEqual([]);
    // A binding in a sibling block does not hide the loader.
    expect(lines("{\n  const require = 1;\n}\nrequire(name);")).toEqual([4]);
  });
});

// The boot order, from what really runs: the built server.js and worker.js in a child process with no secrets
// (placeholder values only) and no network. A preload records the first of these and ends the
// process there: the queue start itself (PgBoss.prototype.start, the instance the bundle loads from
// node_modules), a server's listen() (HTTP included), an outbound connection, a fetch.
const PRELOAD = `
import net from "node:net";
import { PgBoss } from "pg-boss";
PgBoss.prototype.start = async function () { seen("queue start"); };
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const o = typeof args[0] === "object" ? args[0] : { port: args[0], host: args[1] };
  seen("connect " + (o.path ?? (o.host ?? "localhost") + ":" + o.port));
  return connect.apply(this, args);
};
net.Server.prototype.listen = function () {
  seen("listen");
};
globalThis.fetch = async (url) => seen("fetch " + String(url));
function seen(what) {
  process.stderr.write("BOOT-EVENT " + what + "\\n");
  process.exit(97);
}
`;

function boot(entry: string, env: Record<string, string>) {
  const preload = join(outDir, "boot-preload.mjs");
  writeFileSync(preload, PRELOAD);
  const run = spawnSync(process.execPath, ["--import", preload, join(outDir, entry)], {
    cwd: API,
    encoding: "utf8",
    timeout: 20_000,
    env: {
      PATH: process.env.PATH ?? "",
      NODE_ENV: "production",
      // Placeholders, not secrets; port 9 on loopback: nothing listens, and nothing is reached.
      DATABASE_URL: "postgres://boot:boot@127.0.0.1:9/boot",
      TELEGRAM_BOT_TOKEN: "000000000:boot-test-placeholder-token",
      TELEGRAM_WEBHOOK_SECRET: "boot-test-placeholder-secret",
      LINK_ORIGIN: "https://link.example",
      ...env,
    },
  });
  const events = run.stderr
    .split("\n")
    .filter((l) => l.startsWith("BOOT-EVENT "))
    .map((l) => l.slice(11));
  return { status: run.status, stderr: run.stderr, events };
}

// Every scoring provider the code knows, with one of its models and its key's variable. `satisfies`
// makes typecheck fail when ProviderKeys gains a provider this matrix does not boot.
const PROVIDERS = {
  anthropic: { model: "anthropic:claude-haiku-5-5", key: "ANTHROPIC_API_KEY" },
  deepseek: { model: "deepseek:deepseek-flash", key: "DEEPSEEK_API_KEY" },
} satisfies Record<keyof Required<ProviderKeys>, { model: string; key: string }>;
const PROVIDER_LIST = Object.entries(PROVIDERS);

describe.each(["server.js", "worker.js"])("the boot of %s, run for real", (entry) => {
  it.each(PROVIDER_LIST)(
    "starts the queue when the scorer configuration is good: %s (the probe sees it)",
    (_, { model, key }) => {
      const run = boot(entry, { SCORING_MODEL: model, [key]: "placeholder" });
      expect(run.stderr).not.toContain("Error:");
      expect(run.events).toEqual(["queue start"]);
      expect(run.status).toBe(97);
    },
    30_000,
  );

  it.each(PROVIDER_LIST)(
    "stops on a model of %s without its key before it listens or connects",
    (_, { model, key }) => {
      const others = Object.fromEntries(
        PROVIDER_LIST.filter(([, p]) => p.key !== key).map(([, p]) => [p.key, "placeholder"]),
      );
      const run = boot(entry, { SCORING_MODEL: model, ...others });
      expect(run.events).toEqual([]);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(`Error: scoring: ${key} is not set`);
    },
    30_000,
  );

  it.each([
    [
      "an unknown scoring model",
      { SCORING_MODEL: "nobody:none" },
      "scoring: unknown model nobody:none",
    ],
    [
      "Jev on without its key",
      {
        SCORING_MODEL: "anthropic:claude-haiku-5-5",
        ANTHROPIC_API_KEY: "placeholder",
        JEV_SCORING: "on",
      },
      "scoring: TYPESAFE_API_KEY is not set",
    ],
  ])(
    "stops on %s before it listens or connects, the queue's start included",
    (_, env, error) => {
      const run = boot(entry, env);
      expect(run.events).toEqual([]);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(`Error: ${error}`);
    },
    30_000,
  );
});
