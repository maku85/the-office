import { test } from "node:test";
import assert from "node:assert/strict";
import { Agent } from "../src/agents/agent.ts";
import { PermissionBroker } from "../src/orchestrator/permissions.ts";
import type { Provider } from "../src/llm/provider.ts";
import { config, type ModelTier } from "../src/config.ts";
import type { AgentModelEvent, AgentTurnEvent, UsageEvent } from "../src/shared/events.ts";
import { recordingBus } from "./helpers.ts";

/** A provider that just answers "done" and records that it was used. */
function fakeProvider(model: string, used: string[]): Provider {
  return {
    label: `fake:${model}`,
    model,
    async chat() {
      used.push(model);
      return { role: "assistant", content: "done" };
    },
  };
}

function makeAgent(switchable: boolean) {
  const { bus, events } = recordingBus();
  const used: string[] = [];
  const byTier: Record<ModelTier, Provider> = {
    top: fakeProvider("big", used),
    heavy: fakeProvider("mid", used),
    light: fakeProvider("small", used),
  };
  const agent = new Agent({
    id: "dana",
    role: "analyst",
    blurb: "writes specs",
    desk: "hire_4",
    systemPrompt: "you are an analyst",
    tools: [],
    provider: byTier.light,
    tier: "light",
    providerFor: switchable ? (t) => byTier[t] : undefined,
    bus,
    broker: new PermissionBroker(bus, []),
    workspace: "/tmp",
  });
  return { agent, events, used };
}

const modelEvents = (events: unknown[]) =>
  (events as AgentModelEvent[]).filter((e) => e.type === "agent_model");

test("a task runs on the role's default tier unless told otherwise", async () => {
  const { agent, events, used } = makeAgent(true);
  await agent.runTask("write the spec");
  assert.deepEqual(used, ["small"]);
  assert.equal(modelEvents(events).length, 0, "no switch announced");
});

test("the manager's tier pick switches the model for that run, then back", async () => {
  const { agent, events, used } = makeAgent(true);
  await agent.runTask("tricky one", undefined, { tier: "heavy" });
  await agent.runTask("easy one");
  assert.deepEqual(used, ["mid", "small"]);
  assert.deepEqual(
    modelEvents(events).map((e) => [e.model, e.reason]),
    [
      ["mid", "tier"],
      ["small", "tier"],
    ],
  );
  const usage = (events as UsageEvent[]).filter((e) => e.type === "usage").map((e) => e.model);
  assert.deepEqual(usage, ["fake:mid", "fake:small"], "usage is booked to the model that ran");
});

test("escalate moves a light run up to heavy; a pinned agent never switches", async () => {
  const sw = makeAgent(true);
  await sw.agent.runTask("rework", undefined, { escalate: true });
  assert.deepEqual(sw.used, ["mid"]);

  const pinned = makeAgent(false);
  await pinned.agent.runTask("rework", undefined, { tier: "heavy", escalate: true });
  assert.deepEqual(pinned.used, ["small"]);
});

test("OFFICE_ESCALATE=top: a rework of any tier runs on the top model, a first attempt doesn't", async () => {
  const saved = config.escalateToTop;
  config.escalateToTop = true;
  try {
    const sw = makeAgent(true);
    await sw.agent.runTask("first try", undefined, { tier: "heavy" });
    await sw.agent.runTask("rework", undefined, { tier: "heavy", escalate: true });
    await sw.agent.runTask("rework light", undefined, { escalate: true });
    assert.deepEqual(sw.used, ["mid", "big", "big"]);
  } finally {
    config.escalateToTop = saved;
  }
});

