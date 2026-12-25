import { config } from "../config.ts";
import type { ChatMessage, Provider, ProviderToolCall, ToolFunctionSpec } from "./provider.ts";

export interface AnthropicOptions {
  /** e.g. https://api.anthropic.com/v1 */
  baseUrl: string;
  apiKey: string;
  model: string;
  /** `output_config.effort` (low · medium · high · xhigh · max); unset = model default */
  effort?: string;
  /** max_tokens per reply (required by the API) */
  maxTokens: number;
  /** opt into the server-side refusal fallback (Opus / Sonnet / Fable only) */
  fallbacks?: boolean;
  /** "summarized" asks adaptive-thinking models for a readable reasoning summary */
  thinkingDisplay?: "summarized" | "omitted";
  /** Injectable for tests. */
  fetchFn?: typeof fetch;
}

interface Block {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: string;
}

interface WireMessage {
  role: "user" | "assistant";
  content: string | Block[];
}

const FALLBACK_MODELS = /opus|sonnet|fable/i;
/** models on adaptive thinking (Opus / Sonnet 4.6+, Haiku 5+, Fable, Mythos) —
 *  the only ones that take `thinking.display` */
const ADAPTIVE_MODELS = /claude-(?:(?:opus|sonnet)-(?:4-[6-9]|[5-9])|haiku-[5-9]|fable|mythos)/i;

/**
 * Claude via the native Messages API (`POST /v1/messages`) — raw fetch, like
 * {@link CloudProvider}, so the office keeps `ws` as its only dependency.
 *
 * - system turns go to the top-level `system` field; tool results are folded
 *   into one user message of `tool_result` blocks per assistant turn;
 * - the reply's own blocks (thinking, fallback markers) ride along in
 *   `ChatMessage.raw` and are sent back unchanged, which the API requires;
 * - top-level `cache_control` caches the growing agent-loop prefix;
 * - no temperature / forced tool_choice (current models reject both).
 */
export class AnthropicProvider implements Provider {
  readonly model: string;
  readonly label: string;
  private readonly opts: AnthropicOptions;
  private readonly fetchFn: typeof fetch;

  constructor(opts: AnthropicOptions) {
    this.opts = { ...opts, baseUrl: opts.baseUrl.replace(/\/$/, "") };
    this.model = opts.model;
    this.label = `anthropic:${opts.model}`;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  async chat(messages: ChatMessage[], tools?: ToolFunctionSpec[]): Promise<ChatMessage> {
    const system = messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");
    const body: Record<string, unknown> = {
      model: this.model,
      max_tokens: this.opts.maxTokens,
      messages: toAnthropic(messages),
      cache_control: { type: "ephemeral" },
    };
    if (system) body.system = system;
    if (tools?.length) {
      body.tools = tools.map((t) => ({
        name: t.function.name,
        description: t.function.description,
        input_schema: t.function.parameters,
      }));
    }
    if (this.opts.effort) body.output_config = { effort: this.opts.effort };
    if (this.opts.thinkingDisplay === "summarized" && ADAPTIVE_MODELS.test(this.model)) {
      body.thinking = { type: "adaptive", display: "summarized" };
    }

    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-api-key": this.opts.apiKey,
      "anthropic-version": "2023-06-01",
    };
    if (this.opts.fallbacks && FALLBACK_MODELS.test(this.model)) {
      headers["anthropic-beta"] = "server-side-fallback-2026-07-01";
      body.fallbacks = "default";
    }

    const res = await this.fetchFn(`${this.opts.baseUrl}/messages`, {
      method: "POST",
      signal: AbortSignal.timeout(config.llmTimeoutMs),
      headers,
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`anthropic ${res.status}: ${await res.text()}`);
    }
    const json = (await res.json()) as {
      content?: Block[];
      stop_reason?: string;
      stop_details?: { category?: string | null; explanation?: string } | null;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      };
    };
    if (json.stop_reason === "refusal") {
      const d = json.stop_details;
      throw new Error(
        `anthropic refusal (${d?.category ?? "unspecified"})${d?.explanation ? `: ${d.explanation}` : ""}`,
      );
    }
    return fromAnthropic(json.content ?? [], json.usage);
  }
}

/** Translate the office's message list into Messages API turns. */
export function toAnthropic(messages: ChatMessage[]): WireMessage[] {
  const out: WireMessage[] = [];
  /** tool_use ids of the last assistant turn not yet answered */
  let pending: string[] = [];

  for (const m of messages) {
    if (m.role === "system") continue;

    if (m.role === "assistant") {
      let content: Block[];
      if (m.raw?.provider === "anthropic" && Array.isArray(m.raw.content)) {
        content = m.raw.content as Block[];
      } else {
        content = [];
        if (m.content) content.push({ type: "text", text: m.content });
        m.tool_calls?.forEach((tc, i) =>
          content.push({
            type: "tool_use",
            id: tc.id ?? `toolu_${out.length}_${i}`,
            name: tc.function.name,
            input: tc.function.arguments ?? {},
          }),
        );
        if (!content.length) content.push({ type: "text", text: "(no output)" });
      }
      pending = content.filter((b) => b.type === "tool_use").map((b) => b.id!);
      out.push({ role: "assistant", content });
      continue;
    }

    if (m.role === "tool") {
      // match by id; a result whose id we don't know (history built by another
      // provider) takes the next unanswered call in order
      let id = m.tool_call_id;
      if (!id || !pending.includes(id)) id = pending[0] ?? id ?? "toolu_0";
      pending = pending.filter((p) => p !== id);
      const block: Block = {
        type: "tool_result",
        tool_use_id: id,
        content: m.content || "(empty)",
      };
      const prev = out[out.length - 1];
      if (
        prev?.role === "user" &&
        Array.isArray(prev.content) &&
        prev.content.every((b) => b.type === "tool_result")
      ) {
        prev.content.push(block);
      } else {
        out.push({ role: "user", content: [block] });
      }
      continue;
    }

    out.push({ role: "user", content: m.content });
  }
  return out;
}

function fromAnthropic(
  content: Block[],
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  },
): ChatMessage {
  const text = content
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("");
  const thinking = content
    .filter((b) => b.type === "thinking" && b.thinking)
    .map((b) => b.thinking)
    .join("\n");
  const calls: ProviderToolCall[] = content
    .filter((b) => b.type === "tool_use")
    .map((b) => ({
      id: b.id,
      function: {
        name: b.name ?? "",
        arguments:
          b.input && typeof b.input === "object" ? (b.input as Record<string, unknown>) : {},
      },
    }));
  const message: ChatMessage = {
    role: "assistant",
    content: text,
    raw: { provider: "anthropic", content },
  };
  if (calls.length) message.tool_calls = calls;
  if (thinking) message.thinking = thinking;
  if (usage) {
    message.usage = {
      inputTokens:
        (usage.input_tokens ?? 0) +
        (usage.cache_read_input_tokens ?? 0) +
        (usage.cache_creation_input_tokens ?? 0),
      outputTokens: usage.output_tokens ?? 0,
      cachedInputTokens: usage.cache_read_input_tokens ?? 0,
    };
  }
  return message;
}
