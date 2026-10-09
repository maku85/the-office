import { config, type ModelTier } from "../config.ts";
import { OllamaProvider } from "./ollama.ts";
import { CloudProvider } from "./cloud.ts";
import { AnthropicProvider } from "./anthropic.ts";
import { ClaudeCodeProvider, findClaudeBin } from "./claudecode.ts";
import { FailoverProvider } from "./failover.ts";
import type { ChatMessage, Provider, ToolFunctionSpec } from "./provider.ts";

export type { Provider, ChatMessage, ToolFunctionSpec } from "./provider.ts";
export { OllamaProvider } from "./ollama.ts";
export { CloudProvider } from "./cloud.ts";
export { AnthropicProvider } from "./anthropic.ts";
export { ClaudeCodeProvider } from "./claudecode.ts";
export { FailoverProvider } from "./failover.ts";

const ROUTE = /^(cloud|openai|anthropic|claude-code):(.+)$/;
const EFFORT = /@(none|minimal|low|medium|high|xhigh|max)$/;

/** Split a cloud spec `<route>:<model>[@effort]`. Null for a local Ollama model. */
export function parseSpec(spec: string): {
  route: "cloud" | "openai" | "anthropic" | "claude-code";
  model: string;
  effort?: string;
} | null {
  const m = ROUTE.exec(spec.trim());
  if (!m) return null;
  const effort = EFFORT.exec(m[2])?.[1];
  return {
    route: m[1] as "cloud" | "openai" | "anthropic" | "claude-code",
    model: effort ? m[2].slice(0, -(effort.length + 1)) : m[2],
    effort,
  };
}

/** Strip the routing prefix and any `@effort` — leaves the bare model id. */
export const bareModel = (spec: string): string => parseSpec(spec)?.model ?? spec;

const TRANSIENT =
  /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|fetch failed|socket hang up|network|\b(500|502|503|504|529)\b|overloaded|timed out|timeout/i;
const RATE_LIMITED = /\b429\b|rate.?limit|too many requests/i;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Wrap a provider so transient failures retry. 5xx / network errors get a few
 * exponential-backoff attempts (`tries`). A 429 is treated as "slow down, not
 * broken": we wait the server's hinted delay (`try again in Ns` / `Retry-After`,
 * capped at 30s) and keep going until `rateLimitMaxWaitMs` of total waiting is
 * spent — so a tight free-tier TPM budget just paces the office instead of
 * failing the task.
 */
export function withRetry(provider: Provider, tries = config.llmRetries): Provider {
  if (tries <= 1) return provider;
  return {
    label: provider.label,
    model: provider.model,
    async chat(messages: ChatMessage[], tools?: ToolFunctionSpec[]) {
      let attempt = 0;
      let waited = 0;
      for (;;) {
        attempt++;
        try {
          return await provider.chat(messages, tools);
        } catch (err) {
          const msg = String((err as Error).message);
          const limited = RATE_LIMITED.test(msg);
          if (!limited && !TRANSIENT.test(msg)) throw err;

          if (limited) {
            if (waited >= config.rateLimitMaxWaitMs) throw err;
            const hint = msg.match(/(?:try again in|retry-after[:\s]+)\s*([\d.]+)\s*(m?s)?/i);
            let ms = hint
              ? Math.ceil(parseFloat(hint[1]) * (hint[2] === "ms" ? 1 : 1000)) + 500
              : 2000 * attempt;
            ms = Math.min(ms, 30_000);
            console.warn(
              `[llm] ${provider.label} rate-limited — waiting ${(ms / 1000).toFixed(1)}s`,
            );
            await sleep(ms);
            waited += ms;
          } else {
            if (attempt >= tries) throw err;
            await sleep(400 * 2 ** (attempt - 1));
          }
        }
      }
    },
  };
}

/** Resolve one model spec to a retry-wrapped base provider:
 *  `anthropic:<model>` → the native Messages API (OFFICE_ANTHROPIC_API_KEY),
 *  `openai:<model>` → OpenAI (OFFICE_OPENAI_API_KEY, no temperature sent),
 *  `cloud:<model>` → any OpenAI-compatible API (OFFICE_CLOUD_BASE_URL + _KEY),
 *  `claude-code:<model>` → the local Claude Code CLI on your subscription,
 *  anything else → a local Ollama model. A trailing `@effort` sets the
 *  reasoning effort on the cloud routes. */
