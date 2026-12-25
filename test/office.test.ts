import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { Office } from "../src/orchestrator/office.ts";
import { Memory, type EmbedFn } from "../src/orchestrator/memory.ts";
import { makeAssignTask } from "../src/tools/assign.ts";
import { makeReviewTool } from "../src/tools/review.ts";
import type { AgentLike } from "../src/agents/agent.ts";
import type { GoalUpdateEvent, TaskUpdateEvent, ThermalState } from "../src/shared/events.ts";
import type { Bus } from "../src/orchestrator/bus.ts";
import { config } from "../src/config.ts";
import { pastClockTick, recordingBus, tick, tmpDir, until } from "./helpers.ts";

interface PlanItem {
  to: string;
  title: string;
  reviewedBy?: string;
  skills?: string[];
  priority?: "low" | "normal" | "high";
  dependsOn?: string[];
}

/** Manager that enqueues its plan on planning/nudge turns, and gives a short
 *  reply on any other turn (check-in, review, question, …). */
function fakeManager(office: Office, plan: PlanItem[]): AgentLike {
  const isPlanning = (p: string) =>
    /A new goal has come in|assigned them nothing|no task is marked for review/.test(p);
  return {
    id: "carol",
    describe: () => "carol (manager)",
    async runTask(prompt) {
      if (isPlanning(prompt)) {
        for (const p of plan) {
          office.enqueue({
            title: p.title,
            details: "do it",
            assignee: p.to,
            reviewedBy: p.reviewedBy,
            skills: p.skills,
            priority: p.priority,
            dependsOn: p.dependsOn,
          });
        }
        return "planned";
      }
      return "status report";
    },
  };
}

function fakeWorker(id: string, log: string[]): AgentLike {
  return {
    id,
    describe: () => `${id} (worker)`,
    async runTask(task) {
      log.push(`${id}:${task.slice(0, 12)}`);
      return `${id} finished`;
    },
  };
}

/** Reviewer that reads a verdict script (last entry repeats). */
function fakeReviewer(office: Office, script: Array<"approve" | "changes">): AgentLike {
  let i = 0;
  return {
    id: "qa",
    describe: () => "qa (reviewer)",
    async runTask() {
      const v = script[Math.min(i, script.length - 1)];
      i++;
      office.recordReview(v, v === "changes" ? `fix round ${i}` : undefined);
      return "reviewed";
    },
  };
}

const taskStatuses = (events: unknown[]): string[] =>
  (events as TaskUpdateEvent[]).filter((e) => e.type === "task_update").map((e) => e.status);

const sysEvent = (
  over: { cpu?: number; memUsedMB?: number; load1?: number; thermal?: ThermalState } = {},
) => ({
  type: "system" as const,
  cpu: over.cpu ?? 5,
  cores: 10,
  load: [over.load1 ?? 1, 1, 1] as [number, number, number],
  memUsedMB: over.memUsedMB ?? 8_000,
  memTotalMB: 16_000,
  procRssMB: 50,
  swapUsedMB: 0,
  swapTotalMB: 4_000,
  tempC: null,
  thermal: over.thermal ?? "nominal",
  models: [],
  platform: "test",
  uptimeS: 1,
});

const statusesFor = (events: unknown[], text: string): string[] =>
  (events as GoalUpdateEvent[])
    .filter((e) => e.type === "goal_update" && e.text === text)
    .map((e) => e.status);

/** A hire factory that records what it built and registers like a real Agent. */
function fakeHiring(bus: Bus, built: Array<{ id: string; roleKey: string; desk: string }>) {
  return (opts: { id: string; roleKey: string; desk: string; focus?: string }) => {
    built.push({ id: opts.id, roleKey: opts.roleKey, desk: opts.desk });
    return {
      id: opts.id,
      describe: () => `${opts.id} (${opts.roleKey})`,
      register: () =>
        bus.emit({ type: "agent_registered", agent: opts.id, role: opts.roleKey, desk: opts.desk }),
      async runTask() {
        return `${opts.id} finished`;
      },
    };
  };
}

test("hire adds a worker with a hire desk; dismiss removes it", () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const built: Array<{ id: string; roleKey: string; desk: string }> = [];
  office.enableHiring(fakeHiring(bus, built));
  office.setTeam({ manager: fakeManager(office, []), workers: [] });

  const agent = office.hire("Dana!", "qa");
  assert.equal(agent.id, "dana"); // sanitised
  assert.ok(office.workerIds.includes("dana"));
  assert.match(built[0].desk, /^hire_\d$/);
  assert.ok(events.some((e) => e.type === "agent_registered" && e.agent === "dana"));

  office.dismiss("dana");
  assert.ok(!office.workerIds.includes("dana"));
  assert.ok(events.some((e) => e.type === "agent_dismissed" && e.agent === "dana"));
});

test("hires sit in the desk zone matching their role tier", () => {
  const { bus } = recordingBus();
  const office = new Office(bus, null, null);
  const built: Array<{ id: string; roleKey: string; desk: string }> = [];
  office.enableHiring(fakeHiring(bus, built));
  office.setTeam({ manager: fakeManager(office, []), workers: [] });

  office.hire("d1", "developer"); // heavy → build zone
  office.hire("a1", "analyst"); // light → plan zone
  office.hire("q1", "qa"); // heavy → build zone

  const desk = (id: string) => built.find((b) => b.id === id)!.desk;
  const BUILD = new Set(["hire_1", "hire_2", "hire_3"]);
  const PLAN = new Set(["hire_4", "hire_5", "hire_6"]);
  assert.ok(BUILD.has(desk("d1")), `developer in build zone, got ${desk("d1")}`);
  assert.ok(PLAN.has(desk("a1")), `analyst in plan zone, got ${desk("a1")}`);
  assert.ok(BUILD.has(desk("q1")), `qa in build zone, got ${desk("q1")}`);
  assert.notEqual(desk("d1"), desk("q1"), "two build-zone hires get different desks");
});

test("hire rejects duplicates, unknown-not-checked ids stack on free desks, respects the cap", () => {
  const { bus } = recordingBus();
  const office = new Office(bus, null, null);
  office.enableHiring(fakeHiring(bus, []));
  office.setTeam({ manager: fakeManager(office, []), workers: [] });

  office.hire("a", "qa");
  assert.throws(() => office.hire("a", "writer"), /already on the team/);
  assert.throws(() => office.hire("carol", "qa"), /already on the team/);

  // fill to the configured cap
  for (const id of ["b", "c", "d", "e", "f", "g"]) {
    try {
      office.hire(id, "qa");
    } catch {
      // once the cap is hit, the next hire must be a "hire limit" error
      assert.throws(() => office.hire("z", "qa"), /hire limit/);
      return;
    }
  }
  assert.fail("hire cap was never reached");
});

