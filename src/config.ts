import path from "node:path";
import { readFileSync } from "node:fs";

const MODEL = process.env.OFFICE_MODEL ?? "qwen3:8b";

export type ModelTier = "top" | "heavy" | "light";

/** Cloud presets for OFFICE_PROFILE: one model per tier. `top` runs the manager
 *  (plan + verify), `heavy` / `light` the workers. Any OFFICE_MODEL_TOP / _HEAVY /
 *  _LIGHT still wins over the preset. */
export const PROFILES: Record<string, Record<ModelTier, string>> = {
  anthropic: {
    top: "anthropic:claude-opus-5-5",
    heavy: "anthropic:claude-sonnet-5-5",
    light: "anthropic:claude-haiku-5-5",
  },
  openai: {
    top: "openai:gpt-5.6-sol",
    heavy: "openai:gpt-5.6-terra",
    light: "openai:gpt-5.6-luna",
  },
  /** your Claude Pro / Max subscription, through the local Claude Code CLI */
  "claude-code": {
    top: "claude-code:opus",
    heavy: "claude-code:sonnet",
    light: "claude-code:haiku",
  },
};

const PROFILE = (process.env.OFFICE_PROFILE ?? "local").trim().toLowerCase();
if (PROFILE !== "local" && !PROFILES[PROFILE]) {
  console.warn(`[config] unknown OFFICE_PROFILE "${PROFILE}" — using local models`);
}
const preset = PROFILES[PROFILE];

/** Tiers whose OFFICE_MODEL_<TIER> overrides the profile's preset — easy to
 *  leave behind from an older setup, so main.ts warns about each at boot. */
const tierOverrides: Array<{ tier: ModelTier; env: string; value: string; preset: string }> = [];
if (preset) {
  for (const tier of ["top", "heavy", "light"] as const) {
    const env = `OFFICE_MODEL_${tier.toUpperCase()}`;
    const value = process.env[env];
    if (value && value !== preset[tier])
      tierOverrides.push({ tier, env, value, preset: preset[tier] });
  }
}

const MANAGER_REVIEW = new Set(["off", "tasks", "final", "all"]);
const managerReviewEnv = (process.env.OFFICE_MANAGER_REVIEW ?? "").trim().toLowerCase();

/** Optional $/1M-token prices, from OFFICE_PRICING (a JSON file path):
 *  { "gemini-2.5-flash": { "in": 0.30, "out": 2.50, "cached": 0.03 }, … }. Keys
 *  match the model id or the provider-prefixed label; they override the
 *  built-in list in llm/pricing.ts. Unmatched models have no cost. */
let pricing: Record<string, { in: number; out: number; cached?: number }> = {};
if (process.env.OFFICE_PRICING) {
  try {
    pricing = JSON.parse(readFileSync(process.env.OFFICE_PRICING, "utf8"));
  } catch (err) {
    console.warn(`[config] OFFICE_PRICING not loaded: ${(err as Error).message}`);
  }
}

/** Per-role model overrides, e.g. OFFICE_MODEL_DEVELOPER=qwen3:14b. Keyed by the
 *  lowercase role name. OFFICE_MODEL_HEAVY / _LIGHT are the tier maps, not roles. */
const roleModels: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) {
  const m = /^OFFICE_MODEL_([A-Z0-9]+)$/.exec(k);
  if (m && v && m[1] !== "HEAVY" && m[1] !== "LIGHT" && m[1] !== "TOP") {
    roleModels[m[1].toLowerCase()] = v;
  }
}

