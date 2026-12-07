#!/usr/bin/env node
"use strict";

const { spawn, spawnSync } = require("node:child_process");
const { existsSync, mkdirSync, readFileSync, statSync } = require("node:fs");
const { basename, dirname, join, resolve } = require("node:path");
const { randomBytes } = require("node:crypto");
const { homedir } = require("node:os");

const VERSION = "0.1.0";
const CODEX_BIN = process.env.CODEX_DELEGATE_CODEX_BIN || "codex";
const PROMPT_WARN_CHARS = 16000;
const PROMPT_MAX_CHARS = 48000;
const INLINE_DIFF_MAX_BYTES = 16384;

const VALID_PERMISSIONS = new Set(["auto", "workspace-write", "read-only", "yolo"]);
const VALID_EFFORTS = new Set(["none", "low", "medium", "high", "xhigh", "max", "ultra"]);

function fail(message, code = 2) {
  const error = new Error(message);
  error.exitCode = code;
  throw error;
}

function help() {
  process.stdout.write(
    `Codex Delegate ${VERSION}\n\n` +
    `Usage:\n` +
    `  codex-delegate run [--cwd DIR] [--prompt TEXT | --brief-file FILE] [--model SLUG] [--effort LEVEL] [--permission auto|workspace-write|read-only|yolo] [--yolo] [--worktree[=NAME]] [--worktree-base REF] [--image FILE]... [--add-dir DIR]... [--profile NAME] [--schema FILE] [--ephemeral] [--json] [--diagnostic]\n` +
    `  codex-delegate review [--cwd DIR] (--uncommitted | --base REF | --commit SHA) [--adversarial] [--prompt FOCUS | --brief-file FILE] [--model SLUG] [--effort LEVEL] [--profile NAME] [--schema FILE] [--ephemeral] [--json] [--diagnostic]\n` +
    `  codex-delegate resume THREAD_ID [--cwd DIR] [--mode implement|review] [--prompt TEXT | --brief-file FILE] [--model SLUG] [--effort LEVEL] [--permission auto|workspace-write|read-only|yolo] [--yolo] [--image FILE]... [--profile NAME] [--schema FILE] [--ephemeral] [--json] [--diagnostic]\n` +
    `  codex-delegate fork THREAD_ID [--cwd DIR] [--prompt TEXT | --brief-file FILE] [--model SLUG] [--effort LEVEL] [--permission auto|workspace-write|read-only|yolo] [--yolo] [--image FILE]... [--profile NAME] [--schema FILE] [--ephemeral] [--json] [--diagnostic]\n` +
    `  codex-delegate models [--all] [--json]\n` +
    `  codex-delegate doctor [--network-only] [--json]\n\n` +
    `If --cwd is omitted, all commands default to the current working directory.\n` +
    `If --prompt and --brief-file are omitted, run, review, resume, and fork read from stdin.\n` +
    `run, resume (implement), and fork default to --permission auto (--approve-for-me).\n` +
    `review and resume --mode review always enforce --sandbox read-only --ask-for-approval never.\n` +
    `Prompts over ${PROMPT_WARN_CHARS} Unicode characters warn; prompts over ${PROMPT_MAX_CHARS} are rejected.\n`
  );
}