function resolveOne(spec: string): Provider {
  const s = parseSpec(spec);
  if (!s) {
    return withRetry(
      new OllamaProvider({
        host: config.ollamaHost,
        model: spec,
        think: config.think,
        keepAlive: config.ollamaKeepAlive,
      }),
    );
  }
  if (s.route === "claude-code") {
    const bin = config.claudeBin || findClaudeBin();
    if (!bin) {
      throw new Error(
        `model "${spec}" needs the Claude Code CLI — install it (and run \`claude\` once to log in) or set OFFICE_CLAUDE_BIN`,
      );
    }
    // no withRetry: the CLI retries on its own, and the wrapper would hide runAgent
    return new ClaudeCodeProvider({
      bin,
      model: s.model,
      effort: s.effort,
      timeoutMs: config.claudeTimeoutMs,
    });
  }
  if (s.route === "anthropic") {
    if (!config.anthropicApiKey) {
      throw new Error(`model "${spec}" needs OFFICE_ANTHROPIC_API_KEY (or ANTHROPIC_API_KEY)`);
    }
    return withRetry(
      new AnthropicProvider({
        baseUrl: config.anthropicBaseUrl,
        apiKey: config.anthropicApiKey,
        model: s.model,
        effort: s.effort,
        maxTokens: config.maxOutputTokens,
        fallbacks: config.anthropicFallbacks,
        thinkingDisplay: config.thinkingDisplay,
      }),
    );
  }
  if (s.route === "openai") {
    if (!config.openaiApiKey) {
      throw new Error(`model "${spec}" needs OFFICE_OPENAI_API_KEY (or OPENAI_API_KEY)`);
    }
    return withRetry(
      new CloudProvider({
        name: "openai",
        baseUrl: config.openaiBaseUrl,
        apiKey: config.openaiApiKey,
        model: s.model,
        temperature: null,
        reasoningEffort: s.effort,
      }),
    );
  }
  if (!config.cloudApiKey) {
    throw new Error(`model "${spec}" needs OFFICE_CLOUD_API_KEY to be set`);
  }
  return withRetry(
    new CloudProvider({
      baseUrl: config.cloudBaseUrl,
      apiKey: config.cloudApiKey,
      model: s.model,
      reasoningEffort: s.effort,
    }),
  );
}

/**
 * A cache of providers keyed by the model spec, each wrapped with retry. Roles
 * that name the same spec share one instance. A `|`-separated spec
 * (`cloud:gemini-2.5-flash|qwen3:8b`) becomes a {@link FailoverProvider} that
 * walks the chain on quota / budget exhaustion; a single model has no wrapper.
 */
export function makeProviderPool(): (spec: string) => Provider {
  const cache = new Map<string, Provider>();
  return (spec: string): Provider => {
    let p = cache.get(spec);
    if (!p) {
      const parts = spec
        .split("|")
        .map((s) => s.trim())
        .filter(Boolean);
      if (parts.length > 1 && parts.some((m) => m.startsWith("claude-code:"))) {
        throw new Error(`"${spec}": claude-code models can't be part of a failover chain`);
      }
      p =
        parts.length > 1
          ? new FailoverProvider(
              parts.map((m) => ({ provider: resolveOne(m), model: bareModel(m) })),
            )
          : resolveOne(parts[0] ?? spec);
      cache.set(spec, p);
    }
    return p;
  };
}

/** The model spec a tier maps to (config.modelTop / modelHeavy / modelLight). */
export function modelForTier(tier: ModelTier): string {
  return tier === "top"
    ? config.modelTop
    : tier === "heavy"
      ? config.modelHeavy
      : config.modelLight;
}

/** Which model a role runs on: explicit OFFICE_MODEL_<ROLE> override, then the
 *  role's tier, then the global default. */
export function modelForRole(roleKey: string, tier?: ModelTier): string {
  if (config.roleModels[roleKey]) return config.roleModels[roleKey];
  return tier ? modelForTier(tier) : config.model;
}

/**
 * The manager's provider: the OpenAI-compatible cloud API when
 * `OFFICE_MANAGER_PROVIDER=cloud`, otherwise whatever the pool resolves for an
 * explicit `OFFICE_MODEL_MANAGER` / legacy `OFFICE_MANAGER_MODEL` (either may be
 * a cloud spec), else the top tier (= heavy unless OFFICE_MODEL_TOP / a profile).
 */
export function buildManagerProvider(pool: (model: string) => Provider): Provider {
  if (config.managerProvider === "cloud") {
    if (!config.cloudApiKey) {
      throw new Error("OFFICE_MANAGER_PROVIDER=cloud requires OFFICE_CLOUD_API_KEY to be set");
    }
    return withRetry(
      new CloudProvider({
        baseUrl: config.cloudBaseUrl,
        apiKey: config.cloudApiKey,
        model: config.managerModel || config.model,
      }),
    );
  }
  return pool(config.roleModels.manager || config.managerModel || config.modelTop);
}
