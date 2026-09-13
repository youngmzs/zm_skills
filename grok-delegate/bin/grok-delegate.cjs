#!/usr/bin/env node
"use strict";

const { spawn, spawnSync } = require("node:child_process");
const {
  existsSync, mkdirSync, mkdtempSync, rmSync,
  statSync, writeFileSync
} = require("node:fs");
const { basename, dirname, join, resolve } = require("node:path");
const { randomBytes } = require("node:crypto");
const { tmpdir } = require("node:os");

const VERSION = "0.1.0";
const GROK_BIN = process.env.GROK_DELEGATE_GROK_BIN || "grok";
const PROMPT_WARN_CHARS = 12000;
const READ_ONLY_TOOLS = "read_file,grep,list_dir";

function fail(message, code = 2) {
  const error = new Error(message);
  error.exitCode = code;
  throw error;
}

function help() {
  process.stdout.write(
    "Grok Delegate " + VERSION + "\n\n" +
    "Usage:\n" +
    "  grok-delegate run --cwd DIR [--prompt TEXT] [--model MODEL] [--worktree[=NAME]] [--worktree-ref REF] [--json] [--diagnostic]\n" +
    "  grok-delegate review --cwd DIR (--uncommitted | --base REF | --commit SHA) [--prompt FOCUS] [--model MODEL] [--json] [--diagnostic]\n" +
    "  grok-delegate resume SESSION_ID [--cwd DIR] [--mode implement|review] [--prompt TEXT] [--model MODEL] [--json] [--diagnostic]\n" +
    "  grok-delegate models\n\n" +
    "run, review, and resume read a prompt from stdin when --prompt is omitted.\n" +
    "Implementation and resume default to Grok always-approve; review is read-only.\n"
  );
}

function parse(argv) {
  const command = argv.shift();
  if (!command || command === "help" || command === "--help" || command === "-h") return { command: "help" };
  if (command === "--version" || command === "-V") return { command: "version" };
  const options = { command, json: false, diagnostic: false, worktree: false };
  const positionals = [];
  const values = new Set(["--cwd", "--prompt", "--model", "--worktree-ref", "--base", "--commit", "--mode"]);

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--json") options.json = true;
    else if (arg === "--diagnostic") options.diagnostic = true;
    else if (arg === "--uncommitted") options.uncommitted = true;
    else if (arg === "--worktree") {
      options.worktree = true;
      if (argv[index + 1] && !argv[index + 1].startsWith("-")) options.worktreeName = argv[++index];
    } else if (arg.startsWith("--worktree=")) {
      options.worktree = true;
      options.worktreeName = arg.slice("--worktree=".length);
      if (!options.worktreeName) fail("--worktree=NAME requires a non-empty name");
    } else if (values.has(arg)) {
      if (index + 1 >= argv.length) fail(arg + " requires a value");
      const key = arg.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      options[key] = argv[++index];
    } else if (arg.startsWith("-")) fail("unknown option: " + arg);
    else positionals.push(arg);
  }

  options.positionals = positionals;
  return options;
}

function directory(value) {
  const path = resolve(value || process.cwd());
  try {
    if (!statSync(path).isDirectory()) fail("not a directory: " + path);
  } catch (error) {
    if (error && error.code === "ENOENT") fail("directory does not exist: " + path);
    throw error;
  }
  return path;
}

function git(cwd, args, maxBuffer = 64 * 1024 * 1024) {
  return spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer });
}

function gitRoot(cwd) {
  const result = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (result.error) fail("git could not run: " + result.error.message, 3);
  return result.status === 0 ? resolve(result.stdout.trim()) : null;
}

function generatedWorktreeName() {
  const stamp = new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14);
  return "task-" + stamp + "-" + randomBytes(3).toString("hex");
}

function createWorktree(cwd, options) {
  const root = gitRoot(cwd);
  if (!root) fail("--worktree requires a Git repository");
  const name = options.worktreeName || generatedWorktreeName();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) || name.endsWith(".")) {
    fail("worktree name must use letters, numbers, dots, underscores, or hyphens");
  }

  const repoName = basename(root) || "repo";
  const parent = join(dirname(root), repoName + "-grok-worktrees");
  const path = join(parent, name);
  const branch = "grok-delegate/" + name;
  if (existsSync(path)) fail("worktree path already exists: " + path);

  mkdirSync(parent, { recursive: true });
  const result = git(root, ["worktree", "add", "-b", branch, path, options.worktreeRef || "HEAD"]);
  if (result.error) fail("git worktree could not run: " + result.error.message, 3);
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "git worktree add failed").trim();
    fail("could not create worktree: " + detail);
  }
  return { cwd: path, workspacePath: path, worktree: true, worktreeName: name, branch };
}