function parse(argv) {
  const command = argv.shift();
  if (!command || command === "help" || command === "--help" || command === "-h") return { command: "help" };
  if (command === "--version" || command === "-V") return { command: "version" };

  const options = {
    command,
    json: false,
    diagnostic: false,
    worktree: false,
    uncommitted: false,
    adversarial: false,
    ephemeral: false,
    yolo: false,
    all: false,
    networkOnly: false,
    images: [],
    addDirs: [],
    usedFlags: new Set()
  };
  const positionals = [];
  const singleValues = new Set([
    "--cwd",
    "--prompt",
    "--brief-file",
    "--model",
    "--effort",
    "--permission",
    "--worktree-base",
    "--base",
    "--commit",
    "--mode",
    "--profile",
    "--schema"
  ]);
  const booleanFlags = new Map([
    ["--json", "json"],
    ["--diagnostic", "diagnostic"],
    ["--uncommitted", "uncommitted"],
    ["--adversarial", "adversarial"],
    ["--ephemeral", "ephemeral"],
    ["--yolo", "yolo"],
    ["--all", "all"],
    ["--network-only", "networkOnly"]
  ]);

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (booleanFlags.has(arg)) {
      options[booleanFlags.get(arg)] = true;
      options.usedFlags.add(arg);
    } else if (arg === "--worktree") {
      options.worktree = true;
      options.usedFlags.add("--worktree");
    } else if (arg.startsWith("--worktree=")) {
      options.worktree = true;
      options.worktreeName = arg.slice("--worktree=".length);
      options.usedFlags.add("--worktree");
      if (!options.worktreeName) fail("--worktree=NAME requires a non-empty name");
    } else if (arg === "--image" || arg === "-i") {
      if (index + 1 >= argv.length) fail(`${arg} requires a value`);
      options.images.push(argv[++index]);
      options.usedFlags.add("--image");
    } else if (arg.startsWith("--image=")) {
      const value = arg.slice("--image=".length);
      if (!value) fail("--image requires a value");
      options.images.push(value);
      options.usedFlags.add("--image");
    } else if (arg === "--add-dir") {
      if (index + 1 >= argv.length) fail("--add-dir requires a value");
      options.addDirs.push(argv[++index]);
      options.usedFlags.add("--add-dir");
    } else if (arg.startsWith("--add-dir=")) {
      const value = arg.slice("--add-dir=".length);
      if (!value) fail("--add-dir requires a value");
      options.addDirs.push(value);
      options.usedFlags.add("--add-dir");
    } else if (singleValues.has(arg)) {
      if (index + 1 >= argv.length) fail(`${arg} requires a value`);
      const key = arg.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      options[key] = argv[++index];
      options.usedFlags.add(arg);
    } else if (arg.startsWith("--") && arg.includes("=")) {
      const eq = arg.indexOf("=");
      const flag = arg.slice(0, eq);
      const value = arg.slice(eq + 1);
      if (!singleValues.has(flag)) fail(`unknown option: ${flag}`);
      const key = flag.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      options[key] = value;
      options.usedFlags.add(flag);
    } else if (arg.startsWith("-")) {
      fail(`unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  options.positionals = positionals;
  return options;
}

function assertAllowedFlags(command, usedFlags, allowed) {
  for (const flag of usedFlags) {
    if (!allowed.has(flag)) {
      fail(`${command} does not support ${flag}`);
    }
  }
}

function validateGitRef(value, label) {
  if (!value || !String(value).trim()) fail(`${label} requires a non-empty Git ref`);
  if (String(value).startsWith("-")) fail(`${label} must not start with '-'`);
  return String(value);
}

function directory(value, { required = true, label = "--cwd" } = {}) {
  if (!value) {
    if (required) fail(`${label} is required`);
    return resolve(process.cwd());
  }
  const dirPath = resolve(value);
  try {
    if (!statSync(dirPath).isDirectory()) fail(`not a directory: ${dirPath}`);
  } catch (error) {
    if (error && error.code === "ENOENT") fail(`directory does not exist: ${dirPath}`);
    throw error;
  }
  return dirPath;
}

function existingFile(value, label) {
  const filePath = resolve(value);
  try {
    if (!statSync(filePath).isFile()) fail(`${label} is not a file: ${filePath}`);
  } catch (error) {
    if (error && error.code === "ENOENT") fail(`${label} does not exist: ${filePath}`);
    throw error;
  }
  return filePath;
}

function validatedSchema(value) {
  const filePath = existingFile(value, "--schema");
  try {
    JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    fail(`--schema must be valid JSON: ${error.message}`);
  }
  return filePath;
}

function git(cwd, args, maxBuffer = 64 * 1024 * 1024) {
  return spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer });
}

function gitRoot(cwd) {
  const result = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (result.error) {
    if (result.error.code === "ENOENT") fail("git executable not found", 3);
    fail(`git could not run: ${result.error.message}`, 3);
  }
  return result.status === 0 ? resolve(result.stdout.trim()) : null;
}

function generatedWorktreeName() {
  const stamp = new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14);
  return `task-${stamp}-${randomBytes(3).toString("hex")}`;
}

function createWorktree(cwd, options) {
  const root = gitRoot(cwd);
  if (!root) fail("--worktree requires a Git repository");
  const name = options.worktreeName || generatedWorktreeName();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) || name.endsWith(".")) {
    fail("worktree name must use letters, numbers, dots, underscores, or hyphens");
  }

  const repoName = basename(root) || "repo";
  const parent = join(dirname(root), `${repoName}-codex-worktrees`);
  const worktreePath = join(parent, name);
  const branch = `codex-delegate/${name}`;
  if (existsSync(worktreePath)) fail(`worktree path already exists: ${worktreePath}`);

  mkdirSync(parent, { recursive: true });
  const baseRef = options.worktreeBase ? validateGitRef(options.worktreeBase, "--worktree-base") : "HEAD";
  const result = git(root, ["worktree", "add", "-b", branch, worktreePath, baseRef]);
  if (result.error) fail(`git worktree could not run: ${result.error.message}`, 3);
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "git worktree add failed").trim();
    fail(`could not create worktree: ${detail}`);
  }
  return { cwd: worktreePath, workspacePath: worktreePath, worktree: true, worktreeName: name, branch };
}

async function readPromptInput(options, { required = true } = {}) {
  if (options.prompt !== undefined && options.briefFile !== undefined) {
    fail("provide task instructions via only one of --prompt, --brief-file, or stdin");
  }

  let body = "";
  if (options.prompt !== undefined) {
    body = options.prompt;
  } else if (options.briefFile !== undefined) {
    const filePath = existingFile(options.briefFile, "--brief-file");
    body = readFileSync(filePath, "utf8");
  } else if (!process.stdin.isTTY) {
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) body += chunk;
  }

  if (required && !body.trim()) {
    fail("a prompt is required through --prompt, --brief-file, or stdin");
  }
  return body || "";
}

function checkPromptLength(prompt) {
  const length = [...String(prompt || "")].length;
  if (length > PROMPT_MAX_CHARS) {
    fail(
      `prompt exceeds ${PROMPT_MAX_CHARS} Unicode characters (${length}); split the task or reference large design documents by file path`
    );
  }
  if (length > PROMPT_WARN_CHARS) {
    process.stderr.write(
      `[warning] task prompt is ${length} Unicode characters; consider referencing large background docs by file path\n`
    );
  }
}

function withIntent(intent, body) {
  const marker = `CODEX_EXECUTION_INTENT: ${intent}`;
  const text = String(body || "");
  const forwarded = text ? `${marker}\n\n${text}` : marker;
  checkPromptLength(forwarded);
  return forwarded;
}

function resolvePermission(options, defaultPermission) {
  let permission = options.permission || defaultPermission;
  if (options.yolo) {
    if (options.permission && options.permission !== "yolo") {
      fail("--yolo cannot be combined with a different --permission value");
    }
    permission = "yolo";
  }
  if (!VALID_PERMISSIONS.has(permission)) {
    fail(`invalid --permission: ${permission} (expected auto, workspace-write, read-only, or yolo)`);
  }
  return permission;
}

function validateEffort(effort) {
  if (effort === undefined) return undefined;
  if (!VALID_EFFORTS.has(effort)) {
    fail(`invalid --effort: ${effort} (expected ${[...VALID_EFFORTS].join(", ")})`);
  }
  return effort;
}

function topLevelPrefix(permission, cwd, options) {
  const args = ["-C", cwd];
  if (permission === "auto") {
    args.push("--approve-for-me");
  } else if (permission === "yolo") {
    args.push("--dangerously-bypass-approvals-and-sandbox");
  } else {
    args.push("--sandbox", permission, "--ask-for-approval", "never");
  }
  if (options.profile) {
    args.push("-p", options.profile);
  }
  if (options.effort) {
    args.push("-c", `model_reasoning_effort="${options.effort}"`);
  }
  return args;
}

function hasHeadCommit(root) {
  return git(root, ["rev-parse", "--verify", "HEAD"]).status === 0;
}

function collectReviewTarget(cwd, options) {
  const root = gitRoot(cwd);
  if (!root) fail("review requires a Git repository");

  let diff = "";
  let stat = "";
  let targetSummary = "";
  let inspectHints = [];
  let untrackedFiles = [];

  if (options.uncommitted) {
    targetSummary = "Uncommitted changes (staged, unstaged, and non-ignored untracked files)";
    const headExists = hasHeadCommit(root);
    if (headExists) {
      const diffRes = git(root, ["diff", "--no-ext-diff", "--no-color", "--unified=3", "HEAD", "--"]);
      if (diffRes.error || diffRes.status !== 0) {
        fail(`could not read uncommitted diff: ${(diffRes.stderr || "").trim() || "git diff failed"}`);
      }
      diff = diffRes.stdout;
      const statRes = git(root, ["diff", "--stat", "HEAD", "--"]);
      stat = statRes.status === 0 ? statRes.stdout.trim() : "";
      inspectHints.push("git diff HEAD -- <path>");
    } else {
      const staged = git(root, ["diff", "--cached", "--no-ext-diff", "--no-color", "--unified=3", "--"]);
      const unstaged = git(root, ["diff", "--no-ext-diff", "--no-color", "--unified=3", "--"]);
      diff = [staged.stdout, unstaged.stdout].filter(Boolean).join("\n");
      const stagedStat = git(root, ["diff", "--cached", "--stat", "--"]);
      const unstagedStat = git(root, ["diff", "--stat", "--"]);
      stat = [stagedStat.stdout.trim(), unstagedStat.stdout.trim()].filter(Boolean).join("\n");
      inspectHints.push("git diff --cached", "git diff");
    }

    const untracked = git(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
    if (untracked.error || untracked.status !== 0) {
      fail(`could not list untracked files: ${(untracked.stderr || "").trim() || "git ls-files failed"}`);
    }
    untrackedFiles = untracked.stdout.split("\0").filter(Boolean);
    for (const relPath of untrackedFiles) {
      const absPath = resolve(root, relPath);
      const added = git(root, ["diff", "--no-index", "--no-ext-diff", "--no-color", "--unified=3", "--", "/dev/null", absPath]);
      if (added.error) fail(`could not read untracked file ${relPath}: ${added.error.message}`);
      if (added.status > 1) fail(`could not diff untracked file ${relPath}: ${(added.stderr || "").trim()}`);
      if (added.status === 1) diff += (diff ? "\n" : "") + added.stdout;
    }
    if (untrackedFiles.length > 0) {
      inspectHints.push("git status --short");
    }
  } else if (options.base !== undefined) {
    targetSummary = `Branch diff against base ref \`${options.base}\` (${options.base}...HEAD)`;
    const diffRes = git(root, ["diff", "--no-ext-diff", "--no-color", "--unified=3", `${options.base}...HEAD`, "--"]);
    if (diffRes.error || diffRes.status !== 0) {
      fail(`could not read base diff: ${(diffRes.stderr || "").trim() || "git diff failed"}`);
    }
    diff = diffRes.stdout;
    const statRes = git(root, ["diff", "--stat", `${options.base}...HEAD`, "--"]);
    stat = statRes.status === 0 ? statRes.stdout.trim() : "";
    inspectHints.push(`git diff ${options.base}...HEAD -- <path>`);
  } else {
    targetSummary = `Single commit \`${options.commit}\``;
    const diffRes = git(root, ["show", "--no-ext-diff", "--no-color", "--find-renames", "--format=fuller", options.commit, "--"]);
    if (diffRes.error || diffRes.status !== 0) {
      fail(`could not read commit diff: ${(diffRes.stderr || "").trim() || "git show failed"}`);
    }
    diff = diffRes.stdout;
    const statRes = git(root, ["show", "--stat", "--format=short", options.commit, "--"]);
    stat = statRes.status === 0 ? statRes.stdout.trim() : "";
    inspectHints.push(`git show ${options.commit} -- <path>`);
  }

  if (!diff.trim() && untrackedFiles.length === 0) {
    fail("no changes found for the requested review target");
  }
  return { diff, stat, targetSummary, inspectHints, untrackedFiles };
}

function buildCustomReviewPrompt(targetInfo, focus, adversarial) {
  const sections = [];
  if (adversarial) {
    sections.push(
      "Perform a skeptical, adversarial read-only code review. Do not modify any files.\n" +
      "Actively challenge:\n" +
      "- Architectural and design assumptions (what breaks if upstream/downstream behavior drifts?)\n" +
      "- Auth, permission boundaries, injection vectors, and untrusted input handling\n" +
      "- Race conditions, partial failures, missing rollback/cleanup, and swallowed errors\n" +
      "- Edge cases, backwards-compatibility regressions, and missing high-value tests\n" +
      "Report only concrete, evidence-backed findings ordered by severity with exact file paths and line references."
    );
  } else {
    sections.push(
      "Perform a thorough read-only code review for correctness, security issues, regressions, and missing tests. Do not modify any files.\n" +
      "Report concrete findings ordered by severity with exact file paths and line references."
    );
  }

  sections.push(`Review target:\n${targetInfo.targetSummary}`);

  if (focus.trim()) {
    sections.push(`Additional review focus:\n${focus.trim()}`);
  }

  const diffBytes = Buffer.byteLength(targetInfo.diff, "utf8");
  if (diffBytes <= INLINE_DIFF_MAX_BYTES && targetInfo.diff.trim()) {
    sections.push(`Git diff:\n\`\`\`diff\n${targetInfo.diff.trimEnd()}\n\`\`\``);
  } else {
    const statBlock = [
      `The full diff is ${diffBytes} bytes (exceeds ${INLINE_DIFF_MAX_BYTES}-byte inline limit). Inspect changed files directly using read-only tools or git commands.`,
      targetInfo.stat ? `Diff stat:\n${targetInfo.stat}` : "",
      targetInfo.untrackedFiles.length ? `Untracked files:\n${targetInfo.untrackedFiles.map((file) => `- ${file}`).join("\n")}` : "",
      targetInfo.inspectHints.length ? `Suggested read-only inspection commands:\n${targetInfo.inspectHints.map((cmd) => `- ${cmd}`).join("\n")}` : ""
    ].filter(Boolean).join("\n\n");
    sections.push(statBlock);
  }

  return withIntent(adversarial ? "adversarial-review" : "review", sections.join("\n\n"));
}

function short(value, limit = 500) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function commandText(item) {
  if (typeof item.command === "string") return item.command;
  if (Array.isArray(item.command)) return item.command.join(" ");
  return item.parsed_cmd || item.cmd || "command";
}

function usageText(usage) {
  if (!usage || typeof usage !== "object") return "usage available";
  const input = usage.input_tokens ?? usage.inputTokens;
  const cached = usage.cached_input_tokens ?? usage.cachedInputTokens;
  const output = usage.output_tokens ?? usage.outputTokens;
  const total = usage.total_tokens ?? usage.totalTokens;
  return [
    input !== undefined && `input=${input}`,
    cached !== undefined && `cached=${cached}`,
    output !== undefined && `output=${output}`,
    total !== undefined && `total=${total}`
  ].filter(Boolean).join(" ") || "usage available";
}

function formatPlanItems(items) {
  if (typeof items === "string") return items;
  if (Array.isArray(items)) {
    return items
      .map((entry) => {
        if (typeof entry === "string") return entry;
        if (entry && typeof entry === "object") {
          const mark = entry.completed ? "[x]" : "[ ]";
          return `${mark} ${entry.text || entry.step || entry.title || JSON.stringify(entry)}`;
        }
        return String(entry);
      })
      .join("; ");
  }
  return JSON.stringify(items);
}

function normalize(raw, state, settings) {
  if (!raw || typeof raw !== "object") return null;
  const type = raw.type;

  if (type === "thread.started" || type === "session_configured") {
    state.threadId = raw.thread_id || raw.threadId || raw.session_id || raw.sessionId || state.threadId;
    state.workspacePath = raw.cwd || raw.workspace_path || raw.workspacePath || state.workspacePath;
    return {
      type: "session",
      threadId: state.threadId || null,
      cwd: state.cwd,
      workspacePath: state.workspacePath || state.cwd,
      worktree: state.worktree,
      branch: state.branch || null
    };
  }

  if (type === "turn.started" || type === "task_started") {
    return { type: "progress", kind: "lifecycle", summary: "Codex turn started" };
  }

  if (type === "turn.failed" || type === "error") {
    const message = short(raw.error?.message || raw.message || raw.error || "Codex reported an error");
    state.error = message;
    return { type: "progress", kind: "error", summary: message };
  }

  if (type === "warning") {
    return { type: "progress", kind: "warning", summary: short(raw.message || raw.warning) };
  }

  if (type === "turn.completed") {
    state.usage = raw.usage || raw.token_usage || state.usage;
    return state.usage
      ? { type: "progress", kind: "usage", summary: usageText(state.usage), data: state.usage }
      : null;
  }

  if (type === "plan" || type === "plan.updated" || type === "turn.plan.updated") {
    return { type: "progress", kind: "plan", summary: short(formatPlanItems(raw.summary || raw.plan || raw.steps)) };
  }

  if (type !== "item.started" && type !== "item.updated" && type !== "item.completed") {
    return null;
  }

  const item = raw.item || {};
  const phase = type.slice("item.".length);

  if (item.type === "reasoning") {
    if (settings.diagnostic && item.text) {
      process.stderr.write(`[codex:reasoning] ${short(item.text, 240)}\n`);
    }
    return null;
  }

  if (item.type === "agent_message") {
    const message = item.text ?? item.content;
    if (!message) return null;
    state.finalMessage = typeof message === "string" ? message : JSON.stringify(message);
    return { type: "progress", kind: "message", summary: short(state.finalMessage) };
  }

  if (item.type === "command_execution" || item.type === "command") {
    const command = commandText(item);
    const exitCode = item.exit_code ?? item.exitCode;
    return {
      type: "progress",
      kind: "command",
      summary: `${phase}: ${short(command, 300)}${exitCode === undefined ? "" : ` (exit ${exitCode})`}`,
      data: { phase, command, status: item.status, exitCode }
    };
  }

  if (item.type === "file_change" || item.type === "file_changes") {
    const changes = item.changes || item.files || [];
    const summary = Array.isArray(changes)
      ? changes.map((change) => (typeof change === "string" ? change : change.path || change.file || JSON.stringify(change))).join(", ")
      : String(changes);
    return {
      type: "progress",
      kind: "file",
      summary: short(summary || `${phase}: file changes`),
      data: { phase, changes }
    };
  }

  if (item.type === "mcp_tool_call" || item.type === "tool_call") {
    const toolLabel = item.server && item.tool
      ? `${item.server}.${item.tool}`
      : (item.tool || item.name || "tool");
    return {
      type: "progress",
      kind: "tool",
      summary: `${phase}: ${short(toolLabel)}`,
      data: { phase, server: item.server || null, tool: item.tool || item.name || null, status: item.status }
    };
  }

  if (item.type === "todo_list" || item.type === "plan") {
    return {
      type: "progress",
      kind: "plan",
      summary: short(formatPlanItems(item.items || item.text || item.plan))
    };
  }

  if (item.type === "web_search") {
    return {
      type: "progress",
      kind: "search",
      summary: `${phase}: ${short(item.query || item.text || "web search")}`,
      data: { phase, query: item.query || null }
    };
  }

  if (item.type === "error") {
    const message = short(item.message || item.text || "Codex item error");
    state.error = message;
    return { type: "progress", kind: "error", summary: message };
  }

  return null;
}

function emit(event, jsonMode) {
  if (!event) return;
  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(event)}\n`);
    return;
  }
  if (event.type === "session") {
    const branchPart = event.branch ? ` branch=${event.branch}` : "";
    process.stdout.write(`[session] ${event.threadId || "starting"} (${event.workspacePath}${branchPart})\n`);
  } else {
    process.stdout.write(`[${event.kind || event.type}] ${event.summary || ""}\n`);
  }
}

function runCodex(args, settings) {
  return new Promise((resolvePromise) => {
    const state = {
      cwd: settings.cwd,
      workspacePath: settings.workspacePath || settings.cwd,
      worktree: Boolean(settings.worktree),
      branch: settings.branch || null,
      threadId: null,
      finalMessage: "",
      usage: null,
      error: ""
    };

    const useStdin = settings.prompt !== null && settings.prompt !== undefined;
    const child = spawn(CODEX_BIN, args, {
      cwd: state.workspacePath,
      stdio: [useStdin ? "pipe" : "ignore", "pipe", "pipe"]
    });

    let stdoutBuffer = "";
    let stderrTail = "";
    let interrupted = false;
    let lastEventSignature = "";

    const forward = (signal) => {
      interrupted = true;
      if (!child.killed) child.kill(signal);
    };

    const consumeLine = (line) => {
      if (!line) return;
      let raw;
      try {
        raw = JSON.parse(line);
      } catch {
        if (settings.diagnostic) {
          process.stderr.write(`[codex:unparsed] ${short(line, 1000)}\n`);
        }
        return;
      }
      const event = normalize(raw, state, settings);
      const signature = event ? `${event.type}:${event.kind || ""}:${event.summary || ""}` : "";
      if (event && signature !== lastEventSignature) {
        emit(event, settings.json);
        lastEventSignature = signature;
      } else if (!event && raw.item?.type !== "reasoning" && settings.diagnostic) {
        process.stderr.write(`[codex:unknown] ${short(line, 1000)}\n`);
      }
    };

    if (useStdin && child.stdin) {
      child.stdin.on("error", (error) => {
        if (error.code !== "EPIPE") state.error = error.message;
      });
      child.stdin.end(settings.prompt);
    }

    process.once("SIGINT", forward);
    process.once("SIGTERM", forward);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdoutBuffer += chunk;
      let newline;
      while ((newline = stdoutBuffer.indexOf("\n")) >= 0) {
        const line = stdoutBuffer.slice(0, newline).trim();
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        consumeLine(line);
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderrTail = `${stderrTail}${chunk}`.slice(-8192);
      if (settings.diagnostic) process.stderr.write(chunk);
    });

    child.on("error", (error) => {
      state.error = error.code === "ENOENT"
        ? `Codex executable not found: ${CODEX_BIN}`
        : error.message;
      if (error.code === "ENOENT") state.spawnMissing = true;
    });

    child.on("close", (code, signal) => {
      process.removeListener("SIGINT", forward);
      process.removeListener("SIGTERM", forward);
      if (stdoutBuffer.trim()) consumeLine(stdoutBuffer.trim());

      const childCode = typeof code === "number" ? code : (state.spawnMissing ? 3 : 4);
      const exitCode = interrupted || signal
        ? 130
        : (state.error && childCode === 0 ? 4 : childCode);
      const status = interrupted || signal
        ? "interrupted"
        : (exitCode === 0 && !state.error ? "completed" : "failed");
      const stderrMessage = stderrTail.trim().split("\n").filter(Boolean).at(-1);
      const result = {
        type: "result",
        status,
        threadId: state.threadId,
        cwd: state.cwd,
        workspacePath: state.workspacePath,
        worktree: state.worktree,
        branch: state.branch,
        finalMessage: state.finalMessage || null,
        usage: state.usage,
        error: state.error || (status === "failed" ? short(stderrMessage || `Codex exited with code ${exitCode}`) : null),
        exitCode
      };

      if (settings.json) {
        process.stdout.write(`${JSON.stringify(result)}\n`);
      } else {
        if (result.finalMessage) {
          process.stdout.write(`[final]\n${result.finalMessage.trimEnd()}\n`);
        }
        const sessionPart = state.threadId ? ` session=${state.threadId}` : "";
        const branchPart = state.branch ? ` branch=${state.branch}` : "";
        process.stdout.write(`[completion] ${status}${sessionPart} workspace=${state.workspacePath}${branchPart}\n`);
        if (result.error) process.stdout.write(`[error] ${result.error}\n`);
      }
      resolvePromise(exitCode);
    });
  });
}

function expandHome(filePath) {
  if (!filePath) return filePath;
  if (filePath === "~") return homedir();
  if (filePath.startsWith("~/")) return join(homedir(), filePath.slice(2));
  return filePath;
}

function parseTopLevelTomlStrings(content) {
  const result = {};
  for (const rawLine of String(content || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) break;
    const match = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/);
    if (match) {
      result[match[1]] = match[2] !== undefined ? match[2] : match[3];
    }
  }
  return result;
}

function runModels(options) {
  if (options.positionals.length) fail("models accepts no positional arguments");
  assertAllowedFlags("models", options.usedFlags, new Set(["--all", "--json"]));
  const codexHome = resolve(process.env.CODEX_HOME || join(homedir(), ".codex"));
  const configPath = join(codexHome, "config.toml");

  let topConfig = {};
  if (existsSync(configPath)) {
    try {
      topConfig = parseTopLevelTomlStrings(readFileSync(configPath, "utf8"));
    } catch (error) {
      fail(`failed to read ${configPath}: ${error.message}`, 4);
    }
  }

  const configuredCatalog = topConfig.model_catalog_json
    ? resolve(expandHome(topConfig.model_catalog_json))
    : null;
  const defaultCache = join(codexHome, "models_cache.json");

  let catalogSource = null;
  if (configuredCatalog && existsSync(configuredCatalog)) catalogSource = configuredCatalog;
  else if (existsSync(defaultCache)) catalogSource = defaultCache;

  if (!catalogSource) {
    fail(
      `no Codex model catalog found (checked ${[configuredCatalog, defaultCache].filter(Boolean).join(", ")})`,
      3
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(catalogSource, "utf8"));
  } catch (error) {
    fail(`invalid JSON in ${catalogSource}: ${error.message}`, 4);
  }

  const rawModels = Array.isArray(parsed) ? parsed : (parsed.models || []);
  const filtered = rawModels
    .filter((model) => options.all || !model.visibility || model.visibility === "list")
    .map((model) => {
      const slug = model.slug || model.id || model.name;
      const efforts = Array.isArray(model.supported_reasoning_levels)
        ? model.supported_reasoning_levels.map((entry) => (typeof entry === "string" ? entry : entry.effort)).filter(Boolean)
        : (Array.isArray(model.reasoning_efforts) ? model.reasoning_efforts : []);
      return {
        slug,
        displayName: model.display_name || model.name || slug,
        visibility: model.visibility || "list",
        contextWindow: model.context_window ?? model.contextWindow ?? null,
        reasoningEfforts: efforts,
        isDefault: Boolean(topConfig.model && slug === topConfig.model)
      };
    });

  const payload = {
    defaultModel: topConfig.model || null,
    defaultEffort: topConfig.model_reasoning_effort || null,
    catalogSource,
    models: filtered
  };

  if (options.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }

  if (payload.defaultModel || payload.defaultEffort) {
    const parts = [
      payload.defaultModel && `model=${payload.defaultModel}`,
      payload.defaultEffort && `effort=${payload.defaultEffort}`
    ].filter(Boolean);
    process.stdout.write(`default: ${parts.join(" ")}\n`);
  }
  process.stdout.write(`catalog: ${catalogSource}\n`);
  for (const model of filtered) {
    const marker = model.isDefault ? "* " : "  ";
    const namePart = model.displayName && model.displayName !== model.slug ? ` — ${model.displayName}` : "";
    const ctxPart = model.contextWindow ? ` context=${model.contextWindow}` : "";
    const effortPart = model.reasoningEfforts.length ? ` effort=[${model.reasoningEfforts.join(",")}]` : "";
    const hiddenPart = model.visibility !== "list" ? ` (${model.visibility})` : "";
    process.stdout.write(`${marker}${model.slug}${namePart}${ctxPart}${effortPart}${hiddenPart}\n`);
  }
}

function runDoctor(options) {
  if (options.positionals.length) fail("doctor accepts no positional arguments");
  assertAllowedFlags("doctor", options.usedFlags, new Set(["--network-only", "--json"]));
  const args = ["doctor", "--json"];
  if (options.networkOnly) args.push("--network-only");
  const result = spawnSync(CODEX_BIN, args, { encoding: "utf8" });
  if (result.error) {
    fail(
      result.error.code === "ENOENT"
        ? `Codex executable not found: ${CODEX_BIN}`
        : result.error.message,
      3
    );
  }
  if (options.json) {
    if (result.stdout) process.stdout.write(result.stdout.endsWith("\n") ? result.stdout : `${result.stdout}\n`);
    if (result.stderr && !result.stdout) process.stderr.write(result.stderr);
    process.exitCode = typeof result.status === "number" ? result.status : 4;
    return;
  }

  let report = null;
  try {
    report = JSON.parse(result.stdout || "");
  } catch {
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    process.exitCode = typeof result.status === "number" ? result.status : 4;
    return;
  }

  const version = report.codexVersion || report.cli_version || report.version || report.codex_version || null;
  const overallStatus = report.overallStatus || report.overall_status || null;
  const checks = Array.isArray(report.checks)
    ? report.checks
    : report.checks && typeof report.checks === "object"
      ? Object.values(report.checks)
      : Array.isArray(report.rows)
        ? report.rows
        : Array.isArray(report.sections)
          ? report.sections.flatMap((section) => Array.isArray(section.checks) ? section.checks : [])
          : [];

  if (version) process.stdout.write(`codex: ${version}${overallStatus ? ` (${overallStatus})` : ""}\n`);
  if (report.summary && typeof report.summary === "object") {
    const summaryPairs = Object.entries(report.summary)
      .filter(([, value]) => typeof value === "number" || typeof value === "string")
      .map(([key, value]) => `${key}=${value}`);
    if (summaryPairs.length) process.stdout.write(`summary: ${summaryPairs.join(" ")}\n`);
  }

  const problems = checks.filter((check) => {
    const status = String(check.status || check.level || check.state || "").toLowerCase();
    return status && !["ok", "pass", "passed", "healthy", "info"].includes(status);
  });

  if (checks.length > 0 && !report.summary) {
    process.stdout.write(`checks: total=${checks.length} issues=${problems.length}\n`);
  }

  if (problems.length > 0) {
    for (const issue of problems) {
      const status = issue.status || issue.level || "issue";
      const label = issue.id || issue.name || issue.check || "check";
      const detail = short(issue.summary || issue.message || issue.detail || "");
      const fix = issue.remediation ? ` -> ${short(issue.remediation, 200)}` : "";
      process.stdout.write(`[${status}] ${label}${detail ? `: ${detail}` : ""}${fix}\n`);
    }
  } else if (checks.length > 0 || result.status === 0) {
    process.stdout.write("status: healthy\n");
  } else {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  }

  process.exitCode = typeof result.status === "number" ? result.status : 4;
}

function appendCommonExecFlags(args, options, { allowImages = false, allowAddDirs = false } = {}) {
  if (options.model) args.push("-m", options.model);
  if (options.ephemeral) args.push("--ephemeral");
  if (options.schema) args.push("--output-schema", validatedSchema(options.schema));
  if (allowImages) {
    for (const image of options.images) {
      args.push("-i", existingFile(image, "--image"));
    }
  }
  if (allowAddDirs) {
    for (const extraDir of options.addDirs) {
      args.push("--add-dir", directory(extraDir, { required: true, label: "--add-dir" }));
    }
  }
}

async function execute(options) {
  if (options.command === "help") return help();
  if (options.command === "version") return process.stdout.write(`${VERSION}\n`);
  if (options.command === "models") return runModels(options);
  if (options.command === "doctor") return runDoctor(options);
  if (!["run", "review", "resume", "fork"].includes(options.command)) {
    fail(`unknown command: ${options.command}`);
  }

  validateEffort(options.effort);

  if (options.command === "run") {
    if (options.positionals.length) fail("run accepts no positional arguments; use --prompt, --brief-file, or stdin");
    if (options.uncommitted || options.base !== undefined || options.commit !== undefined || options.adversarial) {
      fail("run does not support review target options");
    }
    if (options.mode) fail("run does not support --mode");
    if (options.all || options.networkOnly) fail("run does not support --all or --network-only");
    if (options.worktreeBase && !options.worktree) fail("--worktree-base requires --worktree");

    const cwd = directory(options.cwd, { required: false });
    const permission = resolvePermission(options, "auto");
    const isGit = Boolean(gitRoot(cwd));
    if (options.worktree && !isGit) fail("--worktree requires a Git repository");

    const body = await readPromptInput(options, { required: true });
    const prompt = withIntent("implement", body);
    const workspace = options.worktree
      ? createWorktree(cwd, options)
      : { cwd, workspacePath: cwd, worktree: false, branch: null };

    const args = [...topLevelPrefix(permission, workspace.workspacePath, options), "exec", "--json"];
    if (!isGit) args.push("--skip-git-repo-check");
    appendCommonExecFlags(args, options, { allowImages: true, allowAddDirs: true });
    args.push("-");

    process.exitCode = await runCodex(args, { ...options, ...workspace, prompt });
    return;
  }

  if (options.command === "review") {
    if (options.positionals.length) fail("review accepts no positional arguments; use --prompt, --brief-file, or stdin");
    if (options.worktree || options.worktreeBase) fail("review does not support worktree options");
    if (options.images.length || options.addDirs.length) fail("review does not support --image or --add-dir");
    if (options.mode) fail("review does not support --mode");
    if (options.all || options.networkOnly) fail("review does not support --all or --network-only");
    if (options.yolo || (options.permission && options.permission !== "read-only")) {
      fail("review is always read-only and cannot be elevated");
    }

    const cwd = directory(options.cwd, { required: false });
    if (!gitRoot(cwd)) fail("review requires a Git repository");

    const targets = [
      Boolean(options.uncommitted),
      options.base !== undefined,
      options.commit !== undefined
    ].filter(Boolean).length;
    if (targets !== 1) fail("review requires exactly one of --uncommitted, --base, or --commit");
    if (options.base !== undefined) validateGitRef(options.base, "--base");
    if (options.commit !== undefined) validateGitRef(options.commit, "--commit");

    const focus = await readPromptInput(options, { required: false });
    const hasCustom = Boolean(focus.trim()) || Boolean(options.adversarial);

    const args = [...topLevelPrefix("read-only", cwd, options), "exec", "review", "--json"];
    appendCommonExecFlags(args, options);

    if (!hasCustom) {
      if (options.uncommitted) args.push("--uncommitted");
      else if (options.base !== undefined) args.push("--base", options.base);
      else args.push("--commit", options.commit);
      process.exitCode = await runCodex(args, {
        ...options,
        cwd,
        workspacePath: cwd,
        worktree: false,
        branch: null,
        prompt: null
      });
      return;
    }

    const targetInfo = collectReviewTarget(cwd, options);
    const prompt = buildCustomReviewPrompt(targetInfo, focus, Boolean(options.adversarial));
    args.push("-");
    process.exitCode = await runCodex(args, {
      ...options,
      cwd,
      workspacePath: cwd,
      worktree: false,
      branch: null,
      prompt
    });
    return;
  }

  if (options.command === "resume") {
    const threadId = options.positionals[0];
    if (!threadId || options.positionals.length > 1) fail("resume requires exactly one THREAD_ID");
    if (options.worktree || options.worktreeBase || options.uncommitted || options.base !== undefined || options.commit !== undefined || options.adversarial) {
      fail("resume does not support worktree or review-target options");
    }
    if (options.addDirs.length) fail("resume does not support --add-dir");
    if (options.all || options.networkOnly) fail("resume does not support --all or --network-only");
    if (options.mode && !["implement", "review"].includes(options.mode)) {
      fail("--mode must be implement or review");
    }
    const mode = options.mode || "implement";
    if (mode === "review" && (options.yolo || (options.permission && options.permission !== "read-only"))) {
      fail("resume --mode review is always read-only and cannot be elevated");
    }

    const cwd = directory(options.cwd, { required: false });
    const permission = mode === "review" ? "read-only" : resolvePermission(options, "auto");
    const isGit = Boolean(gitRoot(cwd));
    const body = await readPromptInput(options, { required: true });
    const prompt = withIntent(mode === "review" ? "review" : "resume", body);

    const args = [...topLevelPrefix(permission, cwd, options), "exec", "resume", "--json"];
    if (!isGit) args.push("--skip-git-repo-check");
    appendCommonExecFlags(args, options, { allowImages: true });
    args.push(threadId, "-");

    process.exitCode = await runCodex(args, {
      ...options,
      cwd,
      workspacePath: cwd,
      worktree: false,
      branch: null,
      prompt
    });
    return;
  }

  // fork
  const threadId = options.positionals[0];
  if (!threadId || options.positionals.length > 1) fail("fork requires exactly one THREAD_ID");
  if (options.worktree || options.worktreeBase || options.uncommitted || options.base !== undefined || options.commit !== undefined || options.adversarial) {
    fail("fork does not support worktree or review-target options");
  }
  if (options.addDirs.length) fail("fork does not support --add-dir");
  if (options.mode) fail("fork does not support --mode");
  if (options.all || options.networkOnly) fail("fork does not support --all or --network-only");

  const cwd = directory(options.cwd, { required: false });
  const permission = resolvePermission(options, "auto");
  const isGit = Boolean(gitRoot(cwd));
  const body = await readPromptInput(options, { required: true });
  const prompt = withIntent("fork", body);

  const args = [...topLevelPrefix(permission, cwd, options), "exec", "fork", "--json"];
  if (!isGit) args.push("--skip-git-repo-check");
  appendCommonExecFlags(args, options, { allowImages: true });
  args.push(threadId, "-");

  process.exitCode = await runCodex(args, {
    ...options,
    cwd,
    workspacePath: cwd,
    worktree: false,
    branch: null,
    prompt
  });
}

Promise.resolve()
  .then(() => execute(parse(process.argv.slice(2))))
  .catch((error) => {
    process.stderr.write(`codex-delegate: ${error.message || String(error)}\n`);
    process.exitCode = error.exitCode || 4;
  });
