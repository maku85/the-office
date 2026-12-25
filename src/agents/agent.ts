import { randomUUID } from "node:crypto";
import { config, type ModelTier } from "../config.ts";
import type { ChatMessage, Provider } from "../llm/provider.ts";
import { toToolSpecs, type Tool, type ToolContext } from "../tools/index.ts";
import { costOf } from "../llm/pricing.ts";
import { executeTool } from "../tools/exec.ts";
import { mcpBridge } from "../mcp/bridge.ts";

/** A short label for a task prompt (its first line) — what `agent_state.task`
 *  carries. Prompts run to thousands of characters with the project context,
 *  and the UI redraws every label every frame. */
function taskLabel(task: string): string {
  const line = task.split("\n").find((l) => l.trim()) ?? "";
  const flat = line.replace(/\s+/g, " ").trim();
  return flat.length > 100 ? `${flat.slice(0, 99)}…` : flat;
}

/** Appended to the brief of an agent whose loop runs in Claude Code. */
const MCP_NOTE = `Your tools are the office's tools, served by the MCP server "office" — in
your tool list they are named mcp__office__<tool> (e.g. mcp__office__write_file).
They are the only tools you have: use them for every file operation, with paths
relative to the workspace root.`;
import type { Bus } from "../orchestrator/bus.ts";
import type { PermissionBroker } from "../orchestrator/permissions.ts";

/** The same tool call (name + args) failing this many times in a row ends the turn. */
const SAME_FAIL_LIMIT = 3;
import type { OfficeEvent } from "../shared/events.ts";

export interface AgentOptions {
  id: string;
  role: string;
  /** One line the manager sees when deciding who to assign work to. */
  blurb: string;
  desk: string;
  systemPrompt: string;
  tools: Tool[];
  provider: Provider;
  bus: Bus;
  broker: PermissionBroker;
  workspace: string;
  /** Relative dirs this agent may write to; empty means read-only. */
  writeRoots?: string[];
  /** Tool-loop budget for this agent; unset = config.maxIterations. */
  maxTurns?: number;
  /** the tier `provider` serves (the role's default) */
  tier?: ModelTier;
  /** Resolves another tier's provider, so one task can run on a bigger or
   *  smaller model than the role's default. Unset = always `provider`
   *  (e.g. a role pinned with OFFICE_MODEL_<ROLE>). */
  providerFor?: (tier: ModelTier) => Provider;
}

/** Per-run overrides the office passes with a task. */
export interface RunOptions {
  /** run on this tier instead of the role's default (the manager's pick) */
  tier?: "heavy" | "light";
  /** a rework / retry attempt: a light-tier run moves up to heavy */
  escalate?: boolean;
}

/** The slice of an agent the {@link Office} depends on (so it can be faked in tests). */
export interface AgentLike {
  id: string;
  describe(): string;
  runTask(task: string, workspace?: string, opts?: RunOptions): Promise<string>;
}

/**
 * One worker in the office. Owns a conversation with the model and a
 * think → act → observe loop. Emits {@link OfficeEvent}s at every step;
 * it does not know or care that those drive an animation.
 */
export class Agent implements AgentLike {
  private readonly opts: AgentOptions;
  /** model the UI currently shows for this agent */
  private shownModel: string;
  /** running totals since the office started (the agent card's cost line) */
  private readonly total = { inputTokens: 0, outputTokens: 0, costUsd: 0, priced: false, turns: 0 };

  constructor(opts: AgentOptions) {
    this.opts = opts;
    this.shownModel = opts.provider.model;
  }

  /** The provider for one run: the requested tier (escalated on rework: a step, or to top)
   *  when this agent can switch tiers, else its own provider. */
  private providerForRun(run: RunOptions): Provider {
    const { providerFor, tier: own } = this.opts;
    if (!providerFor) return this.opts.provider;
    let tier: ModelTier | undefined = run.tier ?? own;
    if (run.escalate && config.escalateToTop) tier = "top";
    else if (run.escalate && tier === "light") tier = "heavy";
    return tier && tier !== own ? providerFor(tier) : this.opts.provider;
  }

  get id(): string {
    return this.opts.id;
  }

  get role(): string {
    return this.opts.role;
  }

  /** `bob (developer): writes code, files, runs shell` */
  describe(): string {
    return `${this.opts.id} (${this.opts.role}): ${this.opts.blurb}`;
  }

