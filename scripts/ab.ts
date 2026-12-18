/**
 * Benchmark / A/B the office on real models.
 *
 *   pnpm run bench                                  the suite (scripts/bench-suite.json), as configured
 *   pnpm run bench -- --variant base --variant esc:OFFICE_ESCALATE=top --runs 3
 *   pnpm run ab -- --goal "…" [--runs 2]            one goal, review styles peer vs senior
 *
 * Every run gets a fresh throwaway workspace and server (approvals auto-denied). A
 * suite goal counts as *verified* only if it finished AND its output passes the
 * goal's `expect` checks (files exist, contain the given text) — "done" alone also
 * counts a model that wrote nothing. Guard rails: a total 5h-quota budget for the
 * whole experiment, a time / token cap per run.
 *
 *   --suite <file>       goals as JSON: [{ id, goal, expect: [{ file, contains }] }]
 *   --goal <text>        one goal instead of a suite
 *   --only a,b           run only these suite ids
 *   --variant <spec>     repeatable: "name" or "name:K=V,K=V" (env overrides). Default:
 *                        with --goal or --styles, one per review style; else "current"
 *   --styles a,b         shorthand for variants setting OFFICE_REVIEW_STYLE (peer,senior)
 *   --runs <n>           runs per goal × variant (default 2)
 *   --max-quota <pts>    stop once the 5h quota rose this many points (default 40)
 *   --max-minutes <n>    abort a run after this long (default 20)
 *   --max-tokens <n>     abort a run past this many tokens in+out (default 2000000)
 *
 * The server reads .env like `pnpm start`, so the models are whatever it sets. The
 * report is printed and saved to <workspace>/.office/ab/<date>.md.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import type { GoalRecapEvent, OfficeEvent } from "../src/shared/events.ts";
import {
  checkExpect,
  loadSuite,
  parseVariant,
  summarize,
  type BenchGoal,
  type RunSummary,
  type Variant,
} from "./bench-lib.ts";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}
const args = (name: string) =>
  process.argv.flatMap((a, i) =>
    a === `--${name}` && process.argv[i + 1] ? [process.argv[i + 1]] : [],
  );

const one = arg("goal");
const suiteFile = arg("suite");
if (!one && !suiteFile) {
  console.error(
    'usage: pnpm run bench [-- --variant name:K=V …]  |  pnpm run ab -- --goal "<goal text>" [--runs 2]',
  );
  process.exit(1);
}
let goals: BenchGoal[] = one ? [{ id: "goal", goal: one }] : loadSuite(path.resolve(suiteFile!));
const only = arg("only");
if (only) {
  const ids = new Set(only.split(",").map((s) => s.trim()));
  goals = goals.filter((g) => ids.has(g.id));
  if (!goals.length) throw new Error(`--only ${only}: no such goal in the suite`);
}
const stylesArg = arg("styles");
const variants: Variant[] = args("variant").length
  ? args("variant").map(parseVariant)
  : one || stylesArg
    ? (stylesArg ?? "peer,senior")
        .split(",")
        .map((s) => ({ name: s.trim(), env: { OFFICE_REVIEW_STYLE: s.trim() } }))
    : [{ name: "current", env: {} }];
const runsPer = Math.max(1, Number(arg("runs", "2")));
const maxQuota = Number(arg("max-quota", "40"));
const maxMinutes = Number(arg("max-minutes", "20"));
const maxTokens = Number(arg("max-tokens", "2000000"));

interface RunResult extends RunSummary {
  n: number;
  reason?: string;
  checkFails: string[];
  recap?: GoalRecapEvent;
  workspace: string;
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

const stamp = () => new Date().toTimeString().slice(0, 8);
let quotaFirst: number | undefined; // 5h utilization (0..1) when the experiment began
let quotaNow: number | undefined;
const quotaUsed = () =>
  quotaFirst === undefined || quotaNow === undefined
    ? 0
    : Math.round((quotaNow - quotaFirst) * 100);

async function runOnce(g: BenchGoal, v: Variant, n: number): Promise<RunResult> {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), `office-bench-${g.id}-${v.name}-`));
  const port = await freePort();
  const result: RunResult = {
    goal: g.id,
    variant: v.name,
    n,
    outcome: "aborted",
    verified: false,
    gateFails: 0,
    checkFails: [],
    workspace,
  };
  const child: ChildProcess = spawn(
    process.execPath,
    ["--experimental-strip-types", "--experimental-sqlite", "--no-warnings", "src/main.ts"],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        OFFICE_WORKSPACE: workspace,
        OFFICE_PORT: String(port),
        OFFICE_AUTOTASK: "0",
        OFFICE_APPROVAL_TIMEOUT: "15",
        OFFICE_SYSTEM_POLL_MS: "0",
        ...v.env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const stop = () =>
    new Promise<void>((r) => {
      if (child.exitCode !== null) return r();
      child.once("exit", () => r());
      child.kill("SIGINT");
      setTimeout(() => child.kill("SIGKILL"), 5000);
    });

  // wait for the server to listen
  await new Promise<void>((resolve, reject) => {
    let out = "";
    const t = setTimeout(() => reject(new Error(`office didn't start:\n${out}`)), 20_000);
    child.stdout!.on("data", (d) => {
      out += d;
      if (out.includes("the office →")) {
        clearTimeout(t);
        resolve();
      }
    });
    child.stderr!.on("data", (d) => (out += d));
    child.on("exit", () => reject(new Error(`office exited:\n${out}`)));
  });

  const started = Date.now();
  let tokens = 0;
  let quotaStart: number | undefined;
  await new Promise<void>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const finish = (outcome: RunResult["outcome"], reason?: string) => {
      result.outcome = outcome;
      if (reason) result.reason = reason;
      clearInterval(clock);
      ws.close();
      resolve();
    };
    const clock = setInterval(() => {
      if (Date.now() - started > maxMinutes * 60_000) finish("aborted", `over ${maxMinutes} min`);
    }, 5000);
    let sent = false;
    ws.on("message", (raw) => {
      const e = JSON.parse(String(raw)) as OfficeEvent | { type: "snapshot" };
      if (e.type === "snapshot") {
        if (!sent) {
          sent = true;
          ws.send(JSON.stringify({ type: "command", text: g.goal }));
        }
        return;
      }
      if (e.type === "approval_request") {
        ws.send(
          JSON.stringify({ type: "approval_decision", requestId: e.requestId, approved: false }),
        );
      } else if (e.type === "agent_turn") {
        tokens += e.inputTokens + e.outputTokens;
        if (tokens > maxTokens) finish("aborted", `over ${maxTokens} tokens`);
      } else if (e.type === "quota" && e.fiveHour) {
        quotaFirst ??= e.fiveHour.utilization;
        quotaStart ??= e.fiveHour.utilization;
        quotaNow = e.fiveHour.utilization;
        result.quotaPts = Math.round((quotaNow - quotaStart) * 100);
        if (quotaUsed() > maxQuota)
          finish("aborted", `experiment quota budget (${maxQuota} pts) spent`);
      } else if (e.type === "review" && e.verdict !== "approve") {
        if (["smoke", "lint", "layout", "tests"].includes(e.by)) result.gateFails++;
      } else if (e.type === "goal_recap") {
        result.recap = e;
      } else if (e.type === "goal_update" && (e.status === "done" || e.status === "failed")) {
        // the recap arrives just before the final goal_update
        finish(e.status);
      }
    });
    ws.on("error", (err) => finish("aborted", `ws: ${err.message}`));
  });
  await stop();

  const r = result.recap;
  result.ms = r?.ms;
  result.inTok = r?.totals.inputTokens;
  result.outTok = r?.totals.outputTokens;
  result.reworks = r?.reviews.changesRequested;
  // a finished goal is merged into the workspace's main checkout: check what it left there
  if (result.outcome === "done") result.checkFails = checkExpect(workspace, g.expect);
  result.verified = result.outcome === "done" && !result.checkFails.length;
  return result;
}

const k = (n?: number) =>
  n === undefined
    ? "—"
    : n >= 1e6
      ? `${(n / 1e6).toFixed(2)}M`
      : n >= 1000
        ? `${(n / 1000).toFixed(0)}k`
        : String(n);
const mins = (ms?: number) => (ms === undefined ? "—" : `${(ms / 60000).toFixed(1)} min`);

const results: RunResult[] = [];
console.log(
  `bench: ${goals.length} goal(s) × ${variants.map((v) => v.name).join(" / ")} × ${runsPer} run(s) · budget ${maxQuota} quota pts`,
);
// n outermost, variants alternating: a quota stop leaves every variant with as many runs
outer: for (let n = 1; n <= runsPer; n++)
  for (const g of goals)
    for (const v of variants) {
      console.log(`${stamp()} ▶ ${g.id} · ${v.name} #${n}`);
      let r: RunResult;
      try {
        r = await runOnce(g, v, n);
      } catch (err) {
        console.error(
          `${stamp()} ✗ ${g.id} · ${v.name} #${n} could not run: ${(err as Error).message}`,
        );
        break outer;
      }
      results.push(r);
      console.log(
        `${stamp()} ■ ${g.id} · ${v.name} #${n}: ${r.outcome}${r.reason ? ` (${r.reason})` : ""}` +
          `${r.outcome === "done" ? (r.verified ? " ✓ verified" : ` ✗ ${r.checkFails.join("; ")}`) : ""} · ` +
          `${mins(r.ms)} · ${k(r.inTok)} in / ${k(r.outTok)} out · quota +${r.quotaPts ?? "?"} pts · ` +
          `reworks ${r.reworks ?? "?"} · gate fails ${r.gateFails}`,
      );
      if (quotaUsed() > maxQuota) {
        console.log(`${stamp()} quota budget spent (${quotaUsed()} pts) — stopping`);
        break outer;
      }
    }

// ---- report ----
const report = [
  `# Office bench — ${new Date().toISOString().slice(0, 16).replace("T", " ")}`,
  "",
  ...goals.map((g) => `- **${g.id}**: ${g.goal}`),
  "",
  `Variants: ${variants
    .map(
      (v) =>
        `**${v.name}** ${
          Object.entries(v.env)
            .map(([a, b]) => `${a}=${b}`)
            .join(" ") || "(as configured)"
        }`,
    )
    .join(" · ")}`,
  "",
  "| goal | variant | runs | done | verified | median time | median tokens in / out | quota (5h, total) | median sent back | gate failures |",
  "|---|---|--:|--:|--:|--:|--:|--:|--:|--:|",
  ...summarize(results).map(
    (r) =>
      `| ${r.goal} | ${r.variant} | ${r.runs} | ${r.done} | ${r.verified} | ${mins(r.ms)} | ${k(r.inTok)} / ${k(r.outTok)} | +${r.quota} pts | ${r.reworks ?? "—"} | ${r.gates} |`,
  ),
  "",
  "## Runs",
  "",
  ...results.map(
    (r) =>
      `- **${r.goal} · ${r.variant} #${r.n}** — ${r.outcome}${r.reason ? ` (${r.reason})` : ""}` +
      `${r.checkFails.length ? ` · checks failed: ${r.checkFails.join("; ")}` : ""}, ${mins(r.ms)}, ` +
      `${k(r.inTok)} in / ${k(r.outTok)} out, quota +${r.quotaPts ?? "?"}, workspace \`${r.workspace}\``,
  ),
  "",
  "Medians over few runs are noisy — read them as a direction, not a verdict.",
  "",
].join("\n");
console.log(`\n${report}`);
const dir = path.join(
  process.env.OFFICE_WORKSPACE ?? path.join(ROOT, "workspace"),
  ".office",
  "ab",
);
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.md`);
fs.writeFileSync(file, report);
console.log(`saved: ${file}`);
