import { test } from "node:test";
import assert from "node:assert/strict";
import { costOf, priceFor } from "../src/llm/pricing.ts";
import { config } from "../src/config.ts";

test("built-in prices cover the profile models, by label or bare id", () => {
  assert.equal(priceFor("anthropic:claude-opus-5-5")?.in, 4);
  assert.equal(priceFor("gpt-5.6-luna")?.out, 6);
  assert.equal(priceFor("ollama:qwen3:8b"), undefined, "local models have no price");
  assert.equal(costOf("ollama:qwen3:8b", 1000, 1000), undefined);
});

test("cached input tokens are billed at the cache-read rate", () => {
  // sonnet: $2 in, $10 out, $0.20 cached — 1M in of which 900k cached, 100k out
  const c = costOf("anthropic:claude-sonnet-5-5", 1_000_000, 100_000, 900_000)!;
  assert.ok(Math.abs(c - (0.1 * 2 + 0.9 * 0.2 + 0.1 * 10)) < 1e-9);
  // no `cached` price → 10% of the input price
  const o = costOf("openai:gpt-5.6-terra", 1_000_000, 0, 1_000_000)!;
  assert.ok(Math.abs(o - 0.25) < 1e-9);
});

test("OFFICE_PRICING overrides the built-in list", () => {
  const prev = config.pricing;
  config.pricing = { "claude-opus-5-5": { in: 1, out: 1 } };
  try {
    assert.equal(costOf("anthropic:claude-opus-5-5", 1_000_000, 1_000_000), 2);
  } finally {
    config.pricing = prev;
  }
});