test("hiring needs a free desk: no two agents share one, and a dismissal frees it", () => {
  const { bus } = recordingBus();
  const office = new Office(bus, null, null);
  const built: Array<{ id: string; roleKey: string; desk: string }> = [];
  office.enableHiring(fakeHiring(bus, built));
  office.setTeam({ manager: fakeManager(office, []), workers: [] });
  const cap = config.maxHires;
  config.maxHires = 99; // the cap must not be what stops us here
  try {
    for (let i = 1; i <= 6; i++) office.hire(`w${i}`, i % 2 ? "qa" : "analyst");
    assert.equal(new Set(built.map((b) => b.desk)).size, 6, "six hires, six different desks");
    assert.throws(() => office.hire("w7", "qa"), /no free desk/);
    assert.ok(!office.workerIds.includes("w7"), "the failed hire left no trace");
    office.dismiss("w3");
    const again = office.hire("w7", "qa");
    assert.ok(again, "a dismissal frees its desk");
    assert.equal(
      new Set(
        built
          .slice(0, 6)
          .concat(built.slice(6))
          .map((b) => b.id),
      ).size,
      7,
    );
  } finally {
    config.maxHires = cap;
  }
});

test("dismiss refuses to remove a seed team member", () => {
  const { bus } = recordingBus();
  const office = new Office(bus, null, null);
  const seenLog: string[] = [];
  office.enableHiring(fakeHiring(bus, []));
  office.setTeam({ manager: fakeManager(office, []), workers: [fakeWorker("bob", seenLog)] });
  assert.throws(() => office.dismiss("bob"), /was not a hire/);
});

test("hire_team staffs the template's specialist roles", async () => {
  const { makeHireTeam } = await import("../src/tools/hiring.ts");
  const { bus } = recordingBus();
  const office = new Office(bus, null, null);
  const built: Array<{ id: string; roleKey: string; desk: string }> = [];
  office.enableHiring(fakeHiring(bus, built));
  office.setTeam({ manager: fakeManager(office, []), workers: [] });

  const out = await makeHireTeam(office).run({ template: "web" }, {} as never);
  assert.match(out, /developer/);
  assert.match(out, /qa/);
  assert.deepEqual(built.map((b) => b.roleKey).sort(), ["analyst", "designer", "developer", "qa"]);

  const bad = await makeHireTeam(office).run({ template: "nope" }, {} as never);
  assert.match(bad, /unknown template/);
});

test("goals run one at a time; a goal submitted while busy is queued, not dropped", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const workerLog: string[] = [];
  office.setTeam({
    manager: fakeManager(office, [{ to: "bob", title: "task-a" }]),
    workers: [fakeWorker("bob", workerLog)],
  });

  office.submitGoal("goal one");
  office.submitGoal("goal two");
  await tick();

  assert.deepEqual(statusesFor(events, "goal one"), ["queued", "active", "done"]);
  assert.deepEqual(statusesFor(events, "goal two"), ["queued", "active", "done"]);
  assert.equal(workerLog.length, 2, "both goals ran their worker");

  const updates = events.filter((e) => e.type === "goal_update") as GoalUpdateEvent[];
  const oneDone = updates.findIndex((e) => e.text === "goal one" && e.status === "done");
  const twoActive = updates.findIndex((e) => e.text === "goal two" && e.status === "active");
  assert.ok(oneDone < twoActive, "goal two only started after goal one finished");
});

test("tasks are dispatched to the assigned worker", async () => {
  const { bus } = recordingBus();
  const office = new Office(bus, null, null);
  const aliceLog: string[] = [];
  const bobLog: string[] = [];
  office.setTeam({
    manager: fakeManager(office, [
      { to: "alice", title: "research" },
      { to: "bob", title: "implement" },
    ]),
    workers: [fakeWorker("alice", aliceLog), fakeWorker("bob", bobLog)],
  });

  office.submitGoal("ship it");
  await tick();

  assert.equal(aliceLog.length, 1);
  assert.equal(bobLog.length, 1);
});

test("tasks run high-priority first, respecting dependsOn", async () => {
  const { bus } = recordingBus();
  const office = new Office(bus, null, null);
  const order: string[] = [];
  const prompts: string[] = [];
  const bob: AgentLike = {
    id: "bob",
    describe: () => "bob",
    async runTask(prompt) {
      // workerPrompt starts with "Task from your manager: <title>"
      const m = prompt.match(/Task from your manager:\s*(.+)/);
      order.push((m?.[1] ?? prompt).trim());
      prompts.push(prompt);
      return "done";
    },
  };
  office.setTeam({
    manager: fakeManager(office, [
      { to: "bob", title: "spec" },
      { to: "bob", title: "build", priority: "high", dependsOn: ["spec"] },
      { to: "bob", title: "polish", priority: "low" },
      { to: "bob", title: "urgent", priority: "high" },
    ]),
    workers: [bob],
  });

  office.submitGoal("ship the widget");
  await tick(150);

  assert.deepEqual(order, ["urgent", "spec", "build", "polish"]);
  for (const p of prompts) assert.match(p, /OVERALL GOAL[^\n]*: ship the widget/);
});

test("an unmet dependency does not stall the goal", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const ran: string[] = [];
  office.setTeam({
    manager: fakeManager(office, [{ to: "bob", title: "orphan", dependsOn: ["ghost"] }]),
    workers: [fakeWorker("bob", ran)],
  });

  office.submitGoal("g");
  await tick(120);

  assert.equal(ran.length, 1, "the task still ran");
  assert.ok(events.some((e) => e.type === "log" && /unmet dependencies \(ghost\)/.test(e.text)));
  assert.equal(statusesFor(events, "g").at(-1), "done");
});

