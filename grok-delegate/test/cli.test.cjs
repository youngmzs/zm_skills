"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, rmSync, writeFileSync
} = require("node:fs");
const { spawn, spawnSync } = require("node:child_process");
const { join, resolve } = require("node:path");
const { tmpdir } = require("node:os");

const root = join(__dirname, "..");
const cli = join(root, "bin", "grok-delegate.cjs");
const fake = join(__dirname, "fake-grok.cjs");
const temporaryPaths = [];
const linkedWorktrees = [];

function tempDir() {
  const path = mkdtempSync(join(tmpdir(), "grok-delegate-test-"));
  temporaryPaths.push(path);
  return path;
}

test.after(() => {
  for (const item of linkedWorktrees) {
    spawnSync("git", ["-C", item.repo, "worktree", "remove", "--force", item.path]);
    rmSync(item.parent, { recursive: true, force: true });
  }
  for (const path of temporaryPaths) rmSync(path, { recursive: true, force: true });
});

function fixture(gitRepository = true) {
  const path = tempDir();
  if (gitRepository) {
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: path });
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: path });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: path });
    writeFileSync(join(path, "README.md"), "initial\n");
    spawnSync("git", ["add", "."], { cwd: path });
    spawnSync("git", ["commit", "-qm", "initial"], { cwd: path });
  }
  return path;
}

function invoke(args, options = {}) {
  const log = join(tempDir(), "calls.jsonl");
  const result = spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    input: options.input,
    env: {
      ...process.env,
      ...options.extraEnv,
      GROK_DELEGATE_GROK_BIN: fake,
      FAKE_GROK_LOG: log
    }
  });
  const calls = readSafe(log).trim().split("\n").filter(Boolean).map(JSON.parse);
  return { ...result, calls };
}

function readSafe(path) {
  try { return readFileSync(path, "utf8"); } catch { return ""; }
}

function events(result) {
  return result.stdout.trim().split("\n").filter(Boolean).map(JSON.parse);
}

function call(result) {
  assert.equal(result.calls.length, 1, result.stderr);
  return result.calls[0];
}

function marked(intent, body) {
  return "GROK_EXECUTION_INTENT: " + intent + "\n\n" + body;
}

