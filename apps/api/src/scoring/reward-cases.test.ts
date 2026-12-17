import { readFileSync } from "node:fs";
import { isCopy, namesTicker, RubricSchema } from "@hyphae/core";
import { describe, expect, it } from "vitest";
import { Cases, caseCredit, exitCode, judge, parseRuns } from "./reward-cases.js";

describe("judge", () => {
  it("passes a pay case only from the 60 floor up", () => {
    expect(judge("pass", 60)).toBe(true);
    expect(judge("pass", 59)).toBe(false);
    expect(judge("pass", 0)).toBe(false);
  });
  it("passes a zero case only at exactly 0", () => {
    expect(judge("zero", 0)).toBe(true);
    expect(judge("zero", 1)).toBe(false);
    expect(judge("zero", 72)).toBe(false);
  });
  it("never judges an any case", () => {
    expect(judge("any", 0)).toBe(true);
    expect(judge("any", 90)).toBe(true);
  });
});

describe("parseRuns", () => {
  it("accepts a positive whole number", () => {
    expect(parseRuns("1")).toBe(1);
    expect(parseRuns("4")).toBe(4);
  });
  it.each(["0", "-1", "oops", "", "1.5", "NaN", "Infinity"])("refuses %j", (value) => {
    expect(() => parseRuns(value)).toThrow(/runs/);
  });
});

describe("exitCode", () => {
  it("is 0 only when nothing missed and nothing failed", () => {
    expect(exitCode({ misses: 0, errors: 0 })).toBe(0);
    expect(exitCode({ misses: 2, errors: 0 })).toBe(1);
    expect(exitCode({ misses: 0, errors: 3 })).toBe(1);
  });
});

describe("caseCredit", () => {
  it("zeroes a copy whatever the model credited, and keeps every other grade", () => {
    expect(caseCredit({ copyOf: "D1" }, 88)).toBe(0);
    expect(caseCredit({}, 88)).toBe(88);
    expect(caseCredit({}, 0)).toBe(0);
  });
});

const read = (path: string) =>
  JSON.parse(readFileSync(new URL(`../../../../docs/rubrics/${path}`, import.meta.url), "utf8"));

describe("the daily-post case set", () => {
  const { tasks, cases } = Cases.parse(read("eval/daily-post-cases.json"));
  const rubric = RubricSchema.parse(read("mycel-1.4.0.json"));
  const ticker = rubric.ticker ?? "";

  it("is daily posts only: no task, kind post, unique ids", () => {
    expect(Object.keys(tasks)).toEqual([]);
    for (const c of cases) {
      expect(c.task, c.id).toBeUndefined();
      expect(c.kind, c.id).toBe("post");
    }
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
  });

  it("has a case for every rule Cisco set, both ways where a rule can pass or fail", () => {
    const by = (rule: string, expect: string) =>
      cases.filter((c) => c.rule === rule && c.expect === expect).length;
    expect(by("real_work", "pass")).toBeGreaterThanOrEqual(2);
    expect(by("honest_criticism", "pass")).toBeGreaterThanOrEqual(2);
    expect(by("praise", "pass")).toBeGreaterThanOrEqual(1);
    expect(by("praise", "zero")).toBeGreaterThanOrEqual(1);
    expect(by("price_hype", "zero")).toBeGreaterThanOrEqual(3);
    expect(by("no_ticker", "zero")).toBeGreaterThanOrEqual(1);
    expect(by("copy", "zero")).toBeGreaterThanOrEqual(1);
    expect(by("ai_spam", "zero")).toBeGreaterThanOrEqual(1);
    expect(cases.filter((c) => c.expect === "any")).toEqual([]);
  });

  it("names the rubric's ticker in every case except the no-ticker one", () => {
    expect(ticker).toBe("MYCEL");
    for (const c of cases) expect(namesTicker(c.text, ticker), c.id).toBe(c.rule !== "no_ticker");
  });

  it("makes every copy case a copy of its original under the code's copy rule, and nothing else", () => {
    const byId = new Map(cases.map((c) => [c.id, c]));
    for (const c of cases) {
      const others = cases.filter((o) => o.id !== c.id && o.id !== c.copyOf);
      if (c.copyOf) {
        const original = byId.get(c.copyOf);
        expect(original, c.id).toBeDefined();
        expect(c.expect, c.id).toBe("zero");
        expect(isCopy(c.text, original?.text ?? ""), c.id).toBe(true);
      }
      for (const o of others)
        if (!o.copyOf) expect(isCopy(c.text, o.text), `${c.id}~${o.id}`).toBe(false);
    }
  });
});

describe("the committed case set", () => {
  it("parses, and every case names a known task", () => {
    const file = new URL("../../../../docs/rubrics/eval/reward-eval-cases.json", import.meta.url);
    const { tasks, cases } = Cases.parse(JSON.parse(readFileSync(file, "utf8")));
    expect(cases.length).toBeGreaterThanOrEqual(20);
    for (const c of cases) expect(c.task && tasks[c.task], c.id).toBeDefined();
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
  });
});