test("a task whose dependency failed is skipped, transitively, without a model turn", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const prompts: string[] = [];
  const bob: AgentLike = {
    id: "bob",
    describe: () => "bob (worker)",
    async runTask(prompt) {
      prompts.push(prompt);
      if (/Task from your manager:\s*spec/.test(prompt)) throw new Error("boom");
      return "done";
    },
  };
  office.setTeam({
    manager: fakeManager(office, [
      { to: "bob", title: "spec" },
      { to: "bob", title: "build", dependsOn: ["spec"] },
      { to: "bob", title: "docs", dependsOn: ["build"] },
      { to: "bob", title: "logo" },
    ]),
    workers: [bob],
  });

  office.submitGoal("g");
  await until(() => statusesFor(events, "g").at(-1) === "failed");

  assert.ok(!prompts.some((p) => /Task from your manager:\s*(build|docs)/.test(p)));
  assert.ok(
    prompts.some((p) => /Task from your manager:\s*logo/.test(p)),
    "independent work runs",
  );
  const final = (events as TaskUpdateEvent[])
    .filter((e) => e.type === "task_update")
    .reduce<Record<string, TaskUpdateEvent>>((acc, e) => ((acc[e.title] = e), acc), {});
  assert.equal(final.build.status, "failed");
  assert.match(final.build.result ?? "", /skipped: depends on "spec"/);
  assert.match(final.docs.result ?? "", /skipped: depends on "build"/);
  assert.equal(final.logo.status, "done");
  assert.ok(!events.some((e) => e.type === "log" && /running it anyway/.test(e.text)));
});

test("no-op gate: a writing role that changed no file is sent back, then passes once it writes", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const prompts: string[] = [];
  const dev: AgentLike = {
    id: "bob",
    describe: () => "bob (developer)",
    async runTask(prompt, ws) {
      prompts.push(prompt);
      if (prompts.length === 1) return "I would create index.html with a heading."; // prose only
      await pastClockTick();
      fs.writeFileSync(path.join(ws!, "index.html"), "<h1>hi</h1>");
      return "wrote index.html";
    },
  };
  office.setTeam({
    manager: fakeManager(office, [{ to: "bob", title: "build the page" }]),
    workers: [dev],
  });

  const prevWs = config.workspace;
  config.workspace = await tmpDir("noop");
  try {
    office.submitGoal("noop goal");
    await until(() => statusesFor(events, "noop goal").at(-1) === "done");
  } finally {
    fs.rmSync(config.workspace, { recursive: true, force: true });
    config.workspace = prevWs;
  }

  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /You created or changed no file/);
});

test("no-op gate: a writing role that never writes fails the task past maxRevisions", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  let runs = 0;
  const dev: AgentLike = {
    id: "bob",
    describe: () => "bob (developer)",
    async runTask() {
      runs++;
      return "Here is my plan for the page.";
    },
  };
  office.setTeam({
    manager: fakeManager(office, [{ to: "bob", title: "build the page" }]),
    workers: [dev],
  });

  const prevWs = config.workspace;
  config.workspace = await tmpDir("noop-fail");
  try {
    office.submitGoal("empty goal");
    await until(() => statusesFor(events, "empty goal").at(-1) === "failed");
  } finally {
    fs.rmSync(config.workspace, { recursive: true, force: true });
    config.workspace = prevWs;
  }

  assert.equal(runs, 1 + config.maxRevisions);
  const last = (events as TaskUpdateEvent[]).filter((e) => e.type === "task_update").at(-1);
  assert.equal(last?.status, "failed");
  assert.match(last?.result ?? "", /created or changed no file/);
});

test("a goal that throws mid-plan sends its hires home and closes the planning window", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  let first = true;
  office.enableHiring(fakeHiring(bus, []));
  office.setTeam({
    manager: {
      id: "carol",
      describe: () => "carol (manager)",
      async runTask() {
        if (!first) return "ok";
        first = false;
        office.hire("dana", "developer");
        throw new Error("provider down");
      },
    },
    workers: [],
  });

  office.submitGoal("doomed");
  await until(() => statusesFor(events, "doomed").at(-1) === "failed");

  assert.ok(events.some((e) => e.type === "agent_dismissed" && e.agent === "dana"));
  assert.ok(!office.workerIds.includes("dana"));
  office.enqueue({ title: "late", details: "d", assignee: "bob" });
  assert.ok(
    events.some((e) => e.type === "log" && /planning for this goal is closed/.test(e.text)),
  );
});

test("assign_task pins a board card and holds no hand-off conversation", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  office.setTeam({ manager: fakeManager(office, []), workers: [fakeWorker("bob", [])] });

  const tool = makeAssignTask(office);
  const out = await tool.run({ to: "bob", title: "build the thing", details: "do it well" }, {
    agent: "carol",
    bus,
  } as never);

  assert.match(out as string, /assigned "build the thing" to bob/);
  const board = events.filter((e) => e.type === "board") as Array<{
    phase: string;
    by: string;
    task: string;
  }>;
  assert.deepEqual(board, [
    { type: "board", phase: "post", by: "carol", task: "build the thing" },
  ] as never);
  assert.ok(!events.some((e) => e.type === "meeting"), "no meeting is staged");
  assert.ok(!events.some((e) => e.type === "agent_message"), "no hand-off message");
});

test("a worker claims a board card, then moves it to done", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  office.setTeam({
    manager: fakeManager(office, [{ to: "bob", title: "ship" }]),
    workers: [fakeWorker("bob", [])],
  });

  office.submitGoal("g");
  await tick(120);

  const phases = (events.filter((e) => e.type === "board") as Array<{ phase: string; by: string }>)
    .filter((e) => e.by === "bob")
    .map((e) => e.phase);
  assert.deepEqual(phases, ["claim", "done"]);
});

test("the smoke gate sends a broken page back, then fails the task past maxRevisions", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const dir = `demo-smoke-${Date.now()}`;
  const file = path.join(config.workspace, "projects", dir, "index.html");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let attempts = 0;
  const dev: AgentLike = {
    id: "bob",
    describe: () => "bob (worker)",
    async runTask() {
      attempts++;
      await pastClockTick();
      fs.writeFileSync(
        file,
        `<!doctype html><body><script>window.onload=()=>missingVar.doThing();</script></body>`,
      );
      return "wrote the page";
    },
  };
  office.setTeam({
    manager: fakeManager(office, [{ to: "bob", title: "build the page" }]),
    workers: [dev],
  });

  try {
    office.submitGoal("smoke goal");
    // each attempt runs the smoke child and, where Chrome exists, the layout gate:
    // seconds per attempt on a CI runner
    await until(
      () =>
        (events as TaskUpdateEvent[]).some(
          (e) => e.type === "task_update" && e.title === "build the page" && e.status === "failed",
        ),
      30_000,
    );

    assert.equal(attempts, config.maxRevisions + 1, "one initial run + maxRevisions reworks");
    const statuses = (events as TaskUpdateEvent[])
      .filter((e) => e.type === "task_update" && e.title === "build the page")
      .map((e) => e.status);
    assert.equal(statuses.at(-1), "failed");
    assert.ok(
      events.some((e) => e.type === "review" && e.by === "smoke" && e.verdict === "changes"),
    );
    assert.deepEqual(statusesFor(events, "smoke goal").at(-1), "failed");
  } finally {
    fs.rmSync(path.join(config.workspace, "projects", dir), { recursive: true, force: true });
  }
});