test("run uses always-approve, temp-file prompts, and normalized streaming JSON", () => {
  const cwd = fixture();
  const result = invoke(["run", "--cwd", cwd, "--prompt", "implement", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const invocation = call(result);
  assert.equal(realpathSync(invocation.cwd), realpathSync(cwd));
  assert.equal(invocation.prompt, marked("implement", "implement"));
  assert.ok(invocation.args.includes("--always-approve"));
  assert.ok(invocation.args.includes("--output-format"));
  assert.ok(invocation.args.includes("streaming-json"));
  assert.ok(!invocation.args.includes("--model"));
  assert.equal(existsSync(invocation.promptPath), false);

  const output = events(result);
  assert.equal(output[0].type, "session");
  assert.equal(output.at(-1).type, "result");
  assert.equal(output.at(-1).sessionId, "11111111-2222-4333-8444-555555555555");
  assert.equal(output.at(-1).status, "completed");
  assert.equal(output.at(-1).usage.total_tokens, 20);
  assert.deepEqual(output.filter((item) => item.type === "progress").map((item) => item.kind),
    ["plan", "tool", "tool", "message", "usage", "lifecycle"]);
  assert.match(output.find((item) => item.kind === "tool" && item.data.phase === "completed").summary, /read_file/);
  assert.doesNotMatch(result.stdout, /must not be surfaced|must not leak/);
});

test("run reads stdin and passes an explicit model and worktree name", () => {
  const cwd = fixture();
  const result = invoke(
    ["run", "--cwd", cwd, "--model", "grok-4.6", "--worktree=isolated", "--prompt", "implement", "--json"],
    { input: "" }
  );
  assert.equal(result.status, 0, result.stderr);
  const invocation = call(result);
  assert.equal(invocation.prompt, marked("implement", "implement"));
  assert.ok(invocation.args.includes("--always-approve"));
  assert.deepEqual(invocation.args.slice(invocation.args.indexOf("--model"), invocation.args.indexOf("--model") + 2),
    ["--model", "grok-4.6"]);
  const final = events(result).at(-1);
  assert.equal(final.worktree, true);
  assert.match(final.workspacePath, /grok-worktrees[\\/]isolated$/);
  linkedWorktrees.push({
    repo: cwd,
    path: final.workspacePath,
    parent: resolve(final.workspacePath, "..")
  });
});

test("run forwards a worktree ref and starts in the retained worktree", () => {
  const cwd = fixture();
  const result = invoke([
    "run", "--cwd", cwd, "--worktree", "based-on-main", "--worktree-ref", "main",
    "--prompt", "implement", "--json"
  ]);
  assert.equal(result.status, 0, result.stderr);
  const invocation = call(result);
  assert.equal(invocation.cwd, events(result).at(-1).workspacePath);
  const branch = spawnSync("git", ["-C", invocation.cwd, "branch", "--show-current"], { encoding: "utf8" });
  assert.equal(branch.stdout.trim(), "grok-delegate/based-on-main");
  linkedWorktrees.push({
    repo: cwd,
    path: invocation.cwd,
    parent: resolve(invocation.cwd, "..")
  });
});

test("worktree mode rejects non-Git directories before invoking Grok", () => {
  const cwd = fixture(false);
  const result = invoke(["run", "--cwd", cwd, "--worktree", "--prompt", "implement"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /requires a Git repository/);
  assert.deepEqual(result.calls, []);
});

test("review includes staged, unstaged, and non-ignored untracked changes with read-only limits", () => {
  const cwd = fixture();
  writeFileSync(join(cwd, "README.md"), "staged content\n");
  spawnSync("git", ["add", "README.md"], { cwd });
  writeFileSync(join(cwd, "README.md"), "unstaged content\n");
  writeFileSync(join(cwd, "new-file.txt"), "untracked content\n");

  const result = invoke(["review", "--cwd", cwd, "--uncommitted", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const invocation = call(result);
  assert.match(invocation.prompt, /GROK_EXECUTION_INTENT: review/);
  assert.match(invocation.prompt, /staged content/);
  assert.match(invocation.prompt, /unstaged content/);
  assert.match(invocation.prompt, /untracked content/);
  assert.deepEqual(invocation.args.slice(invocation.args.indexOf("--permission-mode"), invocation.args.indexOf("--permission-mode") + 2),
    ["--permission-mode", "dontAsk"]);
  assert.deepEqual(invocation.args.slice(invocation.args.indexOf("--tools"), invocation.args.indexOf("--tools") + 2),
    ["--tools", "read_file,grep,list_dir"]);
  assert.deepEqual(invocation.args.slice(invocation.args.indexOf("--deny"), invocation.args.indexOf("--deny") + 2),
    ["--deny", "MCPTool(*)"]);
  assert.ok(!invocation.args.includes("--always-approve"));
});

test("review supports base and commit targets", () => {
  const cwd = fixture();
  const base = spawnSync("git", ["-C", cwd, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(join(cwd, "README.md"), "committed review content\n");
  spawnSync("git", ["-C", cwd, "add", "README.md"]);
  spawnSync("git", ["-C", cwd, "commit", "-qm", "reviewable change"]);
  const commit = spawnSync("git", ["-C", cwd, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();

  const againstBase = invoke(["review", "--cwd", cwd, "--base", base]);
  assert.equal(againstBase.status, 0, againstBase.stderr);
  assert.match(call(againstBase).prompt, /committed review content/);

  const commitReview = invoke(["review", "--cwd", cwd, "--commit", commit]);
  assert.equal(commitReview.status, 0, commitReview.stderr);
  assert.match(call(commitReview).prompt, /committed review content/);
});

test("review requires exactly one target and a non-empty diff", () => {
  const cwd = fixture();
  const invalid = invoke(["review", "--cwd", cwd, "--uncommitted", "--base", "main"]);
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /exactly one/);
  assert.deepEqual(invalid.calls, []);

  const empty = invoke(["review", "--cwd", cwd, "--uncommitted"]);
  assert.equal(empty.status, 2);
  assert.match(empty.stderr, /no changes found/);
  assert.deepEqual(empty.calls, []);
});

test("resume defaults to always-approve and review resume remains read-only", () => {
  const session = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const implement = invoke(["resume", session, "--prompt", "fix the remaining test", "--json"]);
  assert.equal(implement.status, 0, implement.stderr);
  assert.equal(call(implement).prompt, marked("resume", "fix the remaining test"));
  assert.ok(call(implement).args.includes("--always-approve"));
  assert.ok(call(implement).args.includes(session));

  const review = invoke(["resume", session, "--mode", "review", "--prompt", "check the patch"]);
  assert.equal(review.status, 0, review.stderr);
  assert.equal(call(review).prompt, marked("review", "check the patch"));
  assert.deepEqual(call(review).args.slice(call(review).args.indexOf("--tools"), call(review).args.indexOf("--tools") + 2),
    ["--tools", "read_file,grep,list_dir"]);
  assert.ok(!call(review).args.includes("--always-approve"));
});

test("models forwards Grok's local model list", () => {
  const result = invoke(["models"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /grok-4.6/);
  assert.equal(call(result).args[0], "models");
});

test("Grok failures produce a failed result and preserve the process exit code", () => {
  const cwd = fixture();
  const result = invoke(["run", "--cwd", cwd, "--prompt", "FAIL", "--json"]);
  assert.equal(result.status, 7);
  const final = events(result).at(-1);
  assert.equal(final.status, "failed");
  assert.match(final.error, /authentication failure/);
});

test("prompt sources are validated before starting Grok", () => {
  const cwd = fixture();
  const duplicate = invoke(["run", "--cwd", cwd, "--prompt", "argument"], { input: "stdin" });
  assert.equal(duplicate.status, 2);
  assert.match(duplicate.stderr, /either --prompt or stdin/);
  assert.deepEqual(duplicate.calls, []);

  const empty = invoke(["run", "--cwd", cwd]);
  assert.equal(empty.status, 2);
  assert.match(empty.stderr, /prompt is required/);
  assert.deepEqual(empty.calls, []);

  const unknown = invoke(["run", "--cwd", cwd, "--unrecognized"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown option/);
  assert.deepEqual(unknown.calls, []);
});

test("SIGTERM is forwarded and reported as interruption", async () => {
  const cwd = fixture();
  const child = spawn(process.execPath, [cli, "run", "--cwd", cwd, "--prompt", "SLOW", "--json"], {
    env: { ...process.env, GROK_DELEGATE_GROK_BIN: fake },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  child.kill("SIGTERM");
  const code = await new Promise((resolvePromise) => child.on("close", resolvePromise));
  assert.equal(code, 130);
  const final = stdout.trim().split("\n").map(JSON.parse).at(-1);
  assert.equal(final.status, "interrupted");
});

test("installer is repeatable, supports all caller skill targets, and refuses conflicts", () => {
  const home = fixture(false);
  const bin = join(home, "bin");
  const dirs = ["codex", "agents", "trae", "trae-cn"].map((name) => join(home, name + "-skills"));
  const env = {
    ...process.env,
    GROK_DELEGATE_BIN_DIR: bin,
    GROK_DELEGATE_CODEX_SKILLS_DIR: dirs[0],
    GROK_DELEGATE_AGENTS_SKILLS_DIR: dirs[1],
    GROK_DELEGATE_TRAE_SKILLS_DIR: dirs[2],
    GROK_DELEGATE_TRAE_CN_SKILLS_DIR: dirs[3]
  };
  const installer = join(root, "scripts", "install.cjs");
  const first = spawnSync(process.execPath, [installer, "--target=all"], { encoding: "utf8", env });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(lstatSync(join(bin, "grok-delegate")).isSymbolicLink(), true);
  for (const dir of dirs) assert.equal(lstatSync(join(dir, "grok-delegate")).isSymbolicLink(), true);

  const second = spawnSync(process.execPath, [installer, "--target=all"], { encoding: "utf8", env });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /ok/);

  const conflictBin = join(home, "conflict-bin");
  mkdirSync(conflictBin);
  writeFileSync(join(conflictBin, "grok-delegate"), "foreign");
  const conflict = spawnSync(process.execPath, [installer, "--target=codex"], {
    encoding: "utf8", env: { ...env, GROK_DELEGATE_BIN_DIR: conflictBin }
  });
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /refusing to replace non-symlink/);
});

test("installer uninstall removes only package-owned links", () => {
  const home = fixture(false);
  const env = {
    ...process.env,
    GROK_DELEGATE_BIN_DIR: join(home, "bin"),
    GROK_DELEGATE_CODEX_SKILLS_DIR: join(home, "codex-skills")
  };
  const installer = join(root, "scripts", "install.cjs");
  const install = spawnSync(process.execPath, [installer, "--target=codex"], { encoding: "utf8", env });
  assert.equal(install.status, 0, install.stderr);
  const remove = spawnSync(process.execPath, [installer, "--target=codex", "--uninstall"], { encoding: "utf8", env });
  assert.equal(remove.status, 0, remove.stderr);
  assert.equal(existsSync(join(home, "bin", "grok-delegate")), false);
  assert.equal(existsSync(join(home, "codex-skills", "grok-delegate")), false);
});
