import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { WebSocketServer } from "ws";
import { parseArgs, flagList, flagOn, flagStr } from "../src/cli/args.ts";
import { Board, formatEvent, formatSummary } from "../src/cli/events.ts";
import { connect, runGoal } from "../src/cli/client.ts";
import { alive, down, freePort, liveState, up } from "../src/cli/lifecycle.ts";
import { resolveId, run } from "../src/cli/main.ts";
import type { OfficeEvent } from "../src/shared/events.ts";
import { tmpDir } from "./helpers.ts";

const FAKE = path.join(import.meta.dirname, "fixtures", "fake-office-server.mjs");

test("parseArgs: command, positionals, switches, valued and repeated flags", () => {
  const p = parseArgs(
    ["goal", "make a page", "--json", "--timeout", "5", "--env", "A=1", "--env=B=2", "--n", "3"],
    new Set(["timeout", "env", "n"]),
  );
  assert.equal(p.cmd, "goal");
  assert.deepEqual(p.args, ["make a page"]);
  assert.equal(flagOn(p, "json"), true);
  assert.equal(flagStr(p, "timeout"), "5");
  assert.deepEqual(flagList(p, "env"), ["A=1", "B=2"]);
  assert.equal(flagOn(p, "quiet"), false);
});

test("resolveId: a unique prefix, or a clear error", () => {
  const ids = ["abc123", "abd456", "zzz"];
  assert.equal(resolveId(ids, "abc", "request"), "abc123");
  assert.equal(resolveId(ids, "z", "request"), "zzz");
  assert.throws(() => resolveId(ids, "ab", "request"), /matches 2/);
  assert.throws(() => resolveId(ids, "q", "request"), /no request starting/);
  assert.throws(() => resolveId(ids, undefined, "request"), /which request/);
});

const ev = (e: unknown) => e as OfficeEvent;

test("formatEvent: one line for the events that matter, none for the noise", () => {
  assert.match(
    formatEvent(
      ev({ type: "meeting", id: "m1", participants: ["qa", "dev"], topic: "review: x" }),
    )!,
    /meeting qa \+ dev/,
  );
  assert.match(
    formatEvent(
      ev({
        type: "request",
        id: "i",
        from: "bob",
        kind: "tool",
        title: "fetch",
        why: "docs",
        status: "open",
        by: ["bob"],
      }),
    )!,
    /request \[open\] bob \(tool\)/,
  );
  assert.equal(formatEvent(ev({ type: "log", level: "info", text: "x" })), null);
  assert.match(formatEvent(ev({ type: "log", level: "warn", text: "slow" }))!, /^warn: slow/);
  assert.equal(formatEvent(ev({ type: "agent_state", agent: "a", state: "working" })), null);
});

test("Board: what waits for a human, and the goal summary", () => {
  let t = 1000;
  const b = new Board(() => t);
  b.observe(
    ev({
      type: "approval_request",
      agent: "dev",
      requestId: "ap1",
      action: "run_shell",
      detail: "ls",
    }),
  );
  b.observe(
    ev({
      type: "plan_review",
      goalId: "g",
      requestId: "pl1",
      round: 1,
      tasks: [{ title: "T", assignee: "dev" }],
    }),
  );
  b.observe(
    ev({
      type: "request",
      id: "rq1",
      from: "dev",
      kind: "tool",
      title: "x",
      why: "y",
      status: "open",
      by: ["dev"],
    }),
  );
  assert.equal(b.pendingApprovals().length, 1);
  assert.equal(b.pendingPlans()[0].titles[0], "T");
  assert.equal(b.openRequests().length, 1);
  b.observe(ev({ type: "approval_resolved", requestId: "ap1", approved: false }));
  b.observe(ev({ type: "plan_resolved", requestId: "pl1", approved: true }));
  b.observe(
    ev({
      type: "request",
      id: "rq1",
      from: "dev",
      kind: "tool",
      title: "x",
      why: "y",
      status: "declined",
      by: ["dev"],
    }),
  );
  assert.equal(b.pendingApprovals().length + b.pendingPlans().length + b.openRequests().length, 0);

  b.reset();
  b.observe(ev({ type: "goal_update", goalId: "g1", text: "do it", status: "active" }));
  b.observe(ev({ type: "agent_registered", agent: "dev", role: "developer", desk: "hire_1" }));
  b.observe(
    ev({
      type: "task_update",
      taskId: "t1",
      title: "Build",
      assignee: "dev",
      status: "done",
      revisions: 1,
    }),
  );
  b.observe(ev({ type: "review", task: "Build", by: "qa", verdict: "changes" }));
  b.observe(ev({ type: "meeting", id: "m", participants: ["qa", "dev"], topic: "r" }));
  t = 4000;
  b.observe(
    ev({
      type: "goal_update",
      goalId: "g1",
      text: "do it",
      status: "done",
      usage: { inputTokens: 10, outputTokens: 5, ms: 1 },
    }),
  );
  const s = b.summary();
  assert.equal(s.status, "done");
  assert.equal(s.durationMs, 3000);
  assert.deepEqual(s.hires, ["dev"]);
  assert.equal(s.reviews.changes, 1);
  assert.equal(s.meetings, 1);
  assert.match(formatSummary(s), /goal done .* in 3s/);
  assert.match(formatSummary(s), /tokens: 10 in \/ 5 out/);
});