  /** Announce this agent to any connected office UI. */
  register(): void {
    this.emit({
      type: "agent_registered",
      agent: this.opts.id,
      role: this.opts.role,
      desk: this.opts.desk,
      model: this.opts.provider.label,
    });
    this.emit({ type: "agent_state", agent: this.opts.id, state: "idle" });
  }

  private emit(event: OfficeEvent): void {
    this.opts.bus.emit(event);
  }

  /** Tally one model reply and emit `agent_turn` (tokens, cost, reasoning). */
  private recordTurn(
    label: string,
    turn: number,
    reply: ChatMessage,
    add: (u: NonNullable<ChatMessage["usage"]>, cost: number | undefined) => void,
    newTurn = true,
  ): void {
    const u = reply.usage ?? { inputTokens: 0, outputTokens: 0 };
    const cost = costOf(label, u.inputTokens, u.outputTokens, u.cachedInputTokens);
    add(u, cost);
    const t = this.total;
    t.inputTokens += u.inputTokens;
    t.outputTokens += u.outputTokens;
    if (newTurn) t.turns++;
    if (cost !== undefined) {
      t.costUsd += cost;
      t.priced = true;
    }
    const cap = (s: string | undefined, n: number) => {
      const v = s?.trim();
      return v ? (v.length > n ? `${v.slice(0, n)}…` : v) : undefined;
    };
    this.emit({
      type: "agent_turn",
      agent: this.opts.id,
      model: label,
      turn,
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      cachedInputTokens: u.cachedInputTokens || undefined,
      costUsd: cost,
      thinking: cap(reply.thinking, 4000),
      text: cap(reply.content, 1500),
      total: {
        inputTokens: t.inputTokens,
        outputTokens: t.outputTokens,
        costUsd: t.priced ? t.costUsd : undefined,
        turns: t.turns,
      },
    });
  }

