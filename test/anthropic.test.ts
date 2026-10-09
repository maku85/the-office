import { test } from "node:test";
import assert from "node:assert/strict";
import { AnthropicProvider, toAnthropic } from "../src/llm/anthropic.ts";
import type { ChatMessage, ToolFunctionSpec } from "../src/llm/provider.ts";

function fakeFetch(
  status: number,
  payload: unknown,
  capture?: (body: Record<string, unknown>, headers: Record<string, string>) => void,
): typeof fetch {
  return (async (_url: string, init?: RequestInit) => {
    if (capture && init?.body) {
      capture(JSON.parse(String(init.body)), init.headers as Record<string, string>);
    }
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

const provider = (fetchFn: typeof fetch, over: { model?: string; effort?: string } = {}) =>
  new AnthropicProvider({
    baseUrl: "https://example.test/v1/",
    apiKey: "sk-ant-test",
    model: over.model ?? "claude-haiku-5-5",
    effort: over.effort,
    maxTokens: 4000,
    fallbacks: true,
    thinkingDisplay: "summarized",
    fetchFn,
  });

const tools: ToolFunctionSpec[] = [
  {
    type: "function",
    function: {
      name: "write_file",
      description: "write a file",
      parameters: { type: "object", properties: { path: { type: "string" } } },
    },
  },
];

test("request: system lifted out, tools as input_schema, caching on, no temperature", async () => {
  let sent: Record<string, unknown> = {};
  let headers: Record<string, string> = {};
  const p = provider(
    fakeFetch(200, { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }, (b, h) => {
      sent = b;
      headers = h;
    }),
    { effort: "low" },
  );
  const reply = await p.chat(
    [
      { role: "system", content: "be brief" },
      { role: "user", content: "hi" },
    ],
    tools,
  );
  assert.equal(reply.content, "ok");
  assert.equal(p.label, "anthropic:claude-haiku-5-5");
  assert.equal(sent.system, "be brief");
  assert.equal(sent.max_tokens, 4000);
  assert.deepEqual(sent.cache_control, { type: "ephemeral" });
  assert.deepEqual(sent.output_config, { effort: "low" });
  assert.equal("temperature" in sent, false);
  assert.equal("tool_choice" in sent, false);
  assert.deepEqual(sent.messages, [{ role: "user", content: "hi" }]);
  const t = (sent.tools as Array<Record<string, unknown>>)[0];
  assert.equal(t.name, "write_file");
  assert.deepEqual(t.input_schema, tools[0].function.parameters);
  assert.equal(headers["x-api-key"], "sk-ant-test");
  assert.equal(headers["anthropic-beta"], undefined, "no refusal fallback on Haiku");
  assert.deepEqual(sent.thinking, { type: "adaptive", display: "summarized" });
  assert.equal("fallbacks" in sent, false);
});

test("Opus / Sonnet requests opt into the server-side refusal fallback", async () => {
  let sent: Record<string, unknown> = {};
  let headers: Record<string, string> = {};
  const p = provider(
    fakeFetch(200, { content: [{ type: "text", text: "ok" }] }, (b, h) => {
      sent = b;
      headers = h;
    }),
    { model: "claude-opus-5-5" },
  );
  await p.chat([{ role: "user", content: "hi" }]);
  assert.equal(sent.fallbacks, "default");
  assert.equal(headers["anthropic-beta"], "server-side-fallback-2026-07-01");
});

test("reply: tool_use → tool_calls, usage folds cache tokens, raw blocks kept", async () => {
  const content = [
    { type: "thinking", thinking: "", signature: "sig" },
    { type: "text", text: "writing it" },
    { type: "tool_use", id: "toolu_1", name: "write_file", input: { path: "a.md" } },
  ];
  const p = provider(
    fakeFetch(200, {
      content,
      stop_reason: "tool_use",
      usage: {
        input_tokens: 10,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 5,
        output_tokens: 7,
      },
    }),
  );
  const reply = await p.chat([{ role: "user", content: "make a file" }], tools);
  assert.equal(reply.content, "writing it");
  assert.deepEqual(reply.tool_calls, [
    { id: "toolu_1", function: { name: "write_file", arguments: { path: "a.md" } } },
  ]);
  assert.deepEqual(reply.usage, { inputTokens: 115, outputTokens: 7, cachedInputTokens: 100 });
  assert.deepEqual(reply.raw, { provider: "anthropic", content });
  assert.equal(reply.thinking, undefined, "empty (omitted) thinking is not surfaced");
});

test("history: raw assistant blocks echoed verbatim; tool results merged into one user turn", () => {
  const raw = [
    { type: "thinking", thinking: "", signature: "sig" },
    { type: "tool_use", id: "toolu_a", name: "read_file", input: {} },
    { type: "tool_use", id: "toolu_b", name: "list_files", input: {} },
  ];
  const history: ChatMessage[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "go" },
    { role: "assistant", content: "", raw: { provider: "anthropic", content: raw } },
    { role: "tool", tool_name: "read_file", tool_call_id: "toolu_a", content: "A" },
    { role: "tool", tool_name: "list_files", tool_call_id: "toolu_b", content: "" },
    { role: "user", content: "nudge" },
  ];
  assert.deepEqual(toAnthropic(history), [
    { role: "user", content: "go" },
    { role: "assistant", content: raw },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_a", content: "A" },
        { type: "tool_result", tool_use_id: "toolu_b", content: "(empty)" },
      ],
    },
    { role: "user", content: "nudge" },
  ]);
});

test("history from another provider: tool calls rebuilt, unknown result ids matched in order", () => {
  const history: ChatMessage[] = [
    { role: "user", content: "go" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ function: { name: "read_file", arguments: { path: "x" } } }],
    },
    { role: "tool", tool_name: "read_file", tool_call_id: "some-uuid", content: "X" },
  ];
  const out = toAnthropic(history);
  const use = (out[1].content as Array<{ type: string; id?: string }>)[0];
  assert.equal(use.type, "tool_use");
  const result = (out[2].content as Array<{ tool_use_id?: string }>)[0];
  assert.equal(result.tool_use_id, use.id, "the result answers the rebuilt call");
});

test("a refusal throws with its category; an HTTP error carries the status", async () => {
  const refused = provider(
    fakeFetch(200, {
      content: [],
      stop_reason: "refusal",
      stop_details: { type: "refusal", category: "cyber", explanation: "nope" },
    }),
  );
  await assert.rejects(refused.chat([{ role: "user", content: "x" }]), /refusal \(cyber\): nope/);

  const broken = provider(fakeFetch(529, { error: { type: "overloaded_error" } }));
  await assert.rejects(broken.chat([{ role: "user", content: "x" }]), /anthropic 529/);
});

test("thinking.display is only sent to adaptive-thinking models", async () => {
  let sent: Record<string, unknown> = {};
  const p = provider(
    fakeFetch(200, { content: [{ type: "text", text: "ok" }] }, (b) => {
      sent = b;
    }),
    { model: "claude-haiku-4-5" },
  );
  await p.chat([{ role: "user", content: "hi" }]);
  assert.equal("thinking" in sent, false);
});

test("a summarized thinking block surfaces as reply.thinking", async () => {
  const p = provider(
    fakeFetch(200, {
      content: [
        { type: "thinking", thinking: "The spec needs a canvas.", signature: "s" },
        { type: "text", text: "ok" },
      ],
    }),
  );
  const reply = await p.chat([{ role: "user", content: "hi" }]);
  assert.equal(reply.thinking, "The spec needs a canvas.");
});