test("the lint gate sends unparseable JS back, then fails the task past maxRevisions", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const dir = `demo-lint-${Date.now()}`;
  const file = path.join(config.workspace, "projects", dir, "game.js");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let attempts = 0;
  const dev: AgentLike = {
    id: "bob",
    describe: () => "bob (worker)",
    async runTask() {
      attempts++;
      await pastClockTick();
      fs.writeFileSync(file, "function loop( {\n  requestAnimationFrame(loop)\n}\nloop()\n");
      return "wrote the script";
    },
  };
  office.setTeam({
    manager: fakeManager(office, [{ to: "bob", title: "build the game" }]),
    workers: [dev],
  });

  try {
    office.submitGoal("lint goal");
    await until(
      () =>
        (events as TaskUpdateEvent[]).some(
          (e) => e.type === "task_update" && e.status === "failed",
        ),
      30_000,
    );

    assert.equal(attempts, config.maxRevisions + 1, "one initial run + maxRevisions reworks");
    assert.ok(
      events.some((e) => e.type === "review" && e.by === "lint" && e.verdict === "changes"),
    );
    assert.deepEqual(statusesFor(events, "lint goal").at(-1), "failed");
  } finally {
    fs.rmSync(path.join(config.workspace, "projects", dir), { recursive: true, force: true });
  }
});

/* ---------- plan approval gate (#9) ---------- */

/** Manager that counts its planning turns and enqueues `plan` on each. */
function countingManager(office: Office, plan: PlanItem[], planCalls: { n: number }): AgentLike {
  return {
    id: "carol",
    describe: () => "carol (manager)",
    async runTask(prompt) {
      if (/A new goal has come in/.test(prompt)) {
        planCalls.n++;
        for (const p of plan) office.enqueue({ title: p.title, details: "d", assignee: p.to });
        return "planned";
      }
      return "report";
    },
  };
}

const planReviews = (events: unknown[]) =>
  events.filter((e) => (e as { type: string }).type === "plan_review") as Array<{
    requestId: string;
    round: number;
    tasks: unknown[];
  }>;

test("plan approval off (default) → no plan_review, goal runs straight through", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const log: string[] = [];
  office.setTeam({
    manager: fakeManager(office, [{ to: "bob", title: "t" }]),
    workers: [fakeWorker("bob", log)],
  });
  office.submitGoal("g");
  await tick(120);
  assert.equal(planReviews(events).length, 0);
  assert.equal(log.length, 1, "the task ran");
  assert.equal(statusesFor(events, "g").at(-1), "done");
});

test("plan approval: approve lets the plan run unchanged", async () => {
  const prev = config.planApproval;
  config.planApproval = "ask";
  try {
    const { bus, events } = recordingBus();
    const office = new Office(bus, null, null);
    const log: string[] = [];
    office.setTeam({
      manager: fakeManager(office, [{ to: "bob", title: "t" }]),
      workers: [fakeWorker("bob", log)],
    });
    office.submitGoal("g");
    await tick(80);

    const [pr] = planReviews(events);
    assert.ok(pr, "a plan_review was emitted");
    assert.equal(pr.tasks.length, 1);
    assert.equal(log.length, 0, "nothing ran before approval");

    office.resolvePlan(pr.requestId, true);
    await tick(80);

    assert.equal(log.length, 1, "the task ran after approval");
    assert.equal(statusesFor(events, "g").at(-1), "done");
    assert.ok(events.some((e) => e.type === "plan_resolved" && e.approved === true));
  } finally {
    config.planApproval = prev;
  }
});

test("plan approval: a rejection with feedback triggers one re-plan, then runs", async () => {
  const prev = config.planApproval;
  config.planApproval = "ask";
  try {
    const { bus, events } = recordingBus();
    const office = new Office(bus, null, null);
    const planCalls = { n: 0 };
    const log: string[] = [];
    office.setTeam({
      manager: countingManager(office, [{ to: "bob", title: "t" }], planCalls),
      workers: [fakeWorker("bob", log)],
    });
    office.submitGoal("g");
    await tick(80);

    const pr1 = planReviews(events).find((p) => p.round === 1)!;
    office.resolvePlan(pr1.requestId, false, "split it in two");
    await tick(80);

    const pr2 = planReviews(events).find((p) => p.round === 2);
    assert.ok(pr2, "a round-2 plan_review was emitted");
    assert.equal(planCalls.n, 2, "the manager re-planned once");
    assert.ok(
      events.some((e) => e.type === "log" && /re-planning the goal: split it in two/.test(e.text)),
    );

    office.resolvePlan(pr2.requestId, true);
    await tick(80);
    assert.equal(log.length, 1);
    assert.equal(statusesFor(events, "g").at(-1), "done");
  } finally {
    config.planApproval = prev;
  }
});

test("plan approval: past max rounds it proceeds with the last plan", async () => {
  const prevA = config.planApproval;
  const prevR = config.planApprovalMaxRounds;
  config.planApproval = "ask";
  config.planApprovalMaxRounds = 2;
  try {
    const { bus, events } = recordingBus();
    const office = new Office(bus, null, null);
    const log: string[] = [];
    office.setTeam({
      manager: fakeManager(office, [{ to: "bob", title: "t" }]),
      workers: [fakeWorker("bob", log)],
    });
    office.submitGoal("g");
    await tick(80);

    office.resolvePlan(planReviews(events).find((p) => p.round === 1)!.requestId, false, "no");
    await tick(80);
    office.resolvePlan(
      planReviews(events).find((p) => p.round === 2)!.requestId,
      false,
      "still no",
    );
    await tick(80);

    assert.equal(planReviews(events).length, 2, "no round-3 review");
    assert.ok(
      events.some((e) => e.type === "log" && /proceeding with the current plan/.test(e.text)),
    );
    assert.equal(log.length, 1, "the goal still ran");
    assert.equal(statusesFor(events, "g").at(-1), "done");
  } finally {
    config.planApproval = prevA;
    config.planApprovalMaxRounds = prevR;
  }
});

