import { flagList, flagOn, flagStr, parseArgs } from "./args.ts";
import { connect, runGoal, type Session } from "./client.ts";
import { formatEvent, formatSummary } from "./events.ts";
import { DEFAULT_PORT, down, liveState, modelsLine, tail, up } from "./lifecycle.ts";

export interface IO {
  out(line: string): void;
  err(line: string): void;
}

const VALUE_FLAGS = new Set(["port", "workspace", "profile", "env", "timeout", "seconds", "n"]);

export const HELP = `office — drive the office from the command line

  office up [--port N] [--workspace DIR] [--profile local|claude-code|anthropic|openai] [--env K=V …]
        start the server in the background (a throwaway workspace unless --workspace)
  office down | status | logs [-n 40]

  office goal "text" [--timeout MIN] [--json] [--quiet] [--allow-approvals] [--approve-plan]
        send a goal and follow it to the end; exit 0 done · 1 failed · 2 timed out
  office watch [--seconds N]            stream what happens
  office pending                        what waits for you: approvals, plans, requests
  office requests                       everything the agents asked for
  office request <id> accept|decline|done [reply…]
  office approve <id> | deny <id>       an approval request
  office plan approve|reject <id> [feedback…]
  office undo <goalId>

Approvals are DENIED unless you pass --allow-approvals. Ids can be shortened to a
unique prefix. The port comes from --port, else the server \`up\` started, else
$OFFICE_PORT, else ${DEFAULT_PORT}.`;

/** The one id in `ids` that starts with `prefix`, or an error naming the problem. */
export function resolveId(ids: string[], prefix: string | undefined, what: string): string {
  if (!prefix) throw new Error(`which ${what}? (give its id)`);
  const hits = ids.filter((i) => i.startsWith(prefix));
  if (hits.length === 1) return hits[0];
  if (hits.length === 0) throw new Error(`no ${what} starting with "${prefix}"`);
  throw new Error(`"${prefix}" matches ${hits.length} ${what}s — type more of the id`);
}

function portFor(p: ReturnType<typeof parseArgs>): number {
  const given = flagStr(p, "port");
  if (given) return Number(given);
  return liveState()?.port ?? Number(process.env.OFFICE_PORT ?? DEFAULT_PORT);
}

async function withSession<T>(port: number, fn: (s: Session) => Promise<T>): Promise<T> {
  const s = await connect(port);
  try {
    return await fn(s);
  } finally {
    s.close();
  }
}