/** A stand-in office: replays a snapshot, answers a goal with a short life-cycle. */
async function fakeOffice(opts: { approval?: boolean; hang?: boolean } = {}) {
  const decisions: unknown[] = [];
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  wss.on("connection", (ws) => {
    ws.send(JSON.stringify({ type: "snapshot", events: [] }));
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === "approval_decision") decisions.push(m);
      if (m.type !== "command" || opts.hang) return;
      const send = (e: unknown) => ws.send(JSON.stringify(e));
      send({ type: "goal_update", goalId: "g1", text: m.text, status: "active" });
      if (opts.approval)
        send({
          type: "approval_request",
          agent: "dev",
          requestId: "ap1",
          action: "run_shell",
          detail: "rm -rf",
        });
      send({ type: "task_update", taskId: "t", title: "Work", assignee: "dev", status: "done" });
      send({
        type: "goal_update",
        goalId: "g1",
        text: m.text,
        status: "done",
        usage: { inputTokens: 7, outputTokens: 3, ms: 5 },
      });
    });
  });
  await new Promise((r) => wss.once("listening", r));
  const close = () => {
    for (const c of wss.clients) c.terminate();
    wss.close();
  };
  return { close, decisions, port: (wss.address() as { port: number }).port };
}

test("runGoal: follows a goal to its end and denies approvals unless told otherwise", async () => {
  const office = await fakeOffice({ approval: true });
  try {
    const s = await connect(office.port);
    const lines: string[] = [];
    const r = await runGoal(s, "  make it  ", { timeoutMs: 5000, onLine: (l) => lines.push(l) });
    assert.equal(r.timedOut, false);
    assert.equal(r.summary.status, "done");
    assert.equal(r.summary.text, "make it");
    assert.equal(r.summary.usage?.inputTokens, 7);
    assert.ok(lines.some((l) => /approval needed/.test(l)));
    assert.deepEqual(
      (office.decisions[0] as { approved: boolean }).approved,
      false,
      "denied by default",
    );
    s.close();

    const s2 = await connect(office.port);
    await runGoal(s2, "again", { timeoutMs: 5000, allowApprovals: true });
    assert.equal(
      (office.decisions[1] as { approved: boolean }).approved,
      true,
      "approved on request",
    );
    s2.close();
  } finally {
    office.close();
  }
});

test("runGoal: a goal that never ends times out with what it has", async () => {
  const office = await fakeOffice({ hang: true });
  try {
    const s = await connect(office.port);
    const r = await runGoal(s, "stuck", { timeoutMs: 200 });
    assert.equal(r.timedOut, true);
    s.close();
  } finally {
    office.close();
  }
});

test("connect: no server → a clear error, quickly", async () => {
  const port = await freePort(45000);
  await assert.rejects(connect(port, 1500), /cannot reach the office|no office answered/);
});

test("up / status / down: a background server, one at a time, and no stray kills", async () => {
  const dir = await tmpDir("cli");
  const stateFile = path.join(dir, "state.json");
  const base = {
    entry: FAKE,
    nodeArgs: [],
    stateFile,
    logFile: path.join(dir, "server.log"),
    workspace: path.join(dir, "ws"),
    readyTimeoutMs: 10_000,
  };
  const s = await up({ ...base, port: 45100 });
  try {
    assert.ok(s.port >= 45100);
    assert.equal(liveState(stateFile)?.pid, s.pid);
    assert.equal((await fetch(`http://127.0.0.1:${s.port}/`)).status, 200);
    await assert.rejects(up({ ...base, port: 45100 }), /already running/);
    assert.equal(await down({ stateFile }), true);
    assert.equal(alive(s.pid), false, "the server is gone");
    assert.equal(fs.existsSync(stateFile), false);
    assert.equal(await down({ stateFile }), false, "nothing left to stop");
  } finally {
    await down({ stateFile });
  }

  // a state file naming a live pid that is not our server must never be signalled
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      pid: process.pid,
      port: 1,
      workspace: "",
      log: "",
      startedAt: "",
      entry: "/no/such/entry.mjs",
    }),
  );
  assert.equal(liveState(stateFile), null);
  assert.equal(alive(process.pid), true);
  assert.equal(fs.existsSync(stateFile), false, "the stale file is cleaned up");
});

test("office command line: help, unknown commands, and an absent server", async () => {
  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
  assert.equal(await run(["help"], io), 0);
  assert.match(out.join("\n"), /office goal/);
  assert.equal(await run(["bogus"], io), 3);
  assert.match(err.join("\n"), /unknown command/);
  const port = await freePort(45200);
  assert.equal(await run(["pending", "--port", String(port)], io), 3);
  assert.match(err.join("\n"), /cannot reach|no office answered/);
});
