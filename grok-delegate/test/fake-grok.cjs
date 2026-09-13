#!/usr/bin/env node
"use strict";

const { appendFileSync, readFileSync } = require("node:fs");
const args = process.argv.slice(2);

function value(flag) {
  const index = args.indexOf(flag);
  return index < 0 ? undefined : args[index + 1];
}

const promptPath = value("--prompt-file");
const prompt = promptPath ? readFileSync(promptPath, "utf8") : "";
if (process.env.FAKE_GROK_LOG) {
  appendFileSync(process.env.FAKE_GROK_LOG, JSON.stringify({
    args, cwd: process.cwd(), prompt, promptPath
  }) + "\n");
}

if (args[0] === "models") {
  process.stdout.write("grok-4.6\n");
  process.exit(0);
}

function emit(event) {
  process.stdout.write(JSON.stringify(event) + "\n");
}

if (prompt.includes("SLOW")) {
  const timer = setInterval(() => emit({
    type: "tool_call", toolName: "run_terminal_cmd", title: "Run"
  }), 100);
  process.on("SIGTERM", () => { clearInterval(timer); process.exit(143); });
  process.on("SIGINT", () => { clearInterval(timer); process.exit(130); });
  return;
}

if (prompt.includes("FAIL")) {
  emit({ type: "error", message: "fake authentication failure" });
  process.stderr.write("fake authentication failure\n");
  process.exit(7);
}

emit({ type: "thought", data: "must not be surfaced" });
emit({ type: "plan", entries: "Inspect, implement, verify" });
emit({ type: "tool_call", toolCallId: "call-1", toolName: "read_file", title: "Read", status: "in_progress" });
emit({ type: "tool_call_update", toolCallId: "call-1", status: "completed", rawOutput: { lines: 4 } });
emit({ type: "text", data: "Implemented the requested change." });
emit({ type: "usage", usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 } });
emit({
  type: "end", stopReason: "end_turn", sessionId: "11111111-2222-4333-8444-555555555555",
  usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 }, num_turns: 2
});
emit({ type: "future_event", secret: "must not leak" });
