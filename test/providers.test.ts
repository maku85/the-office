import { test } from "node:test";
import assert from "node:assert/strict";
import {
  makeProviderPool,
  buildManagerProvider,
  modelForRole,
  modelForTier,
  bareModel,
  parseSpec,
} from "../src/llm/index.ts";
import { FailoverProvider } from "../src/llm/failover.ts";
import { OllamaProvider, embed } from "../src/llm/ollama.ts";
import { CloudProvider } from "../src/llm/cloud.ts";
import { AnthropicProvider } from "../src/llm/anthropic.ts";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { config } from "../src/config.ts";

test("modelForRole: tier maps to its model, override wins, no tier = default", () => {
  // env unset in tests → both tiers collapse to config.model
  assert.equal(modelForRole("developer", "heavy"), config.modelHeavy);
  assert.equal(modelForRole("analyst", "light"), config.modelLight);
  assert.equal(modelForRole("whatever", undefined), config.model);

  config.roleModels.developer = "qwen3:14b";
  try {
    assert.equal(modelForRole("developer", "heavy"), "qwen3:14b", "override beats tier");
    assert.equal(modelForRole("qa", "heavy"), config.modelHeavy, "other heavy roles unaffected");
  } finally {
    delete config.roleModels.developer;
  }
});

test("a cloud: model routes through the OpenAI-compatible endpoint", () => {
  const pool = makeProviderPool();
  const prev = config.cloudApiKey;
  config.cloudApiKey = "test-key";
  try {
    const p = pool("cloud:gpt-4o-mini");
    assert.equal(p.label, "cloud:gpt-4o-mini");
    assert.equal(pool("cloud:gpt-4o-mini"), p, "cached");
    assert.notEqual(pool("qwen3:8b").label, p.label, "local models still go to Ollama");
  } finally {
    config.cloudApiKey = prev;
  }
});

test("a cloud: model without an API key fails loudly", () => {
  const pool = makeProviderPool();
  const prev = config.cloudApiKey;
  config.cloudApiKey = "";
  try {
    assert.throws(() => pool("cloud:gpt-4o-mini"), /OFFICE_CLOUD_API_KEY/);
  } finally {
    config.cloudApiKey = prev;
  }
});

test("a `|` spec builds one cached FailoverProvider over the chain", () => {
  const pool = makeProviderPool();
  const prev = config.cloudApiKey;
  config.cloudApiKey = "test-key";
  try {
    const p = pool("cloud:gemini-2.5-flash|qwen3:8b");
    assert.ok(p instanceof FailoverProvider);
    assert.equal(p.model, "gemini-2.5-flash", "starts on the first link (bare id)");
    assert.equal(pool("cloud:gemini-2.5-flash|qwen3:8b"), p, "cached by the full spec");
    assert.notEqual(pool("qwen3:8b"), p, "a plain model is not wrapped");
    assert.equal(bareModel("cloud:gemini-2.5-flash"), "gemini-2.5-flash");
    assert.equal(bareModel("qwen3:8b"), "qwen3:8b");
  } finally {
    config.cloudApiKey = prev;
  }
});

test("the local provider pool returns one cached provider per model name", () => {
  const local = makeProviderPool();
  const a = local(config.model);
  assert.equal(a, local(config.model), "same model → same instance");
  assert.equal(a.label, `ollama:${config.model}`);
  assert.notEqual(local("some-other-model"), a, "different model → different instance");
});

test("by default the manager shares the workers' local provider", () => {
  // modelHeavy / roleModels.manager / managerModel all unset → falls back to config.model
  const local = makeProviderPool();
  const manager = buildManagerProvider(local);
  assert.equal(manager.label, `ollama:${config.model}`);
  assert.equal(manager, local(config.model), "same instance as the default worker provider");
});

test("parseSpec / bareModel: route prefix and @effort suffix, local names untouched", () => {
  assert.deepEqual(parseSpec("anthropic:claude-opus-5-5@high"), {
    route: "anthropic",
    model: "claude-opus-5-5",
    effort: "high",
  });
  assert.deepEqual(parseSpec("openai:gpt-5.6-luna"), {
    route: "openai",
    model: "gpt-5.6-luna",
    effort: undefined,
  });
  assert.equal(parseSpec("qwen3:8b"), null, "an Ollama tag is not a route");
  assert.equal(bareModel("openai:gpt-5.6-sol@xhigh"), "gpt-5.6-sol");
  assert.equal(bareModel("qwen3:8b"), "qwen3:8b");
});

