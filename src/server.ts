import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import type { Bus } from "./orchestrator/bus.ts";
import type { PermissionBroker } from "./orchestrator/permissions.ts";
import type { AuditLog } from "./orchestrator/audit.ts";
import type { ClientMessage } from "./shared/events.ts";
import { mcpBridge } from "./mcp/bridge.ts";

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");

const safeParse = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
};

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

/**
 * Serves the static office UI and bridges the {@link Bus} to every connected
 * browser over WebSocket. Browser → server messages are approvals and
 * free-text commands.
 */
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** Browsers send an Origin on WebSocket upgrades and don't apply CORS to them,
 *  so any open web page could otherwise drive the office (submit goals,
 *  approve shell commands, read file contents off the feed). Only the office's
 *  own page — or a non-browser client with no Origin — may connect. */
export function originAllowed(origin: string | undefined, host: string, port: number): boolean {
  if (!origin) return true;
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  const hosts = new Set(["localhost", "127.0.0.1", "[::1]", host]);
  return u.protocol === "http:" && hosts.has(u.hostname) && Number(u.port) === port;
}

/** POST /mcp/<token> — JSON-RPC to the {@link mcpBridge}. Loopback only; the
 *  token (one per agent run) picks the agent whose tools are exposed. */
function handleMcp(req: http.IncomingMessage, res: http.ServerResponse, token: string): void {
  if (!LOOPBACK.has(req.socket.remoteAddress ?? "") || !mcpBridge.has(token)) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
    return;
  }
  if (req.method === "DELETE") {
    res.writeHead(200);
    res.end();
    return;
  }
  if (req.method !== "POST") {
    // no server-initiated stream: replies always come back on the POST
    res.writeHead(405, { allow: "POST, DELETE" });
    res.end();
    return;
  }
  let raw = "";
  req.setEncoding("utf8");
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", async () => {
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "parse error" },
        }),
      );
      return;
    }
    const reply = await mcpBridge.handle(token, body);
    if (reply === null) {
      res.writeHead(202);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(reply));
  });
}

export function startServer(
  port: number,
  host: string,
  bus: Bus,
  broker: PermissionBroker,
  onCommand: (text: string, opts?: { planApproval?: boolean }) => void,
  onUndo: (goalId: string) => void,
  audit: AuditLog | null = null,
  onPlanDecision: (requestId: string, approved: boolean, feedback?: string) => void = () => {},
  onRequestDecision: (
    id: string,
    status: "accepted" | "declined" | "done",
    answer?: string,
  ) => void = () => {},
): http.Server {
  const server = http.createServer((req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0];

    // MCP bridge: an agent driven by Claude Code calls its office tools here
    if (urlPath.startsWith("/mcp/")) {
      handleMcp(req, res, urlPath.slice(5));
      return;
    }

    // JSON export of the audit log: /audit?kind=goal&limit=50
    if (urlPath === "/audit") {
      const q = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
      const rows = audit
        ? audit.recent({ kind: q.get("kind") ?? undefined, limit: Number(q.get("limit")) || 200 })
        : [];
      res.writeHead(audit ? 200 : 404, { "content-type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify(
          rows.map((r) => ({ ...r, detail: safeParse(r.detail) })),
          null,
          2,
        ),
      );
      return;
    }

    const rel = urlPath === "/" || urlPath === "" ? "/index.html" : urlPath;
    const file = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ""));

    let stat: fs.Stats | undefined;
    try {
      stat = fs.statSync(file);
    } catch {
      /* missing */
    }
    if (!file.startsWith(PUBLIC_DIR) || !stat?.isFile()) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    res.writeHead(200, {
      "content-type": MIME[path.extname(file)] ?? "application/octet-stream",
    });
    fs.createReadStream(file).pipe(res);
  });

  const wss = new WebSocketServer({
    server,
    verifyClient: ({ origin }: { origin?: string }) => originAllowed(origin, host, port),
  });
  wss.on("connection", (ws: WebSocket) => {
    ws.send(JSON.stringify({ type: "snapshot", events: bus.recent() }));

    const unsubscribe = bus.onEvent((event) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(event));
    });
    ws.on("close", unsubscribe);

    ws.on("message", (raw) => {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === "approval_decision") {
        broker.resolve(msg.requestId, msg.approved, msg.remember ?? false);
      } else if (msg.type === "command" && msg.text.trim()) {
        onCommand(msg.text.trim(), { planApproval: msg.planApproval });
      } else if (msg.type === "undo_goal" && msg.goalId) {
        onUndo(msg.goalId);
      } else if (msg.type === "plan_decision" && msg.requestId) {
        onPlanDecision(
          msg.requestId,
          !!msg.approved,
          typeof msg.feedback === "string" ? msg.feedback : undefined,
        );
      } else if (
        msg.type === "request_decision" &&
        msg.id &&
        ["accepted", "declined", "done"].includes(msg.status)
      ) {
        onRequestDecision(
          msg.id,
          msg.status,
          typeof msg.answer === "string" ? msg.answer : undefined,
        );
      }
    });
  });

  server.listen(port, host, () => {
    const shown = host === "127.0.0.1" ? "localhost" : host;
    console.log(`the office → http://${shown}:${port}`);
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
      console.warn(
        `[security] listening on ${host}: anyone who reaches it can submit goals and approve commands`,
      );
    }
  });
  return server;
}
