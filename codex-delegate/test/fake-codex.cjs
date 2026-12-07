#!/usr/bin/env node
"use strict";

const { appendFileSync } = require("node:fs");

const args = process.argv.slice(2);

  if (args[0] === "doctor") {
    if (process.env.FAKE_CODEX_DOCTOR_FAIL === "1") {
      process.stdout.write(JSON.stringify({
        schemaVersion: 1,
        overallStatus: "fail",
        codexVersion: "0.174.0",
        checks: {
          "auth.credentials": {
            id: "auth.credentials",
            status: "fail",
            summary: "token expired",
            remediation: "Run codex login"
          },
          "network.api": {
            id: "network.api",
            status: "ok",
            summary: "reachable",
            remediation: null
          }
        }
      }) + "\n");
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({
      schemaVersion: 1,
      overallStatus: "ok",
      codexVersion: "0.174.0",
      checks: {
        "auth.credentials": { id: "auth.credentials", status: "ok", summary: "auth is configured", remediation: null },
        "network.api": { id: "network.api", status: "ok", summary: "reachable", remediation: null }
      }
    }) + "\n");
    process.exit(0);
  }

async function main() {
  let prompt = "";
  if (args.at(-1) === "-") {
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) prompt += chunk;
  }

  if (process.env.FAKE_CODEX_LOG) {
    appendFileSync(
      process.env.FAKE_CODEX_LOG,
      `${JSON.stringify({ args, cwd: process.cwd(), prompt })}\n`
    );
  }

  const isFork = args.includes("fork");
  const threadId = isFork
    ? "22222222-3333-4444-8555-666666666666"
    : "11111111-2222-4333-8444-555555555555";

  process.stdout.write(`${JSON.stringify({ type: "thread.started", thread_id: threadId })}\n`);
  process.stdout.write(`${JSON.stringify({ type: "turn.started" })}\n`);

  if (prompt.includes("SLOW")) {
    const timer = setInterval(() => {
      process.stdout.write(`${JSON.stringify({
        type: "item.started",
        item: { type: "command_execution", command: "sleep 10", status: "in_progress" }
      })}\n`);
    }, 80);
    process.on("SIGTERM", () => { clearInterval(timer); process.exit(143); });
    process.on("SIGINT", () => { clearInterval(timer); process.exit(130); });
    return;
  }

  if (prompt.includes("FAIL_AUTH")) {
    process.stderr.write("401 authentication failure: please run codex login\n");
    process.exit(7);
  }

  if (prompt.includes("TURN_FAIL")) {
    process.stdout.write(`${JSON.stringify({ type: "turn.failed", error: { message: "sandbox denied operation" } })}\n`);
    process.exit(0);
  }

  process.stdout.write("not-json diagnostic line\n");
  process.stdout.write(`${JSON.stringify({ type: "internal.event", secret: "must-not-leak" })}\n`);
  process.stdout.write(`${JSON.stringify({
    type: "item.completed",
    item: { type: "reasoning", text: "secret internal chain of thought" }
  })}\n`);
  process.stdout.write(`${JSON.stringify({
    type: "item.completed",
    item: { type: "todo_list", items: [{ text: "Inspect repo", completed: true }, { text: "Run tests", completed: false }] }
  })}\n`);
  process.stdout.write(`${JSON.stringify({
    type: "item.started",
    item: { type: "command_execution", command: "npm test", status: "in_progress" }
  })}\n`);
  process.stdout.write(`${JSON.stringify({
    type: "item.started",
    item: { type: "command_execution", command: "npm test", status: "in_progress" }
  })}\n`);
  process.stdout.write(`${JSON.stringify({
    type: "item.completed",
    item: { type: "command_execution", command: "npm test", status: "completed", exit_code: 0 }
  })}\n`);
  process.stdout.write(`${JSON.stringify({
    type: "item.completed",
    item: { type: "file_change", changes: [{ path: "src/index.js", kind: "update" }] }
  })}\n`);
  process.stdout.write(`${JSON.stringify({
    type: "item.completed",
    item: { type: "mcp_tool_call", server: "docs", tool: "search_docs", status: "completed" }
  })}\n`);
  process.stdout.write(`${JSON.stringify({
    type: "item.completed",
    item: { type: "web_search", query: "codex cli flags" }
  })}\n`);
  const finalText = prompt.includes("LONG_REPORT")
    ? `## Findings\n\n1. ${"Detailed finding line. ".repeat(30)}\n2. FINAL_MARKER_LINE`
    : "Completed delegated task.";
  process.stdout.write(`${JSON.stringify({
    type: "item.completed",
    item: { type: "agent_message", text: finalText }
  })}\n`);
  process.stdout.write(`${JSON.stringify({
    type: "turn.completed",
    usage: { input_tokens: 120, cached_input_tokens: 40, output_tokens: 35 }
  })}\n`);
}

main();