async function readPrompt(explicit, required = true) {
  let piped = "";
  if (!process.stdin.isTTY) {
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) piped += chunk;
  }
  if (explicit !== undefined && piped.trim()) fail("provide the prompt with either --prompt or stdin, not both");
  const prompt = explicit !== undefined ? explicit : piped;
  if (required && !prompt.trim()) fail("a prompt is required through --prompt or stdin");
  const length = [...String(prompt || "")].length;
  if (length > PROMPT_WARN_CHARS) {
    process.stderr.write("[warning] prompt is " + length + " Unicode characters; the Grok model may have context limits\n");
  }
  return prompt || "";
}

function withIntent(intent, body) {
  const marker = "GROK_EXECUTION_INTENT: " + intent;
  return body ? marker + "\n\n" + body : marker;
}

function reviewPrompt(focus, diff) {
  const sections = [
    "GROK_EXECUTION_INTENT: review",
    "Review the supplied Git diff for correctness, security issues, regressions, and missing tests. Do not modify files.",
    focus.trim() ? "Additional review focus:\n" + focus : "",
    "Git diff:\n" + diff
  ].filter(Boolean);
  return sections.join("\n\n");
}

function collectDiff(cwd, options) {
  const root = gitRoot(cwd);
  if (!root) fail("review requires a Git repository");
  let result;
  let diff = "";

  if (options.uncommitted) {
    result = git(root, ["diff", "--no-ext-diff", "--no-color", "--unified=3", "HEAD", "--"]);
    if (result.error || result.status !== 0) fail("could not read uncommitted diff: " + ((result.stderr || "").trim() || "git diff failed"));
    diff = result.stdout;
    const untracked = git(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
    if (untracked.error || untracked.status !== 0) fail("could not list untracked files: " + ((untracked.stderr || "").trim() || "git ls-files failed"));
    for (const relativePath of untracked.stdout.split("\0").filter(Boolean)) {
      const filePath = resolve(root, relativePath);
      const added = git(root, ["diff", "--no-index", "--no-ext-diff", "--no-color", "--unified=3", "--", "/dev/null", filePath]);
      if (added.error) fail("could not read untracked file " + relativePath + ": " + added.error.message);
      if (added.status > 1) fail("could not diff untracked file " + relativePath + ": " + (added.stderr || "").trim());
      if (added.status === 1) diff += (diff ? "\n" : "") + added.stdout;
    }
  } else if (options.base !== undefined) {
    result = git(root, ["diff", "--no-ext-diff", "--no-color", "--unified=3", options.base + "...HEAD", "--"]);
    if (result.error || result.status !== 0) fail("could not read base diff: " + ((result.stderr || "").trim() || "git diff failed"));
    diff = result.stdout;
  } else {
    result = git(root, ["show", "--no-ext-diff", "--no-color", "--find-renames", "--format=fuller", options.commit, "--"]);
    if (result.error || result.status !== 0) fail("could not read commit diff: " + ((result.stderr || "").trim() || "git show failed"));
    diff = result.stdout;
  }

  if (!diff.trim()) fail("no changes found for the requested review target");
  return diff;
}

function createPromptFile(prompt) {
  const directoryPath = mkdtempSync(join(tmpdir(), "grok-delegate-"));
  const filePath = join(directoryPath, "prompt.md");
  writeFileSync(filePath, prompt, { encoding: "utf8", mode: 0o600 });
  return { directoryPath, filePath };
}

function short(value, limit = 500) {
  const valueText = String(value ?? "").replace(/\s+/g, " ").trim();
  return valueText.length > limit ? valueText.slice(0, limit - 1) + "…" : valueText;
}

function usageText(usage) {
  if (!usage || typeof usage !== "object") return "usage available";
  const input = usage.input_tokens ?? usage.inputTokens;
  const output = usage.output_tokens ?? usage.outputTokens;
  const total = usage.total_tokens ?? usage.totalTokens;
  return [
    input !== undefined && "input=" + input,
    output !== undefined && "output=" + output,
    total !== undefined && "total=" + total
  ].filter(Boolean).join(" ") || "usage available";
}

function printable(value) {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function normalize(raw, state) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.type === "thought") return null;
  if (raw.type === "plan") {
    return { type: "progress", kind: "plan", summary: short(printable(raw.entries || raw.data || "plan updated")) };
  }
  if (raw.type === "tool_call") {
    const name = raw.toolName || raw.title || raw.kind || "tool";
    if (raw.toolCallId) state.toolCalls.set(raw.toolCallId, name);
    return {
      type: "progress", kind: "tool",
      summary: "started: " + short(name),
      data: { phase: "started", tool: name, status: raw.status }
    };
  }
  if (raw.type === "tool_call_update") {
    const status = raw.status || "updated";
    const name = state.toolCalls.get(raw.toolCallId) || "tool";
    return {
      type: "progress", kind: "tool",
      summary: short(name + ": " + status),
      data: { phase: status, tool: name, status }
    };
  }
  if (raw.type === "text") {
    const message = String(raw.data || "");
    state.finalMessage += message;
    return message ? { type: "progress", kind: "message", summary: short(message), data: { text: message } } : null;
  }
  if (raw.type === "usage") {
    state.usage = raw.usage || state.usage;
    return { type: "progress", kind: "usage", summary: usageText(raw.usage), data: raw.usage || null };
  }
  if (raw.type === "end") {
    state.sessionId = raw.sessionId || raw.session_id || state.sessionId;
    state.usage = raw.usage || state.usage;
    state.stopReason = raw.stopReason || raw.stop_reason || null;
    return {
      type: "progress", kind: "lifecycle",
      summary: "Grok turn ended" + (state.stopReason ? " (" + state.stopReason + ")" : "")
    };
  }
  if (raw.type === "error") {
    state.error = short(raw.message || "Grok reported an error");
    return { type: "progress", kind: "error", summary: state.error };
  }
  return null;
}

