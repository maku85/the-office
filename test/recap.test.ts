import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { RecapCollector, formatRecap, fmtDuration } from "../src/orchestrator/recap.ts";
import { Office } from "../src/orchestrator/office.ts";
import type { AgentLike } from "../src/agents/agent.ts";
import type { GoalRecapEvent, UsageEvent } from "../src/shared/events.ts";
import { recordingBus, tick, tmpDir } from "./helpers.ts";
import { config } from "../src/config.ts";

// these fakes write no files on purpose; the no-op gate has its own tests in office.test.ts
config.noopGate = false;

const usage = (agent: string, model: string, over: Partial<UsageEvent> = {}): UsageEvent => ({
  type: "usage",
  agent,
  model,
  inputTokens: 1000,
  outputTokens: 100,
  ms: 2000,
  turns: 2,
  ...over,
});

test("collector tallies agents, models, reviews and the quota delta", () => {
  const c = new RecapCollector({
    type: "quota",
    source: "claude-code",
    status: "allowed",
    fiveHour: { utilization: 0.3, resetsAt: 1 },
  });
  c.observe(usage("carol", "anthropic:claude-opus-5-5", { costUsd: 0.5 }));
  c.observe(usage("dev", "anthropic:claude-sonnet-5-5", { costUsd: 0.2, cachedInputTokens: 600 }));
  c.observe(usage("dev", "anthropic:claude-haiku-5-5", { costUsd: 0.01 }));
  c.observe({ type: "review", task: "t", by: "carol", verdict: "changes" });
  c.observe({ type: "review", task: "t", by: "carol", verdict: "approve" });
  c.observe({
    type: "quota",
    source: "claude-code",
    status: "allowed",
    fiveHour: { utilization: 0.42, resetsAt: 1 },
  });

  const r = c.build({
    goalId: "g1",
    text: "landing page",
    status: "done",
    ms: 125_000,
    commit: "abc123",
    tasks: [
      { title: "build", assignee: "dev", status: "done", revisions: 1, tier: "heavy" },
      {
        title: "docs",
        assignee: "dev",
        status: "failed",
        revisions: 2,
        error: "ollama: fetch failed",
      },
    ],
    roleOf: (id) => (id === "carol" ? "manager" : "developer"),
  });

  assert.equal(r.totals.agents, 2);
  assert.equal(r.totals.models, 3);
  assert.equal(r.totals.runs, 3);
  assert.equal(r.totals.turns, 6);
  assert.equal(r.totals.inputTokens, 3000);
  assert.equal(r.totals.cachedInputTokens, 600);
  assert.ok(Math.abs(r.totals.costUsd! - 0.71) < 1e-9);
  assert.equal(r.agents[0].agent, "carol", "most expensive first");
  const dev = r.agents.find((a) => a.agent === "dev")!;
  assert.deepEqual(dev.models, ["anthropic:claude-sonnet-5-5", "anthropic:claude-haiku-5-5"]);
  assert.equal(dev.role, "developer");
  assert.equal(dev.tasksDone, 1);
  assert.equal(dev.tasksFailed, 1);
  assert.equal(dev.ms, 4000);
  assert.deepEqual(r.reviews, { approved: 1, changesRequested: 1 });
  assert.deepEqual(r.quota?.fiveHour, { start: 0.3, end: 0.42 });

  const md = formatRecap(r);
  assert.match(md, /^# Recap — landing page/);
  assert.match(md, /\*\*Duration:\*\* 2m 5s/);
  assert.match(md, /merged as `abc123`/);
  assert.match(md, /2 agents on 3 models · 3 runs · 6 model turns/);
  assert.match(md, /\*\*Cost:\*\* ~\$0\.7100/);
  assert.match(md, /5h 30% → 42%/);
  assert.match(
    md,
    /\| dev \| developer \| anthropic:claude-sonnet-5-5, anthropic:claude-haiku-5-5 \|/,
  );
  assert.match(md, /\| docs \| dev \| default \| failed \| 2 \|/);
  assert.match(md, /## Why tasks failed\n\n- \*\*docs\*\* \(dev\): ollama: fetch failed/);
});

test("no prices → no cost; a subscription-only goal says so", () => {
  const c = new RecapCollector();
  c.observe(usage("dev", "claude-code:sonnet"));
  const r = c.build({
    goalId: "g",
    text: "x | y",
    status: "failed",
    ms: 5000,
    tasks: [],
    roleOf: () => "",
  });
  assert.equal(r.totals.costUsd, undefined);
  assert.equal(r.quota, undefined, "no quota reports, no quota line");
  assert.match(formatRecap(r), /included in the Claude subscription/);
  assert.equal(fmtDuration(3_725_000), "1h 2m");
});

test("the office emits a recap at the end of a goal and saves it as Markdown", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const dir = await tmpDir("recap");
  office.enableRecapFiles(dir);
  const manager: AgentLike = {
    id: "carol",
    describe: () => "carol (manager)",
    async runTask(prompt) {
      bus.emit(usage("carol", "fake:big"));
      if (/A new goal has come in/.test(prompt)) {
        office.enqueue({ title: "build it", details: "do it", assignee: "bob", tier: "light" });
      }
      return "ok";
    },
  };
  const bob: AgentLike = {
    id: "bob",
    describe: () => "bob (developer)",
    async runTask() {
      bus.emit(usage("bob", "fake:small", { inputTokens: 500 }));
      return "built";
    },
  };
  office.setTeam({ manager, workers: [bob] });
  office.submitGoal("make a landing page");
  await tick(150);

  const recaps = events.filter((e) => e.type === "goal_recap") as GoalRecapEvent[];
  assert.equal(recaps.length, 1);
  const r = recaps[0];
  assert.equal(r.status, "done");
  assert.equal(r.text, "make a landing page");
  assert.deepEqual(r.agents.map((a) => [a.agent, a.role]).sort(), [
    ["bob", "developer"],
    ["carol", "manager"],
  ]);
  assert.deepEqual(r.tasks, [
    { title: "build it", assignee: "bob", status: "done", revisions: 0, tier: "light" },
  ]);
  assert.ok(r.file && fs.existsSync(r.file), "Markdown copy saved");
  assert.match(fs.readFileSync(r.file!, "utf8"), /# Recap — make a landing page/);

  // goal_recap comes before the final goal_update
  const iRecap = events.findIndex((e) => e.type === "goal_recap");
  const iDone = events.findIndex((e) => e.type === "goal_update" && e.status === "done");
  assert.ok(iRecap >= 0 && iRecap < iDone);
});