test("plan approval: an unanswered review times out and proceeds", async () => {
  const prevA = config.planApproval;
  const prevT = config.planApprovalTimeout;
  config.planApproval = "ask";
  config.planApprovalTimeout = 0.1;
  try {
    const { bus, events } = recordingBus();
    const office = new Office(bus, null, null);
    const log: string[] = [];
    office.setTeam({
      manager: fakeManager(office, [{ to: "bob", title: "t" }]),
      workers: [fakeWorker("bob", log)],
    });
    office.submitGoal("g");
    await tick(300);

    assert.ok(events.some((e) => e.type === "log" && /plan approval timed out/.test(e.text)));
    assert.ok(events.some((e) => e.type === "plan_resolved" && e.approved === true));
    assert.equal(log.length, 1);
    assert.equal(statusesFor(events, "g").at(-1), "done");
  } finally {
    config.planApproval = prevA;
    config.planApprovalTimeout = prevT;
  }
});

test("plan approval: a per-goal opt-in gates just that goal", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const log: string[] = [];
  office.setTeam({
    manager: fakeManager(office, [{ to: "bob", title: "t" }]),
    workers: [fakeWorker("bob", log)],
  });
  office.submitGoal("gated", { planApproval: true });
  await tick(80);
  const [pr] = planReviews(events);
  assert.ok(pr, "opt-in produced a plan_review even with the global default off");
  office.resolvePlan(pr.requestId, true);
  await tick(80);
  assert.equal(statusesFor(events, "gated").at(-1), "done");
});

test("a plan with no tasks fails the goal without invoking any worker", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const workerLog: string[] = [];
  office.setTeam({
    manager: fakeManager(office, []),
    workers: [fakeWorker("bob", workerLog)],
  });

  office.submitGoal("vague goal");
  await tick();

  assert.equal(workerLog.length, 0);
  assert.ok(
    events.some((e) => e.type === "log" && /assigned no tasks/.test(e.text)),
    "logs that nothing was assigned",
  );
  assert.deepEqual(statusesFor(events, "vague goal"), ["queued", "active", "failed"]);
});

test("a task that throws fails the goal but lets the other tasks run", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const aliceLog: string[] = [];
  const badBob: AgentLike = {
    id: "bob",
    describe: () => "bob (worker)",
    async runTask() {
      throw new Error("boom");
    },
  };
  office.setTeam({
    manager: fakeManager(office, [
      { to: "bob", title: "will fail" },
      { to: "alice", title: "will pass" },
    ]),
    workers: [badBob, fakeWorker("alice", aliceLog)],
  });

  office.submitGoal("mixed goal");
  await tick();

  assert.equal(aliceLog.length, 1, "alice still ran after bob failed");
  const taskStatuses = (events as TaskUpdateEvent[])
    .filter((e) => e.type === "task_update")
    .reduce<Record<string, string>>((acc, e) => ((acc[e.title] = e.status), acc), {});
  assert.equal(taskStatuses["will fail"], "failed");
  assert.equal(taskStatuses["will pass"], "done");
  assert.deepEqual(statusesFor(events, "mixed goal"), ["queued", "active", "failed"]);
});

test("task retry: a worker that throws once then succeeds is retried with a diagnosis prompt", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  let n = 0;
  const prompts: string[] = [];
  const flaky: AgentLike = {
    id: "bob",
    describe: () => "bob",
    async runTask(p) {
      prompts.push(p);
      if (++n === 1) throw new Error("ReferenceError: score is not defined");
      return "fixed it";
    },
  };
  office.setTeam({
    manager: fakeManager(office, [{ to: "bob", title: "build it" }]),
    workers: [flaky],
  });

  office.submitGoal("g");
  await tick(120);

  assert.equal(n, 2, "ran again after the throw");
  assert.match(prompts[1], /\[RETRY\][\s\S]*DIAGNOSE/);
  assert.match(prompts[1], /score is not defined/);
  assert.ok(
    events.some((e) => e.type === "log" && /errored \(attempt 1\) — retrying/.test(e.text)),
  );
  assert.equal(statusesFor(events, "g").at(-1), "done");
});

test("task retry: the same error twice stops immediately as a permanent blocker", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  let n = 0;
  const stuck: AgentLike = {
    id: "bob",
    describe: () => "bob",
    async runTask() {
      n++;
      throw new Error("step limit (12) reached without completing the task");
    },
  };
  office.setTeam({
    manager: fakeManager(office, [{ to: "bob", title: "t" }]),
    workers: [stuck],
  });

  office.submitGoal("g");
  await tick(120);

  assert.equal(n, 2, "one retry, then the repeat is caught");
  assert.ok(events.some((e) => e.type === "log" && /same error twice/.test(e.text)));
  assert.equal(statusesFor(events, "g").at(-1), "failed");
});

test("task retry: a permanent error (auth) is not retried at all", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  let n = 0;
  const noauth: AgentLike = {
    id: "bob",
    describe: () => "bob",
    async runTask() {
      n++;
      throw new Error('cloud 401: {"error":{"message":"invalid api key"}}');
    },
  };
  office.setTeam({
    manager: fakeManager(office, [{ to: "bob", title: "t" }]),
    workers: [noauth],
  });

  office.submitGoal("g");
  await tick(120);

  assert.equal(n, 1, "no retry on a permanent error");
  assert.ok(events.some((e) => e.type === "log" && /permanent error, not retrying/.test(e.text)));
  assert.equal(statusesFor(events, "g").at(-1), "failed");
});

test("task retry: OFFICE_TASK_RETRIES=0 disables the retry", async () => {
  const prev = config.taskRetries;
  config.taskRetries = 0;
  try {
    const { bus, events } = recordingBus();
    const office = new Office(bus, null, null);
    let n = 0;
    const bad: AgentLike = {
      id: "bob",
      describe: () => "bob",
      async runTask() {
        n++;
        throw new Error("some fresh error");
      },
    };
    office.setTeam({
      manager: fakeManager(office, [{ to: "bob", title: "t" }]),
      workers: [bad],
    });
    office.submitGoal("g");
    await tick(120);
    assert.equal(n, 1);
    assert.equal(statusesFor(events, "g").at(-1), "failed");
  } finally {
    config.taskRetries = prev;
  }
});

