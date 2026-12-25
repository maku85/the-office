import { test } from "node:test";
import assert from "node:assert/strict";
import { Office } from "../src/orchestrator/office.ts";
import type { AgentLike, RunOptions } from "../src/agents/agent.ts";
import type { GoalUpdateEvent, ReviewEvent, TaskUpdateEvent } from "../src/shared/events.ts";
import { config } from "../src/config.ts";
import { recordingBus, tick } from "./helpers.ts";

// these fakes write no files on purpose; the no-op gate has its own tests in office.test.ts
config.noopGate = false;

type Verdict = "approve" | "changes";

/** A manager that plans one task, answers checkpoint / final reviews from
 *  scripts (last entry repeats), and assigns one fix task per fix-up round. */
function scriptedManager(
  office: Office,
  opts: { checkpoints?: Verdict[]; finals?: Verdict[]; tier?: "heavy" | "light" },
) {
  const seen: string[] = [];
  let c = 0;
  let f = 0;
  let fixes = 0;
  const pick = (s: Verdict[] | undefined, i: number): Verdict =>
    s?.length ? s[Math.min(i, s.length - 1)] : "approve";
  const manager: AgentLike = {
    id: "carol",
    describe: () => "carol (manager)",
    async runTask(prompt) {
      if (/A new goal has come in/.test(prompt)) {
        seen.push("plan");
        office.enqueue({ title: "build it", details: "do it", assignee: "bob", tier: opts.tier });
      } else if (/^Checkpoint:/.test(prompt)) {
        seen.push("checkpoint");
        const v = pick(opts.checkpoints, c++);
        office.recordReview(v, v === "changes" ? "1. missing file — index.html" : undefined);
      } else if (/^Final acceptance check/.test(prompt)) {
        seen.push("final");
        const v = pick(opts.finals, f++);
        office.recordReview(v, v === "changes" ? "1. no README — projects/x" : undefined);
      } else if (/You rejected the result/.test(prompt)) {
        seen.push("fix-plan");
        office.enqueue({ title: `Fix ${++fixes}`, details: "fix it", assignee: "bob" });
      } else {
        seen.push("other");
      }
      return "ok";
    },
  };
  return { manager, seen };
}

function recordingWorker(runs: Array<{ task: string; opts?: RunOptions }>): AgentLike {
  return {
    id: "bob",
    describe: () => "bob (developer)",
    async runTask(task, _ws, opts) {
      runs.push({ task: task.slice(0, 40), opts });
      return "bob finished";
    },
  };
}

async function withReview<T>(mode: typeof config.managerReview, fn: () => Promise<T>): Promise<T> {
  const prev = { mode: config.managerReview, rounds: config.finalReviewRounds };
  config.managerReview = mode;
  config.finalReviewRounds = 1;
  try {
    return await fn();
  } finally {
    config.managerReview = prev.mode;
    config.finalReviewRounds = prev.rounds;
  }
}

const goalStatus = (events: unknown[]) =>
  (events as GoalUpdateEvent[]).filter((e) => e.type === "goal_update").at(-1)?.status;

test("manager review off (default): no checkpoint, no final review", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const runs: Array<{ task: string; opts?: RunOptions }> = [];
  const { manager, seen } = scriptedManager(office, {});
  office.setTeam({ manager, workers: [recordingWorker(runs)] });

  await withReview("off", async () => {
    office.submitGoal("g");
    await tick(150);
  });
  assert.equal(seen.includes("checkpoint") || seen.includes("final"), false);
  assert.equal(goalStatus(events), "done");
});

test("checkpoint: the manager sends a task back once, the rework escalates to heavy", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const runs: Array<{ task: string; opts?: RunOptions }> = [];
  const { manager, seen } = scriptedManager(office, {
    checkpoints: ["changes", "approve"],
    tier: "light",
  });
  office.setTeam({ manager, workers: [recordingWorker(runs)] });

  await withReview("tasks", async () => {
    office.submitGoal("g");
    await tick(200);
  });

  assert.equal(runs.length, 2, "one rework");
  assert.deepEqual(runs[0].opts, { tier: "light", escalate: false });
  assert.deepEqual(runs[1].opts, { tier: "light", escalate: true }, "rework escalates");
  assert.match(runs[1].task, /build it/);
  assert.equal(seen.filter((s) => s === "checkpoint").length, 2);
  assert.equal(seen.includes("final"), false, "tasks mode has no final review");
  const reviews = (events as ReviewEvent[]).filter((e) => e.type === "review");
  assert.deepEqual(
    reviews.map((r) => [r.by, r.verdict]),
    [
      ["carol", "changes"],
      ["carol", "approve"],
    ],
  );
  const update = (events as TaskUpdateEvent[]).find((e) => e.type === "task_update");
  assert.equal(update?.tier, "light", "the tier reaches the UI");
  assert.equal(goalStatus(events), "done");
});

test("final review: a rejection runs one fix-up round, then the goal is delivered", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const runs: Array<{ task: string; opts?: RunOptions }> = [];
  const { manager, seen } = scriptedManager(office, { finals: ["changes", "approve"] });
  office.setTeam({ manager, workers: [recordingWorker(runs)] });

  await withReview("final", async () => {
    office.submitGoal("g");
    await tick(200);
  });

  assert.deepEqual(
    seen.filter((s) => s !== "other"),
    ["plan", "final", "fix-plan", "final"],
  );
  assert.equal(runs.length, 2);
  assert.match(runs[1].task, /Fix 1/);
  assert.equal(goalStatus(events), "done");
});

test("final review: still rejected after the fix-up rounds → the goal fails", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const runs: Array<{ task: string; opts?: RunOptions }> = [];
  const { manager, seen } = scriptedManager(office, { finals: ["changes"] });
  office.setTeam({ manager, workers: [recordingWorker(runs)] });

  await withReview("all", async () => {
    office.submitGoal("g");
    await tick(250);
  });

  assert.equal(seen.filter((s) => s === "final").length, 2, "initial + after one round");
  assert.equal(seen.filter((s) => s === "fix-plan").length, 1);
  assert.equal(goalStatus(events), "failed");
});
