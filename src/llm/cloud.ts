import { config } from "../config.ts";
import type { ChatMessage, Provider, ProviderToolCall, ToolFunctionSpec } from "./provider.ts";

export interface CloudOptions {
  /** e.g. https://api.openai.com/v1, https://api.groq.com/openai/v1,
   *  https://openrouter.ai/api/v1, http://localhost:1234/v1 */
  baseUrl: string;
  apiKey: string;
  model: string;
  /** label prefix, e.g. `openai` → `openai:gpt-5.6-sol` (default `cloud`) */
  name?: string;
  /** sampling temperature; `null` = don't send one (reasoning models reject it).
   *  Default 0.4. Dropped automatically if the endpoint answers 400 over it. */
  temperature?: number | null;
  /** `reasoning_effort` for reasoning models (minimal · low · medium · high …) */
  reasoningEffort?: string;
  /** Injectable for tests. */
  fetchFn?: typeof fetch;
}

interface OAIToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface OAIMessage {
  role: string;
  content: string | null;
  /** reasoning text some compatible servers return (DeepSeek, OpenRouter, vLLM…) */
  reasoning_content?: string;
  reasoning?: string;
  tool_calls?: OAIToolCall[];
  tool_call_id?: string;
  name?: string;
}

/**
 * Any OpenAI-compatible /chat/completions endpoint — the de-facto wire format
 * spoken by OpenAI, Groq, Gemini's compat endpoint, OpenRouter (incl. Claude),
 * LM Studio, vLLM, llama.cpp, Ollama's own /v1. The "OAI*" shapes below just
 * name that protocol, not the vendor. Handy for running a role (or the manager)
 * on a cloud model while the rest stay local.
 */
export class CloudProvider implements Provider {
  readonly model: string;
  readonly label: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchFn: typeof fetch;
  private temperature: number | null;
  private readonly reasoningEffort?: string;

  constructor(opts: CloudOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, "");
    this.apiKey = opts.apiKey;
    this.model = opts.model;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.label = `${opts.name ?? "cloud"}:${opts.model}`;
    this.temperature = opts.temperature === undefined ? 0.4 : opts.temperature;
    this.reasoningEffort = opts.reasoningEffort;
  }

  async chat(messages: ChatMessage[], tools?: ToolFunctionSpec[]): Promise<ChatMessage> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages: messages.map(toOpenAI),
    };
    if (this.temperature !== null) body.temperature = this.temperature;
    if (this.reasoningEffort) body.reasoning_effort = this.reasoningEffort;
    if (tools?.length) {
      body.tools = tools;
      body.tool_choice = "auto";
    }

    const post = () =>
      this.fetchFn(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        signal: AbortSignal.timeout(config.llmTimeoutMs),
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
      });
    let res = await post();
    if (!res.ok) {
      const text = await res.text();
      // reasoning models only accept the default temperature — drop it for good
      if (res.status === 400 && "temperature" in body && /temperature/i.test(text)) {
        this.temperature = null;
        delete body.temperature;
        res = await post();
        if (!res.ok) throw new Error(`cloud ${res.status}: ${await res.text()}`);
      } else {
        throw new Error(`cloud ${res.status}: ${text}`);
      }
    }
    const json = (await res.json()) as {
      choices?: Array<{ message: OAIMessage }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    };
    const message = fromOpenAI(json.choices?.[0]?.message);
    if (json.usage) {
      message.usage = {
        inputTokens: json.usage.prompt_tokens ?? 0,
        outputTokens: json.usage.completion_tokens ?? 0,
        cachedInputTokens: json.usage.prompt_tokens_details?.cached_tokens ?? 0,
      };
    }
    return message;
  }
}

function toOpenAI(m: ChatMessage): OAIMessage {
  if (m.role === "tool") {
    return {
      role: "tool",
      content: m.content,
      tool_call_id: m.tool_call_id ?? m.tool_name ?? "call_0",
      name: m.tool_name,
    };
  }
  if (m.role === "assistant" && m.tool_calls?.length) {
    return {
      role: "assistant",
      content: m.content || "",
      tool_calls: m.tool_calls.map((tc, i) => ({
        id: tc.id ?? `call_${i}`,
        type: "function",
        function: {
          name: tc.function.name,
          arguments: JSON.stringify(tc.function.arguments ?? {}),
        },
      })),
    };
  }
  return { role: m.role, content: m.content };
}

function fromOpenAI(m: OAIMessage | undefined): ChatMessage {
  if (!m) return { role: "assistant", content: "" };
  const tool_calls: ProviderToolCall[] | undefined = m.tool_calls?.map((tc) => ({
    id: tc.id,
    function: {
      name: tc.function.name,
      arguments: safeParseObject(tc.function.arguments),
    },
  }));
  const out: ChatMessage = { role: "assistant", content: m.content ?? "", tool_calls };
  const reasoning = m.reasoning_content ?? m.reasoning;
  if (typeof reasoning === "string" && reasoning.trim()) out.thinking = reasoning;
  return out;
}

function safeParseObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