test("review loop: reviewer requests changes once, then approves — worker runs twice", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const bobLog: string[] = [];
  office.setTeam({
    manager: fakeManager(office, [{ to: "bob", title: "build it", reviewedBy: "qa" }]),
    workers: [fakeWorker("bob", bobLog), fakeReviewer(office, ["changes", "approve"])],
  });

  office.submitGoal("g");
  await tick(150);

  assert.equal(bobLog.length, 2, "one rework");
  const reviews = events.filter((e) => e.type === "review") as Array<{ verdict: string }>;
  assert.deepEqual(
    reviews.map((r) => r.verdict),
    ["changes", "approve"],
  );
  const st = taskStatuses(events);
  assert.ok(st.includes("reviewing") && st.includes("revision"));
  assert.equal(st.at(-1), "done");
});

test("review loop: a reviewer that keeps rejecting is capped at maxRevisions", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const bobLog: string[] = [];
  office.setTeam({
    manager: fakeManager(office, [{ to: "bob", title: "build", reviewedBy: "qa" }]),
    workers: [fakeWorker("bob", bobLog), fakeReviewer(office, ["changes"])],
  });

  office.submitGoal("g");
  await tick(200);

  assert.equal(bobLog.length, 1 + config.maxRevisions, "first attempt + capped reworks");
  assert.equal(taskStatuses(events).at(-1), "done", "accepted after the cap");
  // the last version shipped unreviewed — that is said, not hidden
  assert.ok(events.some((e) => e.type === "log" && /accepted without a final review/.test(e.text)));
  const last = (events as TaskUpdateEvent[]).filter((e) => e.type === "task_update").at(-1);
  assert.match(last?.result ?? "", /accepted without a final review after 2 revision/);
});

test("review loop: approve with suggestions passes the task, records the note, no rework", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const bobLog: string[] = [];
  const reviewer: AgentLike = {
    id: "qa",
    describe: () => "qa",
    async runTask() {
      office.recordReview("approve", undefined, "1. rename foo to bar for clarity");
      return "looks good";
    },
  };
  office.setTeam({
    manager: fakeManager(office, [{ to: "bob", title: "build", reviewedBy: "qa" }]),
    workers: [fakeWorker("bob", bobLog), reviewer],
  });

  office.submitGoal("g");
  await tick(150);

  assert.equal(bobLog.length, 1, "no rework");
  const review = events.find((e) => e.type === "review") as
    | { verdict: string; suggestions?: string }
    | undefined;
  assert.equal(review?.verdict, "approve");
  assert.match(review?.suggestions ?? "", /rename foo to bar/);
  assert.ok(events.some((e) => e.type === "log" && /non-blocking suggestions/.test(e.text)));
  assert.equal(taskStatuses(events).at(-1), "done");
});

test("review loop: a reviewer that never submits a verdict counts as approve", async () => {
  const { bus } = recordingBus();
  const office = new Office(bus, null, null);
  const bobLog: string[] = [];
  const silent: AgentLike = {
    id: "qa",
    describe: () => "qa",
    async runTask() {
      return "…";
    },
  };
  office.setTeam({
    manager: fakeManager(office, [{ to: "bob", title: "x", reviewedBy: "qa" }]),
    workers: [fakeWorker("bob", bobLog), silent],
  });

  office.submitGoal("g");
  await tick(120);
  assert.equal(bobLog.length, 1);
});

test("re-assigning the same (assignee, title) updates the task instead of duplicating it", async () => {
  const { bus } = recordingBus();
  const office = new Office(bus, null, null);
  const seen: string[] = [];
  office.setTeam({
    manager: {
      id: "carol",
      describe: () => "carol",
      async runTask(p) {
        if (/A new goal has come in/.test(p)) {
          const a = office.enqueue({ title: "T", details: "v1", assignee: "bob" });
          const b = office.enqueue({
            title: "T",
            details: "v2",
            assignee: "bob",
            reviewedBy: "qa",
          });
          seen.push(a.id === b.id ? "same" : "diff", b.details, b.reviewedBy ?? "-");
          return "planned";
        }
        return "ok";
      },
    },
    workers: [fakeWorker("bob", [])],
  });

  office.submitGoal("g");
  await tick(100);
  assert.deepEqual(seen, ["same", "v2", "qa"]);
});

test("assign_task is ignored once the planning window is closed", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  office.setTeam({
    manager: {
      id: "carol",
      describe: () => "carol",
      async runTask(p) {
        if (/A new goal has come in/.test(p)) {
          office.enqueue({ title: "real", details: "d", assignee: "bob" });
          return "planned";
        }
        // a later turn tries to sneak in another task
        office.enqueue({ title: "sneaky", details: "d", assignee: "bob" });
        return "ok";
      },
    },
    workers: [fakeWorker("bob", [])],
  });

  // a check-in is a later manager turn that could try to sneak a task in
  const prev = config.checkIns;
  config.checkIns = true;
  try {
    office.submitGoal("g");
    await tick(120);
  } finally {
    config.checkIns = prev;
  }

  const titles = (events as TaskUpdateEvent[])
    .filter((e) => e.type === "task_update")
    .map((e) => e.title);
  assert.ok(titles.includes("real"));
  assert.ok(!titles.includes("sneaky"));
  assert.ok(
    events.some((e) => e.type === "log" && /planning for this goal is closed/.test(e.text)),
  );
});

test("review nudge: manager is prompted when a hire exists but no task is reviewed", async () => {
  const { bus } = recordingBus();
  const office = new Office(bus, null, null);
  const bobLog: string[] = [];
  const prompts: string[] = [];
  let planned = false;
  const mgr: AgentLike = {
    id: "carol",
    describe: () => "carol",
    async runTask(p) {
      prompts.push(p);
      if (!planned) {
        planned = true;
        office.hire("qa", "qa");
        office.enqueue({ title: "build", details: "d", assignee: "bob" });
        return "planned";
      }
      if (/no task is marked for review/.test(p)) {
        office.enqueue({ title: "build", details: "d", assignee: "bob", reviewedBy: "qa" });
        return "added review";
      }
      return "report";
    },
  };
  office.enableHiring(fakeHiring(bus, []));
  office.setTeam({ manager: mgr, workers: [fakeWorker("bob", bobLog)] });

  office.submitGoal("g");
  await tick(150);

  assert.ok(
    prompts.some((p) => /no task is marked for review/.test(p)),
    "review nudge fired",
  );
});

test("review loop: reviewedBy equal to the assignee is ignored", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const bobLog: string[] = [];
  office.setTeam({
    manager: fakeManager(office, [{ to: "bob", title: "y", reviewedBy: "bob" }]),
    workers: [fakeWorker("bob", bobLog)],
  });

  office.submitGoal("g");
  await tick(100);
  assert.equal(bobLog.length, 1);
  assert.ok(!events.some((e) => e.type === "review"));
});

