import { randomUUID } from "node:crypto";
import type { Tool, ToolContext } from "./index.ts";

/**
 * Run one tool call the way every agent does: emit `tool_call`, route a
 * permission-gated tool through the broker, run it, emit `tool_result`. Shared
 * by the agent's own loop and the MCP bridge (agents driven by Claude Code), so
 * both get the same confinement, approvals and events. Never throws — a failure
 * comes back as `ok: false` with text the model can read.
 */
export async function executeTool(
  tools: Tool[],
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
  callId: string = randomUUID(),
): Promise<{ ok: boolean; output: string }> {
  const { bus, agent } = ctx;
  bus.emit({ type: "tool_call", agent, tool: name, args, callId });

  const tool = tools.find((t) => t.name === name);
  if (!tool) return { ok: false, output: `unknown tool: ${name}` };

  if (tool.permission) {
    const { key, detail } = tool.permission(args);
    bus.emit({ type: "agent_state", agent, state: "blocked", task: name });
    const verdict = await ctx.broker.check({ agent, tool: name, key, detail, cwd: ctx.workspace });
    if (!verdict.ok) {
      bus.emit({
        type: "tool_result",
        agent,
        tool: name,
        callId,
        ok: false,
        summary: `blocked (${verdict.reason})`,
      });
      return {
        ok: false,
        output: `This action was blocked (${verdict.reason}). Do not retry it; find another way.`,
      };
    }
  }

  bus.emit({ type: "agent_state", agent, state: "working", task: name });
  let output: string;
  let ok = true;
  try {
    output = await tool.run(args, ctx);
  } catch (err) {
    ok = false;
    output = `error: ${(err as Error).message}`;
  }
  bus.emit({ type: "tool_result", agent, tool: name, callId, ok, summary: output.slice(0, 200) });
  return { ok, output };
}
