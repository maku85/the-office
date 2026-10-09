import { spawn } from "node:child_process";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AgentRunRequest,
  AgentRunResult,
  ChatMessage,
  Provider,
  QuotaInfo,
  ToolFunctionSpec,
} from "./provider.ts";

export interface ClaudeCodeOptions {
  /** the `claude` executable */
  bin: string;
  /** arguments placed before ours (tests run a fake CLI through `node`) */
  binArgs?: string[];
  /** alias (`opus`, `sonnet`, `haiku`) or a full model id */
  model: string;
  /** `--effort` (low · medium · high · xhigh · max) */
  effort?: string;
  /** kill a run that takes longer than this (ms) */
  timeoutMs: number;
}

/** Env vars that would make Claude Code bill an API key (or think it is
 *  nested in another session) instead of using the subscription login. */
const STRIP_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDECODE"];

/**
 * Claude Code as an agent runtime, so the office runs on a Claude subscription
 * (Pro / Max) instead of API credit. Each task is one `claude -p` process:
 * no built-in tools, no user settings or MCP servers — only the office's own
 * tools, served by the MCP bridge (`/mcp/<token>`). Its stream-json output is
 * turned back into the office's per-turn events, plus the subscription quota.
 */
export class ClaudeCodeProvider implements Provider {
  readonly model: string;
  readonly label: string;
  private readonly opts: ClaudeCodeOptions;

  constructor(opts: ClaudeCodeOptions) {
    this.opts = opts;
    this.model = opts.model;
    this.label = `claude-code:${opts.model}`;
  }

  /** One-shot completion without tools (reflection, plain prompts). */
  async chat(messages: ChatMessage[], _tools?: ToolFunctionSpec[]): Promise<ChatMessage> {
    const system = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");
    const rest = messages.filter((m) => m.role !== "system");
    const prompt =
      rest.length === 1
        ? rest[0].content
        : rest.map((m) => `[${m.role}]\n${m.content}`).join("\n\n");
    let usage: ChatMessage["usage"];
    const r = await this.runAgent({
      system,
      prompt,
      cwd: os.tmpdir(),
      maxTurns: 1,
      onMessage: (m) => {
        if (!m.usage) return;
        usage = {
          inputTokens: (usage?.inputTokens ?? 0) + m.usage.inputTokens,
          outputTokens: (usage?.outputTokens ?? 0) + m.usage.outputTokens,
          cachedInputTokens: (usage?.cachedInputTokens ?? 0) + (m.usage.cachedInputTokens ?? 0),
        };
      },
    });
    return { role: "assistant", content: r.text, usage };
  }