test("load adapt: a task pauses while the machine is pegged, resumes when it recovers", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const bobLog: string[] = [];
  office.setTeam({
    manager: fakeManager(office, [{ to: "bob", title: "t" }]),
    workers: [fakeWorker("bob", bobLog)],
  });

  bus.emit(sysEvent({ cpu: 99 })); // machine pegged
  office.submitGoal("g");
  await tick(40);

  assert.ok(
    events.some((e) => e.type === "cooldown" && e.active && /CPU/.test(e.reason)),
    "went on cooldown",
  );
  assert.equal(bobLog.length, 0, "worker has not started");

  bus.emit(sysEvent({ cpu: 5 })); // machine recovers
  await tick(40);

  const cooldowns = events.filter((e) => e.type === "cooldown") as Array<{
    active: boolean;
    keep: string[];
  }>;
  assert.deepEqual(
    cooldowns.map((c) => c.active),
    [true, false],
  );
  assert.deepEqual([...cooldowns[0].keep].sort(), ["bob", "carol"]);
  assert.equal(bobLog.length, 1, "worker ran after recovery");
});

test("a task's tagged skills are folded into the worker's prompt", async () => {
  const { bus } = recordingBus();
  const fakeSkills = {
    all: [
      { name: "x", description: "d", roles: [], keywords: [], body: "SKILL_BODY_XYZ", dir: "" },
    ],
    get: (n: string) => (n === "x" ? fakeSkills.all[0] : undefined),
    index: () => "- x — d",
    resolve: (names?: string[]) => (names?.includes("x") ? "# Skill: x\nSKILL_BODY_XYZ" : ""),
  };
  const office = new Office(bus, null, null, fakeSkills as never);
  let seenPrompt = "";
  const bob: AgentLike = {
    id: "bob",
    describe: () => "bob",
    async runTask(p) {
      seenPrompt = p;
      return "done";
    },
  };
  office.setTeam({
    manager: fakeManager(office, [{ to: "bob", title: "t", skills: ["x"] }]),
    workers: [bob],
  });

  office.submitGoal("g");
  await tick(60);
  assert.match(seenPrompt, /SKILL_BODY_XYZ/);
});

test("the project's files + SPEC.md are pre-loaded into the worker prompt", async () => {
  const { bus } = recordingBus();
  const office = new Office(bus, null, null);
  const dir = `demo-ctx-${Date.now()}`;
  const root = path.join(config.workspace, "projects", dir);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "SPEC.md"), "ACCEPTANCE: the snake must grow when it eats");
  fs.writeFileSync(path.join(root, "index.html"), "<!doctype html><body></body>");
  let seen = "";
  const bob: AgentLike = {
    id: "bob",
    describe: () => "bob",
    async runTask(p) {
      seen = p;
      return "done";
    },
  };
  office.setTeam({
    manager: fakeManager(office, [{ to: "bob", title: "build the game" }]),
    workers: [bob],
  });

  try {
    office.submitGoal("g");
    await tick(80);
    assert.match(seen, new RegExp(`projects/${dir}/SPEC\\.md`));
    assert.match(seen, /ACCEPTANCE: the snake must grow/);
    assert.match(seen, new RegExp(`projects/${dir}/index\\.html`));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("load adapt: no system stats means no cooldown", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const bobLog: string[] = [];
  office.setTeam({
    manager: fakeManager(office, [{ to: "bob", title: "t" }]),
    workers: [fakeWorker("bob", bobLog)],
  });

  office.submitGoal("g");
  await tick(60);

  assert.ok(!events.some((e) => e.type === "cooldown"));
  assert.equal(bobLog.length, 1);
});

test("blank goal text is ignored", () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  office.setTeam({ manager: fakeManager(office, []), workers: [] });
  office.submitGoal("   ");
  assert.equal(events.length, 0);
});

test("reflection fires every N goals and records an insight", async () => {
  const prev = config.reflectEvery;
  config.reflectEvery = 2;
  try {
    const { bus, events } = recordingBus();
    const noEmbed: EmbedFn = () => Promise.reject(new Error("no embed in test"));
    const memory = new Memory(path.join(await tmpDir("office-reflect"), "m.db"), bus, noEmbed);
    // seed enough distinct notes to clear reflect()'s minimum
    const seeds = [
      "the canvas game shipped as one html file with inline script",
      "qa found an unbound keyboard listener during review",
      "the spec listed acceptance criteria the reviewer could check",
      "a missing asset path broke the page on load",
      "the writer produced docs only after the build was green",
      "devops decided plain node beat a container for this size",
      "the analyst tabulated the third-party api limits up front",
      "the export step failed twice before the manager reassigned it",
    ];
    for (const t of seeds) await memory.remember({ kind: "note", text: t });

    const prompts: string[] = [];
    const office = new Office(bus, memory, null);
    office.enableReflection(async (p) => {
      prompts.push(p);
      return "- Keep small deliverables in a single self-contained file";
    });
    office.setTeam({
      manager: fakeManager(office, [{ to: "bob", title: "t" }]),
      workers: [fakeWorker("bob", [])],
    });

    office.submitGoal("goal one");
    await tick(80);
    assert.equal(prompts.length, 0, "no reflection after the first goal");

    office.submitGoal("goal two");
    await tick(80);
    assert.equal(prompts.length, 1, "reflection ran on the second goal");
    assert.match(prompts[0], /DURABLE lessons/);

    const insight = events.find((e) => e.type === "memory_note" && e.kind === "insight") as
      | { text: string }
      | undefined;
    assert.ok(insight, "an insight memory was emitted");
    assert.match(insight.text, /self-contained file/);
    assert.equal(memory.blackboard()[0].kind, "insight");
    memory.close();
  } finally {
    config.reflectEvery = prev;
  }
});

test("every manager turn in a goal runs in the goal's worktree (no scaffold on main)", async () => {
  const { bus } = recordingBus();
  const office = new Office(bus, null, null);
  const seen: Array<string | undefined> = [];
  const manager: AgentLike = {
    id: "carol",
    describe: () => "carol (manager)",
    async runTask(prompt, ws) {
      seen.push(ws);
      if (/A new goal has come in/.test(prompt)) {
        office.enqueue({ title: "t", details: "d", assignee: "bob" });
      }
      return "ok";
    },
  };
  office.setTeam({ manager, workers: [fakeWorker("bob", [])] });
  const prev = { checkIns: config.checkIns, report: config.statusReport };
  config.checkIns = true;
  config.statusReport = "llm";
  try {
    office.submitGoal("g");
    await tick(150);
  } finally {
    config.checkIns = prev.checkIns;
    config.statusReport = prev.report;
  }
  assert.ok(seen.length >= 3, "planning + check-in + report");
  assert.ok(
    seen.every((ws) => ws === config.workspace),
    `manager turns got: ${JSON.stringify(seen)}`,
  );
});