/** Central configuration, all overridable via env vars. */
export const config = {
  /** HTTP + WebSocket port for the office UI. */
  port: Number(process.env.OFFICE_PORT ?? 4317),
  /** Interface the UI listens on. Loopback by default: anyone who can reach
   *  the socket can submit goals and approve shell commands. */
  host: process.env.OFFICE_HOST || "127.0.0.1",
  /** Ollama server. */
  ollamaHost: process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434",
  /** Default local brain for any role without a tier or explicit override. */
  model: MODEL,
  /** `local` (default), `anthropic` or `openai` — fills the three tiers below
   *  from {@link PROFILES} and turns manager verification on. */
  profile: preset ? PROFILE : "local",
  /** OFFICE_MODEL_TOP / _HEAVY / _LIGHT values that override the profile */
  tierOverrides,
  /** Model tiers. Each role carries a `tier`; this maps it to a model spec. The
   *  manager may also pick `heavy` / `light` per task. Without a profile all
   *  default to `model`, so nothing changes until you set them. Typical 18 GB
   *  setup: OFFICE_MODEL_HEAVY=qwen3:14b, OFFICE_MODEL_LIGHT=qwen3:4b. */
  modelHeavy: process.env.OFFICE_MODEL_HEAVY || preset?.heavy || MODEL,
  modelLight: process.env.OFFICE_MODEL_LIGHT || preset?.light || MODEL,
  /** The manager's tier (plans, reviews, verifies). Defaults to the heavy tier. */
  modelTop: process.env.OFFICE_MODEL_TOP || preset?.top || process.env.OFFICE_MODEL_HEAVY || MODEL,
  /** Per-role overrides (OFFICE_MODEL_<ROLE>), highest precedence. A value may be
   *  a `|`-separated chain, e.g. `cloud:gemini-2.5-flash|qwen3:8b` — the pool
   *  builds a FailoverProvider that walks the chain on quota / budget exhaustion. */
  roleModels,
  /** Token budget per model id, from OFFICE_MODEL_BUDGET="id=tokens,id=tokens".
   *  Applied wherever that id appears in a chain; absent = no cap. Resets on
   *  process restart. */
  modelBudget: (() => {
    const out: Record<string, number> = {};
    for (const pair of (process.env.OFFICE_MODEL_BUDGET ?? "").split(",")) {
      const eq = pair.lastIndexOf("=");
      if (eq < 1) continue;
      const id = pair.slice(0, eq).trim();
      const n = Number(pair.slice(eq + 1));
      if (id && Number.isFinite(n) && n > 0) out[id] = n;
    }
    return out;
  })(),
  /** $/1M-token prices per model (from OFFICE_PRICING). Empty = no cost column. */
  pricing,
  /** Model used for memory embeddings (always local). */
  embedModel: process.env.OFFICE_EMBED_MODEL ?? "nomic-embed-text",
  /** Manager's provider: "local" (Ollama) or "cloud" (any OpenAI-compatible API). */
  managerProvider:
    (process.env.OFFICE_MANAGER_PROVIDER ?? "local") === "cloud"
      ? ("cloud" as const)
      : ("local" as const),
  /** Manager's model. Empty = same as `model`. */
  managerModel: process.env.OFFICE_MANAGER_MODEL ?? "",
  /** OpenAI-compatible API endpoint for `cloud:` models and a `cloud` manager.
   *  Works with OpenAI, Groq, Gemini's compat endpoint, OpenRouter, LM Studio… */
  cloudBaseUrl: process.env.OFFICE_CLOUD_BASE_URL ?? "https://api.openai.com/v1",
  cloudApiKey: process.env.OFFICE_CLOUD_API_KEY ?? "",
  /** OpenAI, for `openai:<model>` specs (reasoning models: no temperature sent). */
  openaiBaseUrl: process.env.OFFICE_OPENAI_BASE_URL ?? "https://api.openai.com/v1",
  openaiApiKey: process.env.OFFICE_OPENAI_API_KEY ?? process.env.OPENAI_API_KEY ?? "",
  /** Anthropic native Messages API, for `anthropic:<model>` specs. */
  anthropicBaseUrl: process.env.OFFICE_ANTHROPIC_BASE_URL ?? "https://api.anthropic.com/v1",
  anthropicApiKey: process.env.OFFICE_ANTHROPIC_API_KEY ?? process.env.ANTHROPIC_API_KEY ?? "",
  /** Opt Opus / Sonnet / Fable requests into Anthropic's server-side refusal
   *  fallback (`fallbacks: "default"`). OFFICE_ANTHROPIC_FALLBACKS=0 to disable. */
  anthropicFallbacks: process.env.OFFICE_ANTHROPIC_FALLBACKS !== "0",
  /** Anthropic reasoning visibility: "summarized" (default — readable summary,
   *  shown in the agent card) or "omitted". Billed the same either way. */
  thinkingDisplay:
    process.env.OFFICE_THINKING_DISPLAY === "omitted"
      ? ("omitted" as const)
      : ("summarized" as const),
  /** Claude Code CLI for `claude-code:` models. Empty = auto-detect (PATH, then
   *  the binary bundled with the VS Code / Cursor extension). */
  claudeBin: process.env.OFFICE_CLAUDE_BIN ?? "",
  /** Hard timeout for one Claude Code task run (ms). */
  claudeTimeoutMs: Math.max(10_000, Number(process.env.OFFICE_CLAUDE_TIMEOUT_MS ?? 1_800_000)),
  /** Hard timeout for one HTTP model call (Ollama chat / embed, cloud, Anthropic),
   *  in ms. Generous: a local model's first load can take minutes. A hung call
   *  then errors with "timeout", which withRetry already retries. */
  llmTimeoutMs: Math.max(10_000, Number(process.env.OFFICE_LLM_TIMEOUT_MS ?? 600_000)),
  /** max_tokens per cloud reply (Anthropic requires one). */
  maxOutputTokens: Math.max(256, Number(process.env.OFFICE_MAX_OUTPUT_TOKENS ?? 16_000)),
  /** How many memories to pull into context per recall. */
  recallK: Number(process.env.OFFICE_RECALL_K ?? 4),
  /** Recall score = wᶜ·cosine + wʳ·recency + wⁱ·importance. From
   *  OFFICE_RECALL_WEIGHTS="0.6,0.2,0.2" (cosine,recency,importance). */
  recallWeights: (() => {
    const p = (process.env.OFFICE_RECALL_WEIGHTS || "0.6,0.2,0.2").split(",").map(Number);
    const pick = (i: number, d: number) => (Number.isFinite(p[i]) ? p[i] : d);
    return { cosine: pick(0, 0.6), recency: pick(1, 0.2), importance: pick(2, 0.2) };
  })(),
  /** Recency weight decays to e⁻¹ after this many days. */
  recallHalfLifeDays: Math.max(0.1, Number(process.env.OFFICE_MEMORY_HALFLIFE ?? 14)),
  /** Reinforce (don't duplicate) a memory ≥ this Jaccard-similar to a recent one
   *  of the same kind/agent. 0 disables the dedup. */
  memoryDedup: Math.min(1, Math.max(0, Number(process.env.OFFICE_MEMORY_DEDUP ?? 0.6))),
  /** Distil recent notes into durable "insight" memories every N goals (0 = never).
   *  Costs one manager LLM call when it fires. */
  reflectEvery: Math.max(0, Number(process.env.OFFICE_REFLECT_EVERY ?? 5)),
  /** Let the model emit <think> traces. Off by default: faster on 18 GB. */
  think: process.env.OFFICE_THINK === "1",
  /** Ollama `keep_alive` (e.g. "0" to unload after each call, "5m" default).
   *  Set "0" when running two big models on a small machine. */
  ollamaKeepAlive: process.env.OFFICE_OLLAMA_KEEP_ALIVE || undefined,
  /** Ollama `num_ctx`. Ollama's own default (4096) silently drops the start of a
   *  longer prompt — system prompt and goal first — and agent prompts pass that
   *  after a few tool turns. 0 = leave it to Ollama. */
  ollamaNumCtx: Math.max(0, Number(process.env.OFFICE_OLLAMA_NUM_CTX ?? 8192) || 0),
  /** Ollama `num_predict`: cap on one reply. A small model stuck repeating itself
   *  otherwise runs until the context is full (minutes at local speed). 0 = no cap. */
  ollamaNumPredict: Math.max(0, Number(process.env.OFFICE_OLLAMA_NUM_PREDICT ?? 4096) || 0),
  /** Root of the "company" filesystem. Agents can only touch paths inside this. */
  workspace: path.resolve(process.env.OFFICE_WORKSPACE ?? path.join(process.cwd(), "workspace")),
  /** SQLite file for the persistent office memory. */
  memoryDb: path.resolve(
    process.env.OFFICE_MEMORY_DB ??
      path.join(
        process.env.OFFICE_WORKSPACE ?? path.join(process.cwd(), "workspace"),
        ".office",
        "memory.db",
      ),
  ),
  /** Append-only audit log of state changes. OFFICE_AUDIT=0 to disable. */
  audit: process.env.OFFICE_AUDIT !== "0",
  auditDb: path.resolve(
    process.env.OFFICE_AUDIT_DB ??
      path.join(
        process.env.OFFICE_WORKSPACE ?? path.join(process.cwd(), "workspace"),
        ".office",
        "audit.db",
      ),
  ),
  /** Safety valve: max tool-loop turns per task. */
  maxIterations: Number(process.env.OFFICE_MAX_ITERS ?? 12),
  /** Give the developer the run_shell tool. Off by default: shell is not jailed. */
  allowShell: process.env.OFFICE_ALLOW_SHELL === "1",
  /** Fixed command `run_tests` runs (agents cannot change it). Handed only to
   *  developer / QA / devops, and only when `OFFICE_ALLOW_SHELL=1` — it runs the
   *  project's own test code. */
  testCmd: process.env.OFFICE_TEST_CMD ?? "npm test",
  /** Shell for run_shell / run_tests / the test gate, run as a login shell (-lc) so
   *  it gets the user's PATH (node, pnpm). /bin/zsh only exists on macOS. */
  shell: process.env.SHELL || "/bin/sh",
  /** Hard timeout for one `run_tests` invocation (ms). */
  testTimeoutMs: Math.max(1000, Number(process.env.OFFICE_TEST_TIMEOUT_MS ?? 120_000)),
  /** After a task, auto-run `testCmd` in any project it produced that has a real
   *  test script; failures go back for rework like the smoke/lint gates. On by
   *  default when shell is allowed (`OFFICE_TEST_GATE=0` to disable). */
  testGate: process.env.OFFICE_ALLOW_SHELL === "1" && process.env.OFFICE_TEST_GATE !== "0",
  /** Seconds before an unanswered approval auto-denies. <= 0 disables the timeout. */
  approvalTimeout: Number(process.env.OFFICE_APPROVAL_TIMEOUT ?? 300),
  /** Pause after planning for a human to approve the task list before execution.
   *  "off" (default) = fire-and-forget as today; "ask" = gate every goal. The UI
   *  can also opt in per goal. */
  planApproval:
    (process.env.OFFICE_PLAN_APPROVAL ?? "off") === "ask" ? ("ask" as const) : ("off" as const),
  /** Re-planning rounds allowed on a rejected plan before it just proceeds. */
  planApprovalMaxRounds: Math.max(1, Number(process.env.OFFICE_PLAN_APPROVAL_MAX_ROUNDS ?? 2)),
  /** Seconds before an unanswered plan approval auto-*proceeds* (fail-safe is
   *  "carry on", unlike a risky-action approval). 0 = wait forever. */
  planApprovalTimeout: Math.max(
    0,
    Number(process.env.OFFICE_PLAN_APPROVAL_TIMEOUT ?? process.env.OFFICE_APPROVAL_TIMEOUT ?? 300),
  ),
  /** Attempts per LLM call (retries transient network / 5xx errors with backoff). */
  llmRetries: Math.max(1, Number(process.env.OFFICE_LLM_RETRIES ?? 3)),
  /** On an API 429, wait out the server's hinted delay and keep going, up to
   *  this much total waiting per call (ms). For tight free-tier token budgets.
   *  0 = don't pace, fail on the first rate-limit. */
  rateLimitMaxWaitMs: Math.max(0, Number(process.env.OFFICE_RATE_LIMIT_MAX_WAIT_MS ?? 120_000)),
  /** Version control for the workspace: "auto" (on if git is present) or "off". */
  git: (process.env.OFFICE_GIT ?? "auto") === "off" ? ("off" as const) : ("auto" as const),
  /** Keep the branch of a failed goal around for inspection. */
  keepFailedBranches: process.env.OFFICE_KEEP_FAILED_BRANCHES !== "0",
  /** Open `request_feature` notes one agent may have at once; 0 turns the tool off. */
  maxRequests: Math.max(0, Number(process.env.OFFICE_MAX_REQUESTS ?? 5)),
  /** Most extra agents the manager may have hired at once (analyst→designer→dev→qa→writer). */
  maxHires: Math.max(0, Number(process.env.OFFICE_MAX_HIRES ?? 5)),
  /** Start with a fixed dev + researcher, instead of just the manager. */
  seedTeam: process.env.OFFICE_SEED_TEAM === "1",
  /** Keep hired agents after their goal finishes. Default: send them home. */
  keepHires: process.env.OFFICE_KEEP_HIRES === "1",
  /** How much the manager verifies, on its own (top-tier) model:
   *  "tasks" = review every finished task (rework on request_changes),
   *  "final" = an acceptance review of the whole goal before it merges (a
   *  rejection triggers fix-up tasks), "all" = both, "off" = neither.
   *  Default: "all" with a cloud profile, "off" for local models. */
  managerReview: (MANAGER_REVIEW.has(managerReviewEnv)
    ? managerReviewEnv
    : preset
      ? "all"
      : "off") as "off" | "tasks" | "final" | "all",
  /** Who checks a task before it counts. "peer" (default): the reviewer the
   *  manager names (usually QA). "senior": the draft runs on the light tier
   *  unless the manager asked for heavy, and a senior of the *same role* — a
   *  fresh context on the heavy tier — reviews its craft first; QA then checks
   *  the SPEC as before. Compare the two with `pnpm run ab`. */
  reviewStyle:
    process.env.OFFICE_REVIEW_STYLE === "senior" ? ("senior" as const) : ("peer" as const),
  /** Fix-up rounds the manager may run after rejecting the final result; still
   *  rejected after these, the goal fails (branch kept, nothing merged). */
  finalReviewRounds: Math.max(0, Number(process.env.OFFICE_FINAL_REVIEW_ROUNDS ?? 1)),
  /** Rework / retry attempts of a light-tier task run on the heavy tier.
   *  OFFICE_ESCALATE=0 keeps every attempt on the task's own tier. */
  escalate: process.env.OFFICE_ESCALATE !== "0",
  /** OFFICE_ESCALATE=top: a rework / retry runs on the top tier (the manager's model)
   *  instead — the fix when heavy and light are the same small local model. */
  escalateToTop: process.env.OFFICE_ESCALATE === "top",
  /** Manager writes a one-line check-in after each task. Off by default: it is a
   *  whole manager run (on the top model) for a log line. OFFICE_CHECK_INS=1. */
  checkIns: process.env.OFFICE_CHECK_INS === "1",
  /** The end-of-goal status report: "plain" (default) is built from the task
   *  results with no model call; "llm" has the manager write it. */
  statusReport: process.env.OFFICE_STATUS_REPORT === "llm" ? ("llm" as const) : ("plain" as const),
  /** Model tier for a peer review turn (QA checking a task). Light by default:
   *  the smoke / lint / layout gates already cover the mechanical checks.
   *  OFFICE_REVIEW_TIER=heavy for the reviewer's own tier. */
  reviewTier: process.env.OFFICE_REVIEW_TIER === "heavy" ? ("heavy" as const) : ("light" as const),
  /** How often to sample machine + Ollama state for the UI (ms). 0 disables. */
  systemPollMs: Number(process.env.OFFICE_SYSTEM_POLL_MS ?? 4000),
  /** Pause between LLM turns while the machine is overloaded. */
  loadAdapt: process.env.OFFICE_LOAD_ADAPT !== "0",
  cpuHigh: Number(process.env.OFFICE_CPU_HIGH ?? 90) / 100,
  memHigh: Number(process.env.OFFICE_MEM_HIGH ?? 96) / 100,
  loadHigh: Number(process.env.OFFICE_LOAD_HIGH ?? 1.5), // load1 / cores
  /** Resume once metrics fall below `high * this` (hysteresis). */
  cooldownResume: Number(process.env.OFFICE_COOLDOWN_RESUME ?? 0.9),
  /** Never wait longer than this for the machine to recover (ms). */
  cooldownMaxMs: Number(process.env.OFFICE_COOLDOWN_MAX_MS ?? 90_000),
  /** Max rework cycles when a task has a reviewer that keeps requesting changes. */
  maxRevisions: Math.max(0, Number(process.env.OFFICE_MAX_REVISIONS ?? 2)),
  /** If a task's worker turn throws (step limit, provider error), re-run it this
   *  many times with a "diagnose the root cause" prompt. The same error twice —
   *  or a clearly permanent one (auth, quota, disk full) — stops immediately. */
  taskRetries: Math.max(0, Number(process.env.OFFICE_TASK_RETRIES ?? 1)),
  /** After a task, load every HTML it produced in a headless shim; a page that
   *  throws on load is sent back for rework, and fails the task past
   *  `maxRevisions`. Off with OFFICE_SMOKE=0. */
  smoke: process.env.OFFICE_SMOKE !== "0",
  /** After a task, syntax-check every `.js`/`.mjs`/`.cjs` (`node --check`) and
   *  `.json` (`JSON.parse`) it produced — parse only, nothing runs. A file that
   *  doesn't parse is rework, same as a broken page. Off with OFFICE_LINT=0. */
  lint: process.env.OFFICE_LINT !== "0",
  /** A task by a role that can write (every catalogue role but the manager)
   *  that changed no file under the tree is rework — a small model that only
   *  describes the work must not ship an empty change. Off with OFFICE_NOOP_GATE=0. */
  noopGate: process.env.OFFICE_NOOP_GATE !== "0",
  /** After a task, open every HTML page it changed in headless Chrome at
   *  `layoutWidths` and send back horizontal scroll, script errors, cut-off or
   *  overlapping controls. On when Chrome is found (OFFICE_CHROME to point at
   *  one); OFFICE_LAYOUT=0 to disable. */
  layout: process.env.OFFICE_LAYOUT !== "0",
  layoutWidths: (process.env.OFFICE_LAYOUT_WIDTHS || "360,768,1440")
    .split(",")
    .map((w) => Number(w.trim()))
    .filter((w) => Number.isFinite(w) && w >= 200 && w <= 4000),
  /** MCP server config file (Claude-Desktop shape). Optional. */
  mcpConfig: path.resolve(
    process.env.OFFICE_MCP_CONFIG ?? path.join(process.cwd(), "mcp.config.json"),
  ),
  /** One or more folders of `<name>/SKILL.md` playbooks (`,` or `:` separated).
   *  Later folders override earlier ones on a name clash. Absent = no skills. */
  skillsDirs: (process.env.OFFICE_SKILLS_DIR ?? path.join(process.cwd(), "skills"))
    .split(/[:,]/)
    .map((d) => d.trim())
    .filter(Boolean)
    .map((d) => path.resolve(d)),
  /** Submit a built-in demo goal ~1.5s after boot. Off by default — the office
   *  starts idle with just the manager at their desk. */
  autoTask: process.env.OFFICE_AUTOTASK === "1",
};
