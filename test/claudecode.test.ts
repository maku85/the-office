import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ClaudeCodeProvider, findClaudeBin } from "../src/llm/claudecode.ts";
import { costOf } from "../src/llm/pricing.ts";
import type { QuotaInfo } from "../src/llm/provider.ts";
import { tmpDir } from "./helpers.ts";

const FAKE = path.join(import.meta.dirname, "fixtures", "fake-claude.mjs");

function provider(model = "sonnet", effort?: string) {
  return new ClaudeCodeProvider({
    bin: process.execPath,
    binArgs: [FAKE],
    model,
    effort,
    timeoutMs: 10_000,
  });
}

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>) {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("runAgent: isolated CLI flags, MCP config, prompt on stdin, subscription env", async () => {
  const dir = await tmpDir("cc");
  const record = path.join(dir, "rec.json");
  const messages: Array<{ model: string; text: string; thinking: string; usage?: unknown }> = [];
  const quotas: QuotaInfo[] = [];
  const r = await withEnv(
    { FAKE_CLAUDE_RECORD: record, FAKE_CLAUDE_MODE: "ok", ANTHROPIC_API_KEY: "sk-should-not-leak" },
    () =>
      provider("sonnet", "high").runAgent({
        system: "you are a dev",
        prompt: "build it",
        cwd: dir,
        mcpUrl: "http://127.0.0.1:1/mcp/tok",
        maxTurns: 5,
        onMessage: (m) => messages.push(m),
        onQuota: (q) => quotas.push(q),
      }),
  );
  assert.deepEqual(r, { text: "all done", turns: 1 });

  const rec = JSON.parse(fs.readFileSync(record, "utf8"));
  const argv: string[] = rec.argv;
  const after = (flag: string) => argv[argv.indexOf(flag) + 1];
  assert.equal(rec.prompt, "build it");
  assert.equal(fs.realpathSync(rec.cwd), fs.realpathSync(dir));
  assert.equal(rec.apiKey, null, "ANTHROPIC_API_KEY is stripped so the subscription is used");
  assert.equal(rec.mcpTimeout, "1800000");
  assert.ok(
    argv.includes("-p") && argv.includes("--restricted") && argv.includes("--strict-mcp-config"),
  );
  assert.equal(after("--tools"), "", "no built-in tools");
  assert.equal(after("--model"), "sonnet");
  assert.equal(after("--effort"), "high");
  assert.equal(after("--max-turns"), "5");
  assert.equal(after("--permission-mode"), "dontAsk");
  assert.equal(after("--system-prompt"), "you are a dev");
  assert.equal(after("--allowedTools"), "mcp__office");
  assert.deepEqual(JSON.parse(after("--mcp-config")), {
    mcpServers: { office: { type: "http", url: "http://127.0.0.1:1/mcp/tok" } },
  });

  assert.equal(messages.length, 3, "one event per block + the final usage correction");
  assert.deepEqual(messages[2], {
    model: "claude-sonnet-5-5",
    text: "",
    thinking: "",
    usage: { inputTokens: 0, outputTokens: 400, cachedInputTokens: 0 },
    final: true,
  });
  assert.equal(messages[0].thinking, "plan it");
  assert.equal(messages[1].text, "working");
  assert.equal(messages[0].model, "claude-sonnet-5-5", "the real model id from init");
  assert.deepEqual(messages[0].usage, { inputTokens: 100, outputTokens: 5, cachedInputTokens: 90 });
  assert.equal(messages[1].usage, undefined, "a message's usage is counted once");
  assert.deepEqual(quotas, [
    {
      status: "allowed",
      fiveHour: { utilization: 0.4, resetsAt: 100 },
      sevenDay: { utilization: 0.1, resetsAt: 200 },
    },
  ]);
});

test("runAgent without tools passes no MCP config", async () => {
  const dir = await tmpDir("cc");
  const record = path.join(dir, "rec.json");
  await withEnv({ FAKE_CLAUDE_RECORD: record, FAKE_CLAUDE_MODE: "ok" }, () =>
    provider().runAgent({ system: "", prompt: "x", cwd: dir, maxTurns: 1 }),
  );
  const argv: string[] = JSON.parse(fs.readFileSync(record, "utf8")).argv;
  assert.equal(argv.includes("--mcp-config"), false);
  assert.equal(argv.includes("--system-prompt"), false);
});

test("chat(): a one-shot completion through the CLI", async () => {
  const reply = await withEnv({ FAKE_CLAUDE_MODE: "ok", FAKE_CLAUDE_RECORD: undefined }, () =>
    provider().chat([
      { role: "system", content: "s" },
      { role: "user", content: "summarise" },
    ]),
  );
  assert.equal(reply.content, "all done");
  assert.equal(reply.usage?.outputTokens, 405, "chat() reports the run's true total");
});

test("failures: too many turns, a usage limit, a crash", async () => {
  const dir = await tmpDir("cc");
  const run = (mode: string, maxTurns = 5) =>
    withEnv({ FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_RECORD: undefined }, () =>
      provider().runAgent({ system: "", prompt: "x", cwd: dir, maxTurns }),
    );
  await assert.rejects(run("turns", 2), /step limit \(2\)/);
  await assert.rejects(run("limit"), /usage limit reached/);
  await assert.rejects(run("crash"), /without a result: boom: not logged in/);
});

test("subscription runs have no $ cost; OFFICE_CLAUDE_BIN wins the lookup", () => {
  assert.equal(costOf("claude-code:claude-opus-5-5", 1e6, 1e6), undefined);
  assert.equal(findClaudeBin({ OFFICE_CLAUDE_BIN: "/opt/claude", PATH: "" }), "/opt/claude");
});