/** Run one command; returns the process exit code. */
export async function run(argv: string[], io: IO): Promise<number> {
  const p = parseArgs(argv, VALUE_FLAGS);
  const json = flagOn(p, "json");
  try {
    switch (p.cmd) {
      case "":
      case "help":
        io.out(HELP);
        return 0;

      case "up": {
        const env: Record<string, string> = {};
        for (const kv of flagList(p, "env")) {
          const i = kv.indexOf("=");
          if (i <= 0) throw new Error(`--env wants KEY=VALUE, got "${kv}"`);
          env[kv.slice(0, i)] = kv.slice(i + 1);
        }
        const profile = flagStr(p, "profile");
        if (profile) env.OFFICE_PROFILE = profile;
        const s = await up({
          port: flagStr(p, "port") ? Number(flagStr(p, "port")) : undefined,
          workspace: flagStr(p, "workspace"),
          env,
        });
        io.out(
          json
            ? JSON.stringify(s)
            : `office up: http://localhost:${s.port} (pid ${s.pid})\nworkspace: ${s.workspace}\nlog: ${s.log}\n${modelsLine(s.log) ?? "models: see the log"}\n(the server reads .env like \`pnpm start\`: pass --profile local to run on Ollama)`,
        );
        return 0;
      }
      case "down": {
        const stopped = await down();
        io.out(stopped ? "office stopped" : "no office was running");
        return 0;
      }
      case "status": {
        const s = liveState();
        if (!s) {
          io.out(json ? '{"running":false}' : "no office running (start one with `office up`)");
          return 1;
        }
        io.out(
          json
            ? JSON.stringify({ running: true, ...s })
            : `running: port ${s.port}, pid ${s.pid}, since ${s.startedAt}\nworkspace: ${s.workspace}\nlog: ${s.log}`,
        );
        return 0;
      }
      case "logs": {
        const s = liveState();
        if (!s) throw new Error("no office running");
        io.out(tail(s.log, Number(flagStr(p, "n") ?? 40)));
        return 0;
      }

      case "goal": {
        const text = p.args.join(" ").trim();
        if (!text) throw new Error('usage: office goal "what the office should do"');
        const timeoutMs = Math.max(0.1, Number(flagStr(p, "timeout") ?? 30)) * 60_000;
        return await withSession(portFor(p), async (s) => {
          const r = await runGoal(s, text, {
            timeoutMs,
            allowApprovals: flagOn(p, "allow-approvals"),
            approvePlan: flagOn(p, "approve-plan"),
            onLine: flagOn(p, "quiet") ? undefined : io.err,
          });
          io.out(
            json
              ? JSON.stringify({ ...r.summary, timedOut: r.timedOut })
              : formatSummary(r.summary),
          );
          if (r.timedOut) io.err("timed out — the goal may still be running (use `office watch`)");
          return r.timedOut ? 2 : r.summary.status === "done" ? 0 : 1;
        });
      }

      case "watch": {
        const seconds = Number(flagStr(p, "seconds") ?? 0);
        return await withSession(portFor(p), (s) => {
          for (const e of s.snapshot.slice(-15)) {
            const line = formatEvent(e);
            if (line) io.out(`  (earlier) ${line}`);
          }
          return new Promise<number>((resolve) => {
            const off = s.onEvent((e) => {
              const line = formatEvent(e);
              if (line) io.out(line);
            });
            if (seconds > 0)
              setTimeout(() => {
                off();
                resolve(0);
              }, seconds * 1000);
          });
        });
      }

      case "pending": {
        return await withSession(portFor(p), async (s) => {
          const out = {
            approvals: s.board.pendingApprovals(),
            plans: s.board.pendingPlans(),
            requests: s.board.openRequests().map((r) => ({
              id: r.id,
              from: r.from,
              by: r.by,
              kind: r.kind,
              title: r.title,
              why: r.why,
            })),
          };
          if (json) io.out(JSON.stringify(out));
          else {
            for (const a of out.approvals)
              io.out(
                `approval ${a.id.slice(0, 8)}: ${a.agent} → ${a.action} ${a.detail.slice(0, 100)}`,
              );
            for (const pl of out.plans)
              io.out(`plan ${pl.id.slice(0, 8)} (round ${pl.round}): ${pl.titles.join(" · ")}`);
            for (const r of out.requests)
              io.out(
                `request ${r.id.slice(0, 8)} [${r.kind}] ${r.by.join("+")}: ${r.title} — ${r.why}`,
              );
            if (!out.approvals.length && !out.plans.length && !out.requests.length)
              io.out("nothing waits for you");
          }
          return 0;
        });
      }

      case "requests": {
        return await withSession(portFor(p), async (s) => {
          const all = s.board.allRequests();
          if (json) io.out(JSON.stringify(all));
          else if (!all.length) io.out("no requests");
          else
            for (const r of all)
              io.out(
                `${r.id.slice(0, 8)} [${r.status}] ${r.kind} ${r.by.join("+")}: ${r.title}${r.answer ? ` → ${r.answer}` : ""}`,
              );
          return 0;
        });
      }

      case "request": {
        const status = p.args[1];
        if (status !== "accept" && status !== "decline" && status !== "done")
          throw new Error("usage: office request <id> accept|decline|done [reply…]");
        return await withSession(portFor(p), async (s) => {
          const id = resolveId(
            s.board.allRequests().map((r) => r.id),
            p.args[0],
            "request",
          );
          const answer = p.args.slice(2).join(" ").trim() || undefined;
          s.send({
            type: "request_decision",
            id,
            status: status === "accept" ? "accepted" : status === "decline" ? "declined" : "done",
            answer,
          });
          io.out(
            `request ${id.slice(0, 8)} ${{ accept: "accepted", decline: "declined", done: "marked done" }[status]}`,
          );
          await new Promise((r) => setTimeout(r, 200));
          return 0;
        });
      }

      case "approve":
      case "deny": {
        return await withSession(portFor(p), async (s) => {
          const id = resolveId(
            s.board.pendingApprovals().map((a) => a.id),
            p.args[0],
            "approval",
          );
          s.send({ type: "approval_decision", requestId: id, approved: p.cmd === "approve" });
          io.out(`${p.cmd === "approve" ? "approved" : "denied"} ${id.slice(0, 8)}`);
          await new Promise((r) => setTimeout(r, 200));
          return 0;
        });
      }

      case "plan": {
        const verb = p.args[0];
        if (verb !== "approve" && verb !== "reject")
          throw new Error("usage: office plan approve|reject <id> [feedback…]");
        return await withSession(portFor(p), async (s) => {
          const id = resolveId(
            s.board.pendingPlans().map((x) => x.id),
            p.args[1],
            "plan",
          );
          const feedback = p.args.slice(2).join(" ").trim() || undefined;
          s.send({ type: "plan_decision", requestId: id, approved: verb === "approve", feedback });
          io.out(`plan ${verb === "approve" ? "approved" : "sent back"}`);
          await new Promise((r) => setTimeout(r, 200));
          return 0;
        });
      }

      case "undo": {
        return await withSession(portFor(p), async (s) => {
          const goals = s.snapshot
            .filter((e) => e.type === "goal_update")
            .map((e) => (e as { goalId: string }).goalId);
          const id = resolveId([...new Set(goals)], p.args[0], "goal");
          s.send({ type: "undo_goal", goalId: id });
          io.out(`undo requested for ${id.slice(0, 8)}`);
          await new Promise((r) => setTimeout(r, 200));
          return 0;
        });
      }

      default:
        io.err(`unknown command "${p.cmd}"\n\n${HELP}`);
        return 3;
    }
  } catch (err) {
    io.err(`office: ${(err as Error).message}`);
    return 3;
  }
}