test("anthropic: and openai: specs route to their own providers and keys", () => {
  const pool = makeProviderPool();
  const prev = { a: config.anthropicApiKey, o: config.openaiApiKey };
  config.anthropicApiKey = "sk-ant";
  config.openaiApiKey = "sk-oai";
  try {
    assert.equal(pool("anthropic:claude-sonnet-5-5").label, "anthropic:claude-sonnet-5-5");
    const sol = pool("openai:gpt-5.6-sol@high");
    assert.equal(sol.label, "openai:gpt-5.6-sol");
    assert.equal(sol.model, "gpt-5.6-sol");
  } finally {
    config.anthropicApiKey = prev.a;
    config.openaiApiKey = prev.o;
  }
});

test("anthropic: / openai: without their API key fail loudly", () => {
  const pool = makeProviderPool();
  const prev = { a: config.anthropicApiKey, o: config.openaiApiKey };
  config.anthropicApiKey = "";
  config.openaiApiKey = "";
  try {
    assert.throws(() => pool("anthropic:claude-opus-5-5"), /OFFICE_ANTHROPIC_API_KEY/);
    assert.throws(() => pool("openai:gpt-5.6-sol"), /OFFICE_OPENAI_API_KEY/);
  } finally {
    config.anthropicApiKey = prev.a;
    config.openaiApiKey = prev.o;
  }
});

test("the manager runs on the top tier; modelForTier maps all three", () => {
  const prev = config.modelTop;
  config.modelTop = "big-model";
  try {
    assert.equal(modelForTier("top"), "big-model");
    assert.equal(modelForTier("heavy"), config.modelHeavy);
    assert.equal(modelForTier("light"), config.modelLight);
    assert.equal(modelForRole("manager", "top"), "big-model");
    assert.equal(buildManagerProvider(makeProviderPool()).label, "ollama:big-model");
  } finally {
    config.modelTop = prev;
  }
});

test("ollama: sends num_ctx / num_predict, and a reply cut off at the cap throws", async () => {
  const realFetch = globalThis.fetch;
  let body: { options?: Record<string, number> } = {};
  let doneReason = "stop";
  globalThis.fetch = (async (_url: string, init: { body: string }) => {
    body = JSON.parse(init.body);
    return new Response(
      JSON.stringify({ message: { role: "assistant", content: "hi" }, done_reason: doneReason }),
    );
  }) as typeof fetch;
  try {
    const p = new OllamaProvider({ host: "http://x", model: "m" });
    assert.equal((await p.chat([{ role: "user", content: "q" }])).content, "hi");
    assert.equal(body.options?.num_ctx, config.ollamaNumCtx);
    assert.equal(body.options?.num_predict, config.ollamaNumPredict);
    doneReason = "length";
    await assert.rejects(p.chat([{ role: "user", content: "q" }]), /cut off/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("every HTTP model call times out on a hung server, with an error withRetry retries", async () => {
  // accepts the request, never answers
  const server = http.createServer(() => {});
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const prev = { t: config.llmTimeoutMs, host: config.ollamaHost };
  config.llmTimeoutMs = 100;
  config.ollamaHost = base;
  const msgs = [{ role: "user" as const, content: "hi" }];
  try {
    const calls: Array<[string, () => Promise<unknown>]> = [
      ["ollama chat", () => new OllamaProvider({ host: base, model: "m" }).chat(msgs)],
      ["ollama embed", () => embed(["hi"])],
      [
        "cloud",
        () => new CloudProvider({ baseUrl: `${base}/v1`, apiKey: "k", model: "m" }).chat(msgs),
      ],
      [
        "anthropic",
        () =>
          new AnthropicProvider({
            baseUrl: `${base}/v1`,
            apiKey: "k",
            model: "m",
            maxTokens: 10,
          }).chat(msgs),
      ],
    ];
    for (const [name, call] of calls) {
      // /timeout/ is what withRetry's TRANSIENT pattern matches on
      await assert.rejects(call(), /timeout/i, name);
    }
  } finally {
    config.llmTimeoutMs = prev.t;
    config.ollamaHost = prev.host;
    server.closeAllConnections();
    server.close();
  }
});