test("every model turn emits agent_turn with cost, reasoning and running totals", async () => {
  const { bus, events } = recordingBus();
  const replies = [
    {
      role: "assistant" as const,
      content: "",
      thinking: "I should read the spec first.",
      tool_calls: [{ id: "c1", function: { name: "nope", arguments: {} } }],
      usage: { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 0 },
    },
    {
      role: "assistant" as const,
      content: "done",
      usage: { inputTokens: 0, outputTokens: 100_000 },
    },
  ];
  let i = 0;
  const agent = new Agent({
    id: "bob",
    role: "developer",
    blurb: "codes",
    desk: "hire_1",
    systemPrompt: "dev",
    tools: [],
    provider: {
      label: "anthropic:claude-haiku-5-5",
      model: "claude-haiku-5-5",
      chat: async () => replies[i++],
    },
    bus,
    broker: new PermissionBroker(bus, []),
    workspace: "/tmp",
  });
  await agent.runTask("build");

  const turns = (events as AgentTurnEvent[]).filter((e) => e.type === "agent_turn");
  assert.equal(turns.length, 2);
  assert.equal(turns[0].thinking, "I should read the spec first.");
  assert.equal(turns[0].costUsd, 0.1, "1M haiku input = $0.10");
  assert.equal(turns[1].text, "done");
  const { costUsd, ...total } = turns[1].total;
  assert.deepEqual(total, { inputTokens: 1_000_000, outputTokens: 100_000, turns: 2 });
  assert.ok(Math.abs(costUsd! - 0.15) < 1e-9, "running cost: $0.10 in + $0.05 out");
  const usage = (events as UsageEvent[]).find((e) => e.type === "usage");
  assert.ok(Math.abs(usage!.costUsd! - 0.15) < 1e-9, "the task's usage event carries its cost");
});

test("agent_state carries a short label, never the whole prompt", async () => {
  const { agent, events } = makeAgent(true);
  const prompt = `Task from your manager: build the landing page\n\n${"context ".repeat(2000)}`;
  await agent.runTask(prompt);
  const labels = (events as Array<{ type: string; state?: string; task?: string }>)
    .filter((e) => e.type === "agent_state" && e.state === "thinking")
    .map((e) => e.task);
  assert.deepEqual(labels, ["Task from your manager: build the landing page"]);
});

test("the same failing tool call three times in a row ends the turn early", async () => {
  const { bus } = recordingBus();
  let turns = 0;
  const looping: Provider = {
    label: "fake:loop",
    model: "loop",
    async chat() {
      turns++;
      return {
        role: "assistant",
        content: "",
        tool_calls: [{ function: { name: "nope", arguments: { a: 1 } } }],
      };
    },
  };
  const agent = new Agent({
    id: "dev",
    role: "developer",
    blurb: "codes",
    desk: "hire_1",
    systemPrompt: "you code",
    tools: [],
    provider: looping,
    tier: "heavy",
    bus,
    broker: new PermissionBroker(bus, []),
    workspace: "/tmp",
  });
  await assert.rejects(agent.runTask("fix it"), /same failing nope call 3 times/);
  assert.equal(turns, 3, "stopped at the third identical failure, not the step limit");
});

test("a tool call without an id gets one, shared by the history's call and its result", async () => {
  const { bus } = recordingBus();
  let i = 0;
  let history: import("../src/llm/provider.ts").ChatMessage[] = [];
  const agent = new Agent({
    id: "bob",
    role: "developer",
    blurb: "codes",
    desk: "hire_1",
    systemPrompt: "dev",
    tools: [],
    provider: {
      label: "ollama:qwen3:8b",
      model: "qwen3:8b",
      // Ollama returns tool calls without ids
      chat: async (messages) => {
        history = messages;
        return i++ === 0
          ? {
              role: "assistant",
              content: "",
              tool_calls: [{ function: { name: "nope", arguments: {} } }],
            }
          : { role: "assistant", content: "done" };
      },
    },
    bus,
    broker: new PermissionBroker(bus, []),
    workspace: "/tmp",
  });
  await agent.runTask("build");

  const call = history.find((m) => m.role === "assistant" && m.tool_calls?.length);
  const result = history.find((m) => m.role === "tool");
  assert.ok(call?.tool_calls?.[0].id, "the assistant turn carries the generated id");
  assert.equal(result?.tool_call_id, call!.tool_calls![0].id);
});