function emit(event, jsonMode) {
  if (!event) return;
  if (jsonMode) {
    process.stdout.write(JSON.stringify(event) + "\n");
    return;
  }
  if (event.type === "session") {
    process.stdout.write("[session] " + (event.sessionId || "starting") + " (" + event.workspacePath + ")\n");
  } else {
    process.stdout.write("[" + (event.kind || event.type) + "] " + (event.summary || "") + "\n");
  }
}

function safeReviewArgs() {
  return ["--permission-mode", "dontAsk", "--tools", READ_ONLY_TOOLS, "--deny", "MCPTool(*)"];
}

function runGrok(args, settings) {
  return new Promise((resolvePromise) => {
    const state = {
      cwd: settings.cwd, workspacePath: settings.workspacePath || settings.cwd,
      worktree: Boolean(settings.worktree), sessionId: null, finalMessage: "",
      usage: null, stopReason: null, error: "", toolCalls: new Map()
    };
    let stdoutBuffer = "";
    let stderrTail = "";
    let interrupted = false;
    let lastEventSignature = "";
    const child = spawn(GROK_BIN, args, { cwd: settings.cwd, stdio: ["ignore", "pipe", "pipe"] });
    const forward = (signal) => {
      interrupted = true;
      if (!child.killed) child.kill(signal);
    };
    const onStdout = (chunk) => {
      stdoutBuffer += chunk;
      let newline;
      while ((newline = stdoutBuffer.indexOf("\n")) >= 0) {
        const line = stdoutBuffer.slice(0, newline).trim();
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        consumeLine(line);
      }
    };
    const consumeLine = (line) => {
      if (!line) return;
      let raw;
      try { raw = JSON.parse(line); }
      catch {
        if (settings.diagnostic) process.stderr.write("[grok:unparsed] ignored line (" + line.length + " chars)\n");
        return;
      }
      const event = normalize(raw, state);
      const signature = event ? event.type + ":" + (event.kind || "") + ":" + (event.summary || "") : "";
      if (event && signature !== lastEventSignature) {
        emit(event, settings.json);
        lastEventSignature = signature;
      } else if (!event && settings.diagnostic) {
        process.stderr.write("[grok:unknown] ignored event type " + short(raw.type || "unknown") + "\n");
      }
    };

    emit({
      type: "session", sessionId: null, cwd: state.cwd,
      workspacePath: state.workspacePath, worktree: state.worktree
    }, settings.json);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", onStdout);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-8192);
      if (settings.diagnostic) process.stderr.write(chunk);
    });
    child.on("error", (error) => {
      state.error = error.code === "ENOENT" ? "Grok executable not found: " + GROK_BIN : error.message;
    });
    process.once("SIGINT", forward);
    process.once("SIGTERM", forward);
    child.on("close", (code, signal) => {
      process.removeListener("SIGINT", forward);
      process.removeListener("SIGTERM", forward);
      if (stdoutBuffer.trim()) consumeLine(stdoutBuffer.trim());
      const cancelled = state.stopReason === "cancelled";
      const childCode = typeof code === "number" ? code : 4;
      const exitCode = interrupted || signal || cancelled ? 130 : (state.error && childCode === 0 ? 4 : childCode);
      const status = interrupted || signal || cancelled ? "interrupted" : (exitCode === 0 && !state.error ? "completed" : "failed");
      const stderrMessage = stderrTail.trim().split("\n").filter(Boolean).at(-1);
      const result = {
        type: "result", status, sessionId: state.sessionId, cwd: state.cwd,
        workspacePath: state.workspacePath, worktree: state.worktree,
        finalMessage: state.finalMessage || null, usage: state.usage,
        stopReason: state.stopReason,
        error: state.error || (status === "failed" ? short(stderrMessage || "Grok exited with code " + exitCode) : null),
        exitCode
      };
      if (settings.json) process.stdout.write(JSON.stringify(result) + "\n");
      else {
        process.stdout.write("[completion] " + status +
          (state.sessionId ? " session=" + state.sessionId : "") +
          " workspace=" + state.workspacePath + "\n");
        if (result.error) process.stdout.write("[error] " + result.error + "\n");
      }
      resolvePromise(exitCode);
    });
  });
}

