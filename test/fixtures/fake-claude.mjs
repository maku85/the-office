// A stand-in for the `claude` CLI: records its argv/cwd/env, reads the prompt
// from stdin and prints a canned stream-json run. FAKE_CLAUDE_MODE picks it.
import fs from "node:fs";

const mode = process.env.FAKE_CLAUDE_MODE ?? "ok";
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
let prompt = "";
process.stdin.on("data", (c) => (prompt += c));
process.stdin.on("end", () => {
  if (process.env.FAKE_CLAUDE_RECORD) {
    fs.writeFileSync(
      process.env.FAKE_CLAUDE_RECORD,
      JSON.stringify({
        argv: process.argv.slice(2),
        cwd: process.cwd(),
        prompt,
        apiKey: process.env.ANTHROPIC_API_KEY ?? null,
        mcpTimeout: process.env.MCP_TOOL_TIMEOUT ?? null,
      }),
    );
  }
  if (mode === "crash") {
    process.stderr.write("boom: not logged in\n");
    process.exit(1);
  }
  out({ type: "system", subtype: "init", model: "claude-sonnet-5-5", tools: [] });
  const usage = { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 };
  // one message split into two events (Claude Code does this per block)
  out({ type: "assistant", message: { id: "m1", content: [{ type: "thinking", thinking: "plan it" }], usage } });
  out({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "working" }], usage } });
  out({
    type: "rate_limit_event",
    rate_limit_info: {
      status: "allowed",
      unifiedWindows: { five_hour: { utilization: 0.4, resetsAt: 100 }, seven_day: { utilization: 0.1, resetsAt: 200 } },
    },
  });
  if (mode === "turns") {
    out({ type: "assistant", message: { id: "m2", content: [{ type: "text", text: "more" }], usage } });
    out({ type: "assistant", message: { id: "m3", content: [{ type: "text", text: "more" }], usage } });
  }
  if (mode === "limit") {
    out({ type: "result", subtype: "success", is_error: true, result: "Claude AI usage limit reached" });
    return;
  }
  out({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "all done",
    num_turns: 1,
    // the real totals: output grew after the message's start-of-stream snapshot
    usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 405 },
  });
});
