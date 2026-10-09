/**
 * A/B the review styles on one goal: `pnpm run ab -- --goal "…" [--runs 2]`.
 *
 * Runs the same goal with OFFICE_REVIEW_STYLE=peer and =senior, alternating,
 * each time in a fresh throwaway workspace (approvals auto-denied), and
 * compares the recaps: success, duration, tokens, Claude quota, reworks and
 * gate failures. Guard rails stop it early: a total 5h-quota budget for the
 * whole experiment, and a time / token cap per run.
 *
 *   --goal <text>       the goal (required)
 *   --runs <n>          runs per style (default 2)
 *   --styles a,b        default peer,senior
 *   --max-quota <pts>   stop once the 5h quota rose this many points (default 40)
 *   --max-minutes <n>   abort a run after this long (default 20)
 *   --max-tokens <n>    abort a run past this many tokens in+out (default 2000000)
 *
 * The report is printed and saved to <workspace>/.office/ab/<date>.md.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import type { GoalRecapEvent, OfficeEvent } from "../src/shared/events.ts";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}
const goal = arg("goal");
if (!goal) {
  console.error('usage: pnpm run ab -- --goal "<goal text>" [--runs 2] [--max-quota 40]');
  process.exit(1);
}
const runsPerStyle = Math.max(1, Number(arg("runs", "2")));
const styles = arg("styles", "peer,senior")!
  .split(",")
  .map((s) => s.trim());
const maxQuota = Number(arg("max-quota", "40"));
const maxMinutes = Number(arg("max-minutes", "20"));
const maxTokens = Number(arg("max-tokens", "2000000"));

interface RunResult {
  style: string;
  n: number;
  outcome: "done" | "failed" | "aborted";
  reason?: string;
  recap?: GoalRecapEvent;
  gateFails: number;
  quotaPts?: number;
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

async function runOnce(style: string, n: number): Promise<RunResult> {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), `office-ab-${style}-`));
  const port = await freePort();
  const result: RunResult = { style, n, outcome: "aborted", gateFails: 0, workspace };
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
        OFFICE_REVIEW_STYLE: style,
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
          ws.send(JSON.stringify({ type: "command", text: goal }));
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
  return result;
}

const median = (xs: number[]) => {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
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
  `A/B: ${styles.join(" vs ")} × ${runsPerStyle} on "${goal.slice(0, 80)}" · budget ${maxQuota} quota pts`,
);
outer: for (let n = 1; n <= runsPerStyle; n++) {
  for (const style of styles) {
    console.log(`${stamp()} ▶ ${style} #${n}`);
    let r: RunResult;
    try {
      r = await runOnce(style, n);
    } catch (err) {
      console.error(`${stamp()} ✗ ${style} #${n} could not run: ${(err as Error).message}`);
      break outer;
    }
    results.push(r);
    const t = r.recap?.totals;
    console.log(
      `${stamp()} ■ ${style} #${n}: ${r.outcome}${r.reason ? ` (${r.reason})` : ""} · ${mins(r.recap?.ms)} · ` +
        `${k(t?.inputTokens)} in / ${k(t?.outputTokens)} out · quota +${r.quotaPts ?? "?"} pts · ` +
        `reworks ${r.recap?.reviews.changesRequested ?? "?"} · gate fails ${r.gateFails}`,
    );
    if (quotaUsed() > maxQuota) {
      console.log(`${stamp()} quota budget spent (${quotaUsed()} pts) — stopping`);
      break outer;
    }
  }
}

// ---- report ----
const rows = styles.map((style) => {
  const rs = results.filter((r) => r.style === style);
  const recaps = rs.map((r) => r.recap).filter((r): r is GoalRecapEvent => !!r);
  return {
    style,
    runs: rs.length,
    done: rs.filter((r) => r.outcome === "done").length,
    ms: median(recaps.map((r) => r.ms)),
    inTok: median(recaps.map((r) => r.totals.inputTokens)),
    outTok: median(recaps.map((r) => r.totals.outputTokens)),
    quota: rs.reduce((n, r) => n + (r.quotaPts ?? 0), 0),
    reworks: median(recaps.map((r) => r.reviews.changesRequested)),
    gates: rs.reduce((n, r) => n + r.gateFails, 0),
  };
});
const report = [
  `# A/B review styles — ${new Date().toISOString().slice(0, 16).replace("T", " ")}`,
  "",
  `Goal: ${goal}`,
  "",
  "| style | runs | done | median time | median tokens in / out | quota (5h, total) | median sent back | gate failures |",
  "|---|--:|--:|--:|--:|--:|--:|--:|",
  ...rows.map(
    (r) =>
      `| ${r.style} | ${r.runs} | ${r.done} | ${mins(r.ms)} | ${k(r.inTok)} / ${k(r.outTok)} | +${r.quota} pts | ${r.reworks ?? "—"} | ${r.gates} |`,
  ),
  "",
  "## Runs",
  "",
  ...results.map(
    (r) =>
      `- **${r.style} #${r.n}** — ${r.outcome}${r.reason ? ` (${r.reason})` : ""}, ${mins(r.recap?.ms)}, ` +
      `${k(r.recap?.totals.inputTokens)} in / ${k(r.recap?.totals.outputTokens)} out, quota +${r.quotaPts ?? "?"}, ` +
      `workspace \`${r.workspace}\``,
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
