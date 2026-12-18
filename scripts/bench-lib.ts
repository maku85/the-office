/**
 * The pure half of the benchmark (`scripts/ab.ts`): the suite file, variants, the
 * output checks and the summary. No LLM, no server — unit-tested in test/bench.test.ts.
 */
import fs from "node:fs";
import path from "node:path";

/** A file the goal must leave in the workspace, and text it must contain (case-insensitive). */
export interface Expect {
  file: string;
  contains?: string[];
}
export interface BenchGoal {
  id: string;
  goal: string;
  expect?: Expect[];
}
/** A named set of env overrides for the office under test. */
export interface Variant {
  name: string;
  env: Record<string, string>;
}

export function loadSuite(file: string): BenchGoal[] {
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
  if (!Array.isArray(raw) || !raw.length) throw new Error(`${file}: expected a non-empty array`);
  const ids = new Set<string>();
  return raw.map((g, i) => {
    const { id, goal, expect } = (g ?? {}) as Partial<BenchGoal>;
    if (typeof id !== "string" || !id || typeof goal !== "string" || !goal)
      throw new Error(`${file}[${i}]: needs a string "id" and "goal"`);
    if (ids.has(id)) throw new Error(`${file}: duplicate id "${id}"`);
    ids.add(id);
    if (expect !== undefined && !Array.isArray(expect))
      throw new Error(`${file}[${i}]: "expect" must be an array`);
    return { id, goal, expect };
  });
}

/** "name" or "name:K=V,K=V" → a variant. */
export function parseVariant(spec: string): Variant {
  const colon = spec.indexOf(":");
  const name = (colon < 0 ? spec : spec.slice(0, colon)).trim();
  if (!name) throw new Error(`variant "${spec}": missing a name`);
  const env: Record<string, string> = {};
  if (colon >= 0)
    for (const pair of spec.slice(colon + 1).split(",")) {
      const eq = pair.indexOf("=");
      if (eq < 1) throw new Error(`variant "${spec}": "${pair}" is not K=V`);
      env[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
    }
  return { name, env };
}

/** What the run's output gets wrong: [] = every expected file is there with its text. */
export function checkExpect(workspace: string, expect: Expect[] = []): string[] {
  const root = path.resolve(workspace);
  const out: string[] = [];
  for (const e of expect) {
    const file = path.resolve(root, e.file);
    if (!file.startsWith(root + path.sep)) {
      out.push(`${e.file}: outside the workspace`);
      continue;
    }
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8").toLowerCase();
    } catch {
      out.push(`${e.file}: missing`);
      continue;
    }
    for (const c of e.contains ?? [])
      if (!text.includes(c.toLowerCase())) out.push(`${e.file}: no "${c}"`);
  }
  return out;
}

export interface RunSummary {
  goal: string;
  variant: string;
  outcome: "done" | "failed" | "aborted";
  /** done AND the output checks passed (a goal without checks: same as done) */
  verified: boolean;
  ms?: number;
  inTok?: number;
  outTok?: number;
  quotaPts?: number;
  reworks?: number;
  gateFails: number;
}

export const median = (xs: number[]): number | undefined => {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

/** One row per (goal, variant), then one "all" row per variant. */
export function summarize(runs: RunSummary[]) {
  const nums = (rs: RunSummary[], f: (r: RunSummary) => number | undefined) =>
    rs.map(f).filter((n): n is number => n !== undefined);
  const row = (goal: string, variant: string, rs: RunSummary[]) => ({
    goal,
    variant,
    runs: rs.length,
    done: rs.filter((r) => r.outcome === "done").length,
    verified: rs.filter((r) => r.verified).length,
    ms: median(nums(rs, (r) => r.ms)),
    inTok: median(nums(rs, (r) => r.inTok)),
    outTok: median(nums(rs, (r) => r.outTok)),
    quota: rs.reduce((n, r) => n + (r.quotaPts ?? 0), 0),
    reworks: median(nums(rs, (r) => r.reworks)),
    gates: rs.reduce((n, r) => n + r.gateFails, 0),
  });
  const goals = [...new Set(runs.map((r) => r.goal))];
  const variants = [...new Set(runs.map((r) => r.variant))];
  const rows = goals.flatMap((g) =>
    variants
      .map((v) =>
        row(
          g,
          v,
          runs.filter((r) => r.goal === g && r.variant === v),
        ),
      )
      .filter((r) => r.runs),
  );
  if (goals.length > 1)
    for (const v of variants)
      rows.push(
        row(
          "all",
          v,
          runs.filter((r) => r.variant === v),
        ),
      );
  return rows;
}