  /** `workspace` overrides the agent's default root (a goal worktree). */
  async runTask(task: string, workspace?: string, run: RunOptions = {}): Promise<string> {
    const { id, bus, broker, tools } = this.opts;
    const provider = this.providerForRun(run);
    const label = taskLabel(task);
    const ctx: ToolContext = {
      agent: id,
      bus,
      broker,
      workspace: workspace ?? this.opts.workspace,
      writeRoots: this.opts.writeRoots ?? [],
    };
    const toolSpec = toToolSpecs(tools);

    const messages: ChatMessage[] = [
      { role: "system", content: this.opts.systemPrompt },
      { role: "user", content: task },
    ];

    this.emit({ type: "agent_state", agent: id, state: "thinking", task: label });
    this.emit({
      type: "log",
      agent: id,
      level: "info",
      text: `task: ${task.length > 400 ? `${task.slice(0, 400)}…` : task}`,
    });
    if (provider.model !== this.shownModel) {
      this.shownModel = provider.model;
      this.emit({ type: "agent_model", agent: id, model: provider.model, reason: "tier" });
    }

    const startedAt = Date.now();
    let inTok = 0;
    let outTok = 0;
    let cachedTok = 0;
    let taskCost: number | undefined;
    let turnsRun = 0;
    const emitUsage = () =>
      this.emit({
        type: "usage",
        agent: id,
        model: provider.label,
        inputTokens: inTok,
        outputTokens: outTok,
        cachedInputTokens: cachedTok || undefined,
        costUsd: taskCost,
        ms: Date.now() - startedAt,
        turns: turnsRun,
      });

    const stepLimit = this.opts.maxTurns ?? config.maxIterations;
    let activeModel = provider.model;
    let emptyReplies = 0;
    let lastFail = "";
    let failStreak = 0;
    try {
      // a runtime with its own tool loop (Claude Code): hand over the task and
      // serve this agent's tools over MCP
      if (provider.runAgent) {
        const token = mcpBridge.open({ tools, ctx });
        try {
          const run = await provider.runAgent({
            system: `${this.opts.systemPrompt}\n\n${MCP_NOTE}`,
            prompt: task,
            cwd: ctx.workspace,
            mcpUrl: tools.length ? `http://127.0.0.1:${config.port}/mcp/${token}` : undefined,
            maxTurns: stepLimit,
            onMessage: (m) => {
              const newTurn = !!m.usage && !m.final;
              if (newTurn) turnsRun++;
              this.recordTurn(
                `${provider.label.split(":")[0]}:${m.model}`,
                turnsRun,
                { role: "assistant", content: m.text, thinking: m.thinking, usage: m.usage },
                (u, cost) => {
                  inTok += u.inputTokens;
                  outTok += u.outputTokens;
                  cachedTok += u.cachedInputTokens ?? 0;
                  if (cost !== undefined) taskCost = (taskCost ?? 0) + cost;
                },
                newTurn,
              );
              this.emit({ type: "agent_state", agent: id, state: "thinking", task: label });
            },
            onQuota: (q) => this.emit({ type: "quota", source: "claude-code", ...q }),
          });
          const summary = run.text.trim() || "(no output produced)";
          this.emit({ type: "agent_message", agent: id, target: "all", text: summary });
          this.emit({ type: "agent_state", agent: id, state: "done", progress: 1 });
          this.emit({ type: "log", agent: id, level: "info", text: "task complete" });
          return summary;
        } catch (err) {
          this.emit({ type: "agent_state", agent: id, state: "idle" });
          throw err;
        } finally {
          mcpBridge.close(token);
        }
      }

      for (let turn = 0; turn < stepLimit; turn++) {
        turnsRun = turn + 1;
        const reply = await provider.chat(messages, toolSpec);
        messages.push(reply);
        this.recordTurn(provider.label, turnsRun, reply, (u, cost) => {
          inTok += u.inputTokens;
          outTok += u.outputTokens;
          cachedTok += u.cachedInputTokens ?? 0;
          if (cost !== undefined) taskCost = (taskCost ?? 0) + cost;
        });

        // a failover chain may have moved on to the next model mid-call
        if (provider.model !== activeModel) {
          activeModel = this.shownModel = provider.model;
          this.emit({
            type: "agent_model",
            agent: id,
            model: activeModel,
            reason: provider.lastSwitchReason ?? "error",
          });
          this.emit({
            type: "log",
            agent: id,
            level: "warn",
            text: `switched to ${activeModel} (${provider.lastSwitchReason ?? "error"})`,
          });
        }

        if (reply.thinking) {
          this.emit({
            type: "log",
            agent: id,
            level: "info",
            text: `thinking: ${reply.thinking.slice(0, 240)}`,
          });
        }

        const calls = reply.tool_calls ?? [];

        if (calls.length === 0) {
          const text = reply.content?.trim();
          // An empty answer with no tool call is not "done" — prod once per stall.
          if (!text && emptyReplies < 2) {
            emptyReplies++;
            messages.push({
              role: "user",
              content:
                "You returned nothing. Either call a tool to make real progress on the task, " +
                "or, only if it is genuinely finished, reply with a concrete summary of what you produced.",
            });
            continue;
          }
          const summary = text || "(no output produced)";
          this.emit({ type: "agent_message", agent: id, target: "all", text: summary });
          this.emit({ type: "agent_state", agent: id, state: "done", progress: 1 });
          this.emit({ type: "log", agent: id, level: "info", text: "task complete" });
          return summary;
        }

        for (const call of calls) {
          // written back into the history's assistant turn, so the tool result's id
          // matches its call if failover later replays this history to a cloud model
          const callId = (call.id ??= randomUUID());
          const name = call.function.name;
          const { ok, output } = await executeTool(
            tools,
            name,
            call.function.arguments ?? {},
            ctx,
            callId,
          );
          messages.push({ role: "tool", tool_name: name, tool_call_id: callId, content: output });
          // a small model can retry one failing call until the step limit; cut it short
          const sig = `${name} ${JSON.stringify(call.function.arguments ?? {})}`;
          failStreak = !ok && sig === lastFail ? failStreak + 1 : ok ? 0 : 1;
          lastFail = ok ? "" : sig;
          if (failStreak >= SAME_FAIL_LIMIT) {
            throw new Error(
              `repeated the same failing ${name} call ${SAME_FAIL_LIMIT} times: ${output.slice(0, 200)}`,
            );
          }
        }

        this.emit({ type: "agent_state", agent: id, state: "thinking", task: label });
      }

      this.emit({
        type: "log",
        agent: id,
        level: "warn",
        text: `hit the ${stepLimit}-step limit without finishing`,
      });
      this.emit({ type: "agent_state", agent: id, state: "idle" });
      throw new Error(`step limit (${stepLimit}) reached without completing the task`);
    } finally {
      emitUsage();
    }
  }
}