  runAgent(req: AgentRunRequest): Promise<AgentRunResult> {
    const args = [
      ...(this.opts.binArgs ?? []),
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      this.opts.model,
      "--no-session-persistence",
      "--restricted",
      "--strict-mcp-config",
      "--tools",
      "",
      "--permission-mode",
      "dontAsk",
      "--max-turns",
      String(req.maxTurns),
    ];
    if (this.opts.effort) args.push("--effort", this.opts.effort);
    if (req.system) args.push("--system-prompt", req.system);
    if (req.mcpUrl) {
      args.push(
        "--mcp-config",
        JSON.stringify({ mcpServers: { office: { type: "http", url: req.mcpUrl } } }),
        "--allowedTools",
        "mcp__office",
      );
    }
    const env: Record<string, string | undefined> = {
      ...process.env,
      // a tool call may wait on a human approval or the manager's answer
      MCP_TOOL_TIMEOUT: "1800000",
    };
    for (const k of STRIP_ENV) delete env[k];

    return new Promise((resolve, reject) => {
      const child = spawn(this.opts.bin, args, {
        cwd: req.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let settled = false;
      const finish = (err: Error | null, value?: AgentRunResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (child.exitCode === null) child.kill("SIGTERM");
        if (err) reject(err);
        else resolve(value!);
      };
      const timer = setTimeout(
        () =>
          finish(
            new Error(`claude-code timed out after ${Math.round(this.opts.timeoutMs / 1000)}s`),
          ),
        this.opts.timeoutMs,
      );

      let stderr = "";
      let buf = "";
      let model = this.opts.model;
      const seen = new Set<string>(); // message ids already counted
      // what onMessage has reported so far — the stream gives each message's
      // usage as of its *start*, so the result's totals settle the difference
      const counted = { input: 0, output: 0, cached: 0 };
      let result: Record<string, unknown> | null = null;

      const onLine = (line: string) => {
        let ev: Record<string, unknown>;
        try {
          ev = JSON.parse(line);
        } catch {
          return;
        }
        if (ev.type === "system" && ev.subtype === "init" && typeof ev.model === "string") {
          model = ev.model;
        } else if (ev.type === "assistant") {
          const msg = (ev.message ?? {}) as {
            id?: string;
            content?: Array<{ type: string; text?: string; thinking?: string }>;
            usage?: Record<string, number>;
          };
          const id = msg.id ?? String(seen.size);
          const first = !seen.has(id);
          seen.add(id);
          if (seen.size > req.maxTurns) {
            finish(new Error(`step limit (${req.maxTurns}) reached without completing the task`));
            return;
          }
          const blocks = msg.content ?? [];
          const u = msg.usage;
          if (first && u) {
            counted.input +=
              (u.input_tokens ?? 0) +
              (u.cache_read_input_tokens ?? 0) +
              (u.cache_creation_input_tokens ?? 0);
            counted.output += u.output_tokens ?? 0;
            counted.cached += u.cache_read_input_tokens ?? 0;
          }
          req.onMessage?.({
            model,
            text: blocks
              .filter((b) => b.type === "text")
              .map((b) => b.text ?? "")
              .join(""),
            thinking: blocks
              .filter((b) => b.type === "thinking")
              .map((b) => b.thinking ?? "")
              .join("\n"),
            // Claude Code repeats a message's usage on each of its blocks — count it once
            usage:
              first && u
                ? {
                    inputTokens:
                      (u.input_tokens ?? 0) +
                      (u.cache_read_input_tokens ?? 0) +
                      (u.cache_creation_input_tokens ?? 0),
                    outputTokens: u.output_tokens ?? 0,
                    cachedInputTokens: u.cache_read_input_tokens ?? 0,
                  }
                : undefined,
          });
        } else if (ev.type === "rate_limit_event") {
          const quota = toQuota(ev.rate_limit_info);
          if (quota) req.onQuota?.(quota);
        } else if (ev.type === "result") {
          result = ev;
          const u = ev.usage as Record<string, number> | undefined;
          if (u) {
            const input =
              (u.input_tokens ?? 0) +
              (u.cache_read_input_tokens ?? 0) +
              (u.cache_creation_input_tokens ?? 0);
            const delta = {
              inputTokens: Math.max(0, input - counted.input),
              outputTokens: Math.max(0, (u.output_tokens ?? 0) - counted.output),
              cachedInputTokens: Math.max(0, (u.cache_read_input_tokens ?? 0) - counted.cached),
            };
            if (delta.inputTokens || delta.outputTokens) {
              req.onMessage?.({ model, text: "", thinking: "", usage: delta, final: true });
            }
          }
        }
      };

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buf += chunk;
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) onLine(line);
        }
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-4000);
      });
      child.on("error", (err) => finish(new Error(`claude-code could not start: ${err.message}`)));
      child.on("close", (code) => {
        if (buf.trim()) onLine(buf.trim());
        const r = result as {
          subtype?: string;
          is_error?: boolean;
          result?: string;
          num_turns?: number;
        } | null;
        if (!r) {
          finish(
            new Error(
              `claude-code exited (${code ?? "signal"}) without a result: ${stderr.trim().slice(-500) || "no output"}`,
            ),
          );
        } else if (r.subtype === "error_max_turns") {
          finish(new Error(`step limit (${req.maxTurns}) reached without completing the task`));
        } else if (r.is_error || (r.subtype && r.subtype !== "success")) {
          finish(
            new Error(
              `claude-code ${r.subtype ?? "error"}: ${String(r.result ?? stderr).slice(0, 500)}`,
            ),
          );
        } else {
          finish(null, { text: String(r.result ?? ""), turns: r.num_turns ?? seen.size });
        }
      });

      child.stdin.on("error", () => {}); // the CLI may exit before reading it all
      child.stdin.end(req.prompt);
    });
  }
}

function toQuota(raw: unknown): QuotaInfo | null {
  const info = raw as {
    status?: string;
    unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number }>;
  } | null;
  if (!info) return null;
  const win = (w?: { utilization?: number; resetsAt?: number }) =>
    w && typeof w.utilization === "number"
      ? { utilization: w.utilization, resetsAt: w.resetsAt ?? 0 }
      : undefined;
  return {
    status: info.status ?? "unknown",
    fiveHour: win(info.unifiedWindows?.five_hour),
    sevenDay: win(info.unifiedWindows?.seven_day),
  };
}

const versionKey = (dir: string) =>
  (/(\d+)\.(\d+)\.(\d+)/.exec(dir)?.slice(1) ?? ["0", "0", "0"]).map(Number);

/** Locate the `claude` CLI: OFFICE_CLAUDE_BIN, then PATH, then the binary that
 *  ships inside the VS Code / Cursor extension (newest version first). */
export function findClaudeBin(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.OFFICE_CLAUDE_BIN) return env.OFFICE_CLAUDE_BIN;
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, process.platform === "win32" ? "claude.exe" : "claude");
    if (fs.existsSync(p)) return p;
  }
  const home = os.homedir();
  for (const root of [".vscode/extensions", ".vscode-insiders/extensions", ".cursor/extensions"]) {
    let dirs: string[];
    try {
      dirs = fs
        .readdirSync(path.join(home, root))
        .filter((d) => d.startsWith("anthropic.claude-code-"));
    } catch {
      continue;
    }
    dirs.sort((a, b) => {
      const [x, y] = [versionKey(a), versionKey(b)];
      return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
    });
    for (const d of dirs) {
      const p = path.join(home, root, d, "resources", "native-binary", "claude");
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}
