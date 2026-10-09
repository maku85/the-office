import { randomUUID } from "node:crypto";
import type { Tool, ToolContext } from "../tools/index.ts";
import { executeTool } from "../tools/exec.ts";

/**
 * The office's own tools, served to an external agent runtime (Claude Code) as
 * a minimal MCP server over Streamable HTTP — plain JSON responses, no SSE.
 * Each agent run opens a session with an unguessable token; the URL
 * `/mcp/<token>` exposes exactly that agent's tools, executed through
 * {@link executeTool} with its context — same workspace confinement,
 * approvals and events as an agent running its own loop.
 */
export interface BridgeSession {
  tools: Tool[];
  ctx: ToolContext;
}

interface RpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const PROTOCOL = "2025-06-18";

export class McpBridge {
  private readonly sessions = new Map<string, BridgeSession>();

  /** Register an agent run; returns the token for its URL. */
  open(session: BridgeSession): string {
    const token = randomUUID();
    this.sessions.set(token, session);
    return token;
  }

  close(token: string): void {
    this.sessions.delete(token);
  }

  has(token: string): boolean {
    return this.sessions.has(token);
  }

  /** Handle one POSTed body (a request, a notification, or a batch). Returns
   *  the JSON-RPC reply, or null when there is nothing to answer (HTTP 202). */
  async handle(token: string, body: unknown): Promise<unknown> {
    const session = this.sessions.get(token);
    if (Array.isArray(body)) {
      const replies = (await Promise.all(body.map((m) => this.one(session, m)))).filter(
        (r) => r !== null,
      );
      return replies.length ? replies : null;
    }
    return this.one(session, body);
  }

  private async one(session: BridgeSession | undefined, raw: unknown): Promise<unknown> {
    const msg = raw as RpcRequest;
    if (!msg || typeof msg.method !== "string") {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } };
    }
    // notifications (no id) never get a reply
    if (msg.id === undefined || msg.id === null) return null;
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
    const fail = (code: number, message: string) => ({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code, message },
    });
    if (!session) return fail(-32001, "unknown or closed session");

    switch (msg.method) {
      case "initialize":
        return reply({
          protocolVersion: String(msg.params?.protocolVersion ?? PROTOCOL),
          capabilities: { tools: {} },
          serverInfo: { name: "office", version: "1.0.0" },
        });
      case "ping":
        return reply({});
      case "tools/list":
        return reply({
          tools: session.tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.parameters,
          })),
        });
      case "tools/call": {
        const name = String(msg.params?.name ?? "");
        const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
        const { ok, output } = await executeTool(session.tools, name, args, session.ctx);
        return reply({ content: [{ type: "text", text: output }], isError: !ok });
      }
      default:
        return fail(-32601, `method not found: ${msg.method}`);
    }
  }
}

/** The process-wide bridge the server routes `/mcp/<token>` to. */
export const mcpBridge = new McpBridge();
