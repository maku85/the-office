import { test } from "node:test";
import assert from "node:assert/strict";
import { Agent } from "../src/agents/agent.ts";
import { PermissionBroker } from "../src/orchestrator/permissions.ts";
import type { Provider } from "../src/llm/provider.ts";
import type { ModelTier } from "../src/config.ts";
import type { AgentModelEvent, UsageEvent } from "../src/shared/events.ts";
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