test("a goal whose branch can't be merged is failed, not done", async () => {
  const { bus, events } = recordingBus();
  const fakeVcs = {
    startGoal: async () => config.workspace,
    finishGoal: async () => ({ merged: false }),
    abandonGoal: async () => {},
    commitTask: async () => {},
    diffStat: async () => "",
  } as unknown as ConstructorParameters<typeof Office>[2];
  const office = new Office(bus, null, fakeVcs);
  office.setTeam({
    manager: fakeManager(office, [{ to: "bob", title: "build" }]),
    workers: [fakeWorker("bob", [])],
  });
  office.submitGoal("unmergeable");
  await tick(150);
  assert.deepEqual(statusesFor(events, "unmergeable").at(-1), "failed");
  assert.ok(events.some((e) => e.type === "log" && /could not be merged into main/.test(e.text)));
});

test("task_update carries its goal, reviewer and rework count (for the task board)", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  office.setTeam({
    manager: fakeManager(office, [{ to: "bob", title: "build", reviewedBy: "qa" }]),
    workers: [fakeWorker("bob", []), fakeReviewer(office, ["changes", "approve"])],
  });
  office.submitGoal("board goal");
  await tick(200);
  const goalId = (events as GoalUpdateEvent[]).find((e) => e.type === "goal_update")!.goalId;
  const updates = (events as TaskUpdateEvent[]).filter((e) => e.type === "task_update");
  assert.ok(updates.length > 0);
  assert.ok(
    updates.every((u) => u.goalId === goalId),
    "every update names its goal",
  );
  assert.ok(updates.every((u) => u.reviewedBy === "qa"));
  assert.equal(updates.at(-1)!.status, "done");
  assert.equal(updates.at(-1)!.revisions, 1);
});

test("cheap defaults: no check-ins, a plain status report, light-tier reviews, targeted rework", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const managerPrompts: string[] = [];
  const workerRuns: Array<{ prompt: string; tier?: string }> = [];
  const manager: AgentLike = {
    id: "carol",
    describe: () => "carol (manager)",
    async runTask(p) {
      managerPrompts.push(p);
      if (/A new goal has come in/.test(p)) {
        office.enqueue({ title: "Build landing", details: "d", assignee: "bob", reviewedBy: "qa" });
        office.enqueue({
          title: "Verifica QA",
          details: "d",
          assignee: "qa",
          dependsOn: ["Build landing"],
        });
      }
      return "planned";
    },
  };
  const bob: AgentLike = {
    id: "bob",
    describe: () => "bob (developer)",
    async runTask(p, ws, opts) {
      workerRuns.push({ prompt: p, tier: opts?.tier });
      fs.writeFileSync(path.join(ws!, "index.html"), "<h1>hi</h1>"); // the no-op gate wants a file
      return "built it.";
    },
  };
  let reviews = 0;
  const qa: AgentLike = {
    id: "qa",
    describe: () => "qa (QA)",
    async runTask(p, _ws, opts) {
      workerRuns.push({ prompt: p, tier: opts?.tier });
      if (/You are reviewing/.test(p)) {
        office.recordReview(reviews++ === 0 ? "changes" : "approve", "1. typo — index.html");
      }
      return "checked";
    },
  };
  office.setTeam({ manager, workers: [bob, qa] });
  const prevWs = config.workspace;
  config.workspace = await tmpDir("cheap");
  try {
    office.submitGoal("g");
    await tick(250);
  } finally {
    fs.rmSync(config.workspace, { recursive: true, force: true });
    config.workspace = prevWs;
  }

  assert.equal(managerPrompts.length, 1, "only planning — no check-ins, no LLM status report");
  const reviewRuns = workerRuns.filter((r) => /You are reviewing/.test(r.prompt));
  assert.ok(reviewRuns.length >= 1 && reviewRuns.every((r) => r.tier === "light"));
  const rework = workerRuns.find((r) => /\[REWORK\]/.test(r.prompt));
  assert.ok(rework, "the rework prompt asks for targeted edits");
  assert.match(rework!.prompt, /use edit_file for\ntargeted replacements/);
  assert.ok(
    !workerRuns.some((r) => /Verifica QA/.test(r.prompt)),
    "the duplicate QA task never ran",
  );
  const skipped = (events as TaskUpdateEvent[]).find(
    (e) => e.type === "task_update" && e.title === "Verifica QA" && e.status === "done",
  );
  assert.match(skipped?.result ?? "", /already reviews this work/);
  const report = events.find((e) => e.type === "agent_message" && e.agent === "carol");
  assert.match(
    (report as { text: string }).text,
    /^2\/2 task\(s\) done\.\n✓ Build landing \(bob\) — built it\./,
  );
});

test("submit_review: 'approve' with a numbered problem list counts as changes", async () => {
  const seen: string[] = [];
  const fake = { recordReview: (v: string) => seen.push(v) } as unknown as Office;
  const tool = makeReviewTool(fake);
  const ctx = {} as Parameters<typeof tool.run>[1];
  await tool.run({ verdict: "approve", feedback: "1. time format wrong — index.html" }, ctx);
  await tool.run({ verdict: "approve", feedback: "looks good" }, ctx);
  await tool.run({ verdict: "request_changes", feedback: "1. x — y" }, ctx);
  assert.deepEqual(seen, ["changes", "approve", "changes"]);
});

test("load adapt: a 'serious' thermal state pauses the team until it cools to 'fair'", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const bobLog: string[] = [];
  office.setTeam({
    manager: fakeManager(office, [{ to: "bob", title: "t" }]),
    workers: [fakeWorker("bob", bobLog)],
  });

  bus.emit(sysEvent({ thermal: "serious" }));
  office.submitGoal("g");
  await tick(40);
  assert.ok(
    events.some((e) => e.type === "cooldown" && e.active && /thermal serious/.test(e.reason)),
  );
  assert.equal(bobLog.length, 0, "worker waits while the machine is hot");

  bus.emit(sysEvent({ thermal: "fair" }));
  await tick(40);
  assert.equal(bobLog.length, 1, "worker ran once it cooled down");
});
