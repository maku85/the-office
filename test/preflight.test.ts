import { test } from "node:test";
import assert from "node:assert/strict";
import { preflight } from "../src/llm/preflight.ts";
import { config } from "../src/config.ts";

const tags = (names: string[]) =>
  (async () =>
    new Response(JSON.stringify({ models: names.map((name) => ({ name })) }), {
      status: 200,
    })) as unknown as typeof fetch;
const down = (async () => {
  throw new Error("fetch failed");
}) as unknown as typeof fetch;

test("a tier override left behind under a profile is called out", async () => {
  const prev = config.tierOverrides;
  config.tierOverrides = [
    { tier: "light", env: "OFFICE_MODEL_LIGHT", value: "qwen3:4b", preset: "claude-code:haiku" },
  ];
  try {
    const w = await preflight({ light: "claude-code:haiku" }, down);
    assert.equal(w.length, 1);
    assert.match(
      w[0],
      /OFFICE_MODEL_LIGHT=qwen3:4b overrides OFFICE_PROFILE=.* for the light tier/,
    );
  } finally {
    config.tierOverrides = prev;
  }
});

test("local models with Ollama down → one warning naming who would fail", async () => {
  const w = await preflight(
    { "manager (top)": "claude-code:opus", heavy: "qwen3:8b", light: "qwen3:4b" },
    down,
  );
  assert.equal(w.length, 1);
  assert.match(w[0], /Ollama isn't reachable .* qwen3:8b \(heavy\), qwen3:4b \(light\)/);
});

test("a local model that isn't pulled is named; pulled ones (incl. :latest) pass", async () => {
  const w = await preflight(
    { heavy: "qwen3:8b", light: "qwen3:4b", writer: "cloud:x|llama3" },
    tags(["qwen3:8b", "llama3:latest"]),
  );
  assert.deepEqual(w, ["local model qwen3:4b (light) isn't pulled — run: ollama pull qwen3:4b"]);
});

test("an all-cloud setup never touches Ollama", async () => {
  let called = false;
  const spy = (async () => {
    called = true;
    throw new Error("x");
  }) as unknown as typeof fetch;
  assert.deepEqual(await preflight({ top: "claude-code:opus", heavy: "anthropic:x" }, spy), []);
  assert.equal(called, false);
});
