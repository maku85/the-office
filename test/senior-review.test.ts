import { test } from "node:test";
import assert from "node:assert/strict";
import { Office } from "../src/orchestrator/office.ts";
import type { AgentLike, RunOptions } from "../src/agents/agent.ts";
import type { GoalRecapEvent, ReviewEvent } from "../src/shared/events.ts";
import { config } from "../src/config.ts";
import { recordingBus, until } from "./helpers.ts";
import type { OfficeEvent } from "../src/shared/events.ts";

// these fakes write no files on purpose; the no-op gate has its own tests in office.test.ts
config.noopGate = false;

type Verdict = "approve" | "changes";

/** Wait for the goal to end instead of a fixed delay a busy suite can outrun. */
const goalSettled = (events: OfficeEvent[]) =>
  until(
    () =>
      events.some(
        (e) => e.type === "goal_update" && (e.status === "done" || e.status === "failed"),
      ),
    10_000,
  );

/** A worker that, on a SENIOR review prompt, submits a scripted verdict. */
function worker(office: Office, id: string, role: string, seniorSays: Verdict[]) {
  const runs: Array<{ kind: "draft" | "senior"; opts?: RunOptions }> = [];
  let i = 0;
  const agent: AgentLike = {
    id,
    describe: () => `${id} (${role}): does ${role} work`,
    async runTask(prompt, _ws, opts) {
      if (/You are now the SENIOR/.test(prompt)) {
        runs.push({ kind: "senior", opts });
        const v = seniorSays[Math.min(i++, seniorSays.length - 1)] ?? "approve";
        office.recordReview(v, v === "changes" ? "1. off-by-one — main.js" : undefined);
        return "reviewed";
      }
      runs.push({ kind: "draft", opts });
      return `${id} drafted`;
    },
  };
  return { agent, runs };
}

function managerFor(
  office: Office,
  plan: Array<{ to: string; title: string; reviewedBy?: string; tier?: "heavy" | "light" }>,
): AgentLike {
  return {
    id: "carol",
    describe: () => "carol (manager)",
    async runTask(p) {
      if (/A new goal has come in/.test(p)) {
        for (const t of plan)
          office.enqueue({
            title: t.title,
            details: "do it",
            assignee: t.to,
            reviewedBy: t.reviewedBy,
            tier: t.tier,
          });
      }
      return "ok";
    },
  };
}

async function withStyle(style: "peer" | "senior", fn: () => Promise<void>) {
  const prev = { style: config.reviewStyle, max: config.maxRevisions };
  config.reviewStyle = style;
  config.maxRevisions = 2;
  try {
    await fn();
  } finally {
    config.reviewStyle = prev.style;
    config.maxRevisions = prev.max;
  }
}

test("senior style: draft on light, senior of the same role reviews on heavy, rework escalates", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const dev = worker(office, "bob", "developer", ["changes", "approve"]);
  office.setTeam({
    manager: managerFor(office, [{ to: "bob", title: "build" }]),
    workers: [dev.agent],
  });
  await withStyle("senior", async () => {
    office.submitGoal("g");
    await goalSettled(events);
  });
  assert.deepEqual(
    dev.runs.map((r) => [r.kind, r.opts?.tier, r.opts?.escalate ?? false]),
    [
      ["draft", "light", false],
      ["senior", "heavy", false],
      ["draft", "light", true], // escalate → heavy inside the agent
      ["senior", "heavy", false],
    ],
  );
  const reviews = (events as ReviewEvent[]).filter((e) => e.type === "review");
  assert.deepEqual(
    reviews.map((r) => [r.by, r.verdict]),
    [
      ["bob (senior)", "changes"],
      ["bob (senior)", "approve"],
    ],
  );
  const recap = events.find((e) => e.type === "goal_recap") as GoalRecapEvent;
  assert.equal(recap.settings?.reviewStyle, "senior");
});

test("senior style: the manager's explicit tier wins; QA still checks the SPEC after the senior", async () => {
  const { bus, events } = recordingBus();
  const office = new Office(bus, null, null);
  const dev = worker(office, "bob", "developer", ["approve"]);
  const qa = worker(office, "qa", "QA", []);
  const qaReviewer: AgentLike = {
    ...qa.agent,
    async runTask(p, ws, opts) {
      if (/You are reviewing/.test(p)) {
        office.recordReview("approve");
        return "ok";
      }
      return qa.agent.runTask(p, ws, opts);
    },
  };
  office.setTeam({
    manager: managerFor(office, [{ to: "bob", title: "build", reviewedBy: "qa", tier: "heavy" }]),
    workers: [dev.agent, qaReviewer],
  });
  await withStyle("senior", async () => {
    office.submitGoal("g");
    await goalSettled(events);
  });
  assert.equal(dev.runs[0].opts?.tier, "heavy", "explicit modelTier is kept");
  const reviews = (events as ReviewEvent[]).filter((e) => e.type === "review").map((r) => r.by);
  assert.deepEqual(reviews, ["bob (senior)", "qa"], "senior first, then QA");
});

test("senior style skips QA's own tasks; peer style never runs a senior review", async () => {
  for (const style of ["senior", "peer"] as const) {
    const { bus, events } = recordingBus();
    const office = new Office(bus, null, null);
    const dev = worker(office, "bob", "developer", ["approve"]);
    const qa = worker(office, "qa", "QA", ["approve"]);
    office.setTeam({
      manager: managerFor(office, [
        { to: "bob", title: "build" },
        { to: "qa", title: "verify" },
      ]),
      workers: [dev.agent, qa.agent],
    });
    await withStyle(style, async () => {
      office.submitGoal("g");
      await goalSettled(events);
    });
    assert.equal(
      qa.runs.filter((r) => r.kind === "senior").length,
      0,
      `${style}: QA is never senior-reviewed`,
    );
    assert.equal(
      dev.runs.filter((r) => r.kind === "senior").length,
      style === "senior" ? 1 : 0,
      style,
    );
    assert.equal(dev.runs[0].opts?.tier, style === "senior" ? "light" : undefined);
  }
});
