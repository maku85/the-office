import { test } from "node:test";
import assert from "node:assert/strict";
import { McpBridge } from "../src/mcp/bridge.ts";
import { PermissionBroker } from "../src/orchestrator/permissions.ts";
import type { Tool } from "../src/tools/index.ts";
import { recordingBus } from "./helpers.ts";

const echo: Tool = {
  name: "echo",
  description: "echo the text",
  parameters: { type: "object", properties: { text: { type: "string" } } },
  async run(args, ctx) {
    return `${ctx.agent} says ${args.text}`;
  },
};
const gated: Tool = {
  ...echo,
  name: "danger",
  permission: () => ({ key: "danger", detail: "do something risky" }),
};

function session() {
  const { bus, events } = recordingBus();
  const broker = new PermissionBroker(bus, [{ name: "deny", match: () => "deny" }]);
  const bridge = new McpBridge();
  const token = bridge.open({
    tools: [echo, gated],
    ctx: { agent: "dev", bus, broker, workspace: "/tmp", writeRoots: [] },
  });
  return { bridge, token, events };
}

test("initialize, tools/list, and notifications (no reply)", async () => {
  const { bridge, token } = session();
  const init = (await bridge.handle(token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26" },
  })) as { result: { protocolVersion: string; serverInfo: { name: string } } };
  assert.equal(init.result.protocolVersion, "2025-03-26", "echoes the client's version");
  assert.equal(init.result.serverInfo.name, "office");

  assert.equal(
    await bridge.handle(token, { jsonrpc: "2.0", method: "notifications/initialized" }),
    null,
  );

  const list = (await bridge.handle(token, { jsonrpc: "2.0", id: 2, method: "tools/list" })) as {
    result: { tools: Array<{ name: string; inputSchema: unknown }> };
  };
  assert.deepEqual(
    list.result.tools.map((t) => t.name),
    ["echo", "danger"],
  );
  assert.deepEqual(list.result.tools[0].inputSchema, echo.parameters);
});

test("tools/call runs the office tool with the agent's context and emits events", async () => {
  const { bridge, token, events } = session();
  const r = (await bridge.handle(token, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "echo", arguments: { text: "hi" } },
  })) as { result: { content: Array<{ text: string }>; isError: boolean } };
  assert.equal(r.result.content[0].text, "dev says hi");
  assert.equal(r.result.isError, false);
  assert.ok(events.some((e) => e.type === "tool_call" && e.tool === "echo"));
  assert.ok(events.some((e) => e.type === "tool_result" && e.tool === "echo" && e.ok));
});

test("a permission-gated tool goes through the broker; a denial is an error result", async () => {
  const { bridge, token } = session();
  const r = (await bridge.handle(token, {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "danger", arguments: {} },
  })) as { result: { content: Array<{ text: string }>; isError: boolean } };
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /blocked/);
});

test("a closed session or unknown method is a JSON-RPC error", async () => {
  const { bridge, token } = session();
  const unknown = (await bridge.handle(token, { jsonrpc: "2.0", id: 5, method: "x/y" })) as {
    error: { code: number };
  };
  assert.equal(unknown.error.code, -32601);
  bridge.close(token);
  assert.equal(bridge.has(token), false);
  const closed = (await bridge.handle(token, { jsonrpc: "2.0", id: 6, method: "tools/list" })) as {
    error: { code: number };
  };
  assert.equal(closed.error.code, -32001);
});
