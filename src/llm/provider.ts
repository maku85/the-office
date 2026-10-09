/**
 * Provider-neutral chat interface. Agents talk to a {@link Provider}; the office
 * doesn't care whether it is Ollama, an OpenAI-compatible endpoint, or anything
 * else. Message and tool shapes follow the Ollama flavour (arguments as parsed
 * objects); each provider translates at its own boundary.
 */

export interface ToolFunctionSpec {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ProviderToolCall {
  id?: string;
  function: {
    name: string;
    /** Always a parsed object by the time the agent loop sees it. */
    arguments: Record<string, unknown>;
  };
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** present on assistant turns that call tools */
  tool_calls?: ProviderToolCall[];
  /** links a role:"tool" result to its call (Ollama style) */
  tool_name?: string;
  /** links a role:"tool" result to its call (OpenAI style) */
  tool_call_id?: string;
  /** present on assistant turns when the model exposes its thinking */
  thinking?: string;
  /** A provider's own reply blocks, echoed back verbatim on the next call to the
   *  same provider (Anthropic needs its thinking / fallback blocks returned
   *  unchanged). Other providers ignore it. */
  raw?: { provider: string; content: unknown };
  /** token counts for this one exchange, when the provider reports them */
  usage?: {
    /** every input token, cached or not */
    inputTokens: number;
    outputTokens: number;
    /** the part of `inputTokens` served from the provider's prompt cache */
    cachedInputTokens?: number;
  };
}

/** Subscription quota as Claude Code reports it (utilization 0..1). */
export interface QuotaInfo {
  status: string;
  fiveHour?: { utilization: number; resetsAt: number };
  sevenDay?: { utilization: number; resetsAt: number };
}

/** A whole agent turn handed to a runtime that owns its own tool loop. */
export interface AgentRunRequest {
  system: string;
  prompt: string;
  /** working directory (the goal's worktree) */
  cwd: string;
  /** MCP endpoint serving this agent's office tools; absent = no tools */
  mcpUrl?: string;
  maxTurns: number;
  /** each model message as it streams in (text, reasoning, usage once per message) */
  onMessage?(m: {
    model: string;
    text: string;
    thinking: string;
    usage?: ChatMessage["usage"];
    /** a usage-only correction at the end of the run, not a new model turn */
    final?: boolean;
  }): void;
  onQuota?(q: QuotaInfo): void;
}

export interface AgentRunResult {
  /** the final answer */
  text: string;
  turns: number;
}

export interface Provider {
  /** Short identifier for logs / the UI, e.g. `ollama:qwen3:8b`. For a failover
   *  chain this reflects the *currently active* model. */
  readonly label: string;
  readonly model: string;
  /** Why the active model last changed — set by a failover chain, read by the
   *  agent to emit an `agent_model` event. Undefined for a plain provider. */
  readonly lastSwitchReason?: "budget" | "quota" | "error";
  chat(messages: ChatMessage[], tools?: ToolFunctionSpec[]): Promise<ChatMessage>;
  /** Present on runtimes that run the tool loop themselves (Claude Code): the
   *  agent hands over the whole task and serves its tools over MCP. */
  runAgent?(req: AgentRunRequest): Promise<AgentRunResult>;
}