async function runWithPrompt(options, settings, prompt) {
  const promptFile = createPromptFile(prompt);
  try {
    const args = [
      "--cwd", settings.cwd,
      "--prompt-file", promptFile.filePath,
      "--output-format", "streaming-json"
    ];
    if (settings.mode === "review") args.push(...safeReviewArgs());
    else args.push("--always-approve");
    if (settings.resumeId) args.push("--resume", settings.resumeId);
    if (options.model) args.push("--model", options.model);
    process.exitCode = await runGrok(args, { ...options, ...settings });
  } finally {
    rmSync(promptFile.directoryPath, { recursive: true, force: true });
  }
}

function runModels(options) {
  if (options.positionals.length) fail("models accepts no positional arguments");
  const result = spawnSync(GROK_BIN, ["models"], { encoding: "utf8" });
  if (result.error) fail(result.error.code === "ENOENT" ? "Grok executable not found: " + GROK_BIN : result.error.message, 3);
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exitCode = typeof result.status === "number" ? result.status : 4;
}

async function execute(options) {
  if (options.command === "help") return help();
  if (options.command === "version") return process.stdout.write(VERSION + "\n");
  if (options.command === "models") return runModels(options);
  if (!["run", "review", "resume"].includes(options.command)) fail("unknown command: " + options.command);

  const cwd = directory(options.cwd);
  if (options.command === "run") {
    if (options.positionals.length) fail("run accepts no positional arguments");
    if (options.worktreeRef && !options.worktree) fail("--worktree-ref requires --worktree");
    const prompt = withIntent("implement", await readPrompt(options.prompt));
    const workspace = options.worktree
      ? createWorktree(cwd, options)
      : { cwd, workspacePath: cwd, worktree: false };
    return runWithPrompt(options, { ...workspace, mode: "implement" }, prompt);
  }

  if (options.command === "review") {
    if (options.positionals.length) fail("review accepts no positional arguments");
    if (options.worktree || options.worktreeRef) fail("review does not support worktree options");
    const targets = [Boolean(options.uncommitted), options.base !== undefined, options.commit !== undefined].filter(Boolean).length;
    if (targets !== 1) fail("review requires exactly one of --uncommitted, --base, or --commit");
    const focus = await readPrompt(options.prompt, false);
    const prompt = reviewPrompt(focus, collectDiff(cwd, options));
    return runWithPrompt(options, { cwd, workspacePath: cwd, worktree: false, mode: "review" }, prompt);
  }

  const sessionId = options.positionals[0];
  if (!sessionId || options.positionals.length > 1) fail("resume requires exactly one SESSION_ID");
  if (options.worktree || options.worktreeRef || options.uncommitted || options.base !== undefined || options.commit !== undefined) {
    fail("resume does not support worktree or review-target options");
  }
  if (options.mode && !["implement", "review"].includes(options.mode)) fail("--mode must be implement or review");
  const mode = options.mode || "implement";
  const prompt = withIntent(mode === "review" ? "review" : "resume", await readPrompt(options.prompt));
  return runWithPrompt(options, { cwd, workspacePath: cwd, worktree: false, mode, resumeId: sessionId }, prompt);
}

Promise.resolve().then(() => execute(parse(process.argv.slice(2)))).catch((error) => {
  process.stderr.write("grok-delegate: " + (error.message || String(error)) + "\n");
  process.exitCode = error.exitCode || 4;
});
