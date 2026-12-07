"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} = require("node:fs");
const { spawn, spawnSync } = require("node:child_process");
const { basename, dirname, join, resolve } = require("node:path");
const { tmpdir } = require("node:os");

const root = join(__dirname, "..");
const cli = join(root, "bin", "codex-delegate.cjs");
const fake = join(__dirname, "fake-codex.cjs");
const createdTempDirs = new Set();

test.after(() => {
  for (const dir of createdTempDirs) {
    rmSync(dir, { recursive: true, force: true });
    const siblingWorktrees = join(dirname(dir), `${basename(dir)}-codex-worktrees`);
    rmSync(siblingWorktrees, { recursive: true, force: true });
  }
  createdTempDirs.clear();
});

function fixture(gitRepo = true) {
  const dir = mkdtempSync(join(tmpdir(), "codex-delegate-test-"));
  createdTempDirs.add(dir);
  if (gitRepo) {
    spawnSync("git", ["init", "-q"], { cwd: dir });
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: dir });
    writeFileSync(join(dir, "README.md"), "hello\n");
    spawnSync("git", ["add", "."], { cwd: dir });
    spawnSync("git", ["commit", "-qm", "init"], { cwd: dir });
  }
  return dir;
}

function readSafe(filePath) {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

function invoke(args, options = {}) {
  const log = join(fixture(false), "calls.jsonl");
  const result = spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    cwd: options.cwd,
    input: options.input,
    env: {
      ...process.env,
      ...options.extraEnv,
      CODEX_DELEGATE_CODEX_BIN: fake,
      FAKE_CODEX_LOG: log
    }
  });
  const rawLog = readSafe(log).trim();
  const calls = rawLog ? rawLog.split("\n").filter(Boolean).map(JSON.parse) : [];
  return { ...result, calls };
}

function marked(intent, body) {
  return `CODEX_EXECUTION_INTENT: ${intent}\n\n${body}`;
}

test("run and review default to current working directory when --cwd is omitted", () => {
  const cwd = fixture();
  const realCwd = realpathSync(cwd);

  const runRes = invoke(["run", "--prompt", "inherit cwd", "--json"], { cwd });
  assert.equal(runRes.status, 0, runRes.stderr);
  assert.equal(runRes.calls[0].args[0], "-C");
  assert.equal(realpathSync(runRes.calls[0].args[1]), realCwd);

  const revRes = invoke(["review", "--uncommitted", "--json"], { cwd });
  assert.equal(revRes.status, 0, revRes.stderr);
  assert.equal(revRes.calls[0].args[0], "-C");
  assert.equal(realpathSync(revRes.calls[0].args[1]), realCwd);
});

test("run defaults to auto (--approve-for-me), filters reasoning/noise, and deduplicates events", () => {
  const cwd = fixture();
  const result = invoke(["run", "--cwd", cwd, "--prompt", "implement feature", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const call = result.calls[0];
  assert.deepEqual(call.args.slice(0, 5), ["-C", resolve(cwd), "--approve-for-me", "exec", "--json"]);
  assert.equal(call.args.at(-1), "-");
  assert.equal(call.prompt, marked("implement", "implement feature"));
  assert.ok(!call.args.includes("--sandbox"));
  assert.ok(!call.args.includes("--ask-for-approval"));

  const events = result.stdout.trim().split("\n").map(JSON.parse);
  assert.equal(events[0].type, "session");
  assert.equal(events[0].threadId, "11111111-2222-4333-8444-555555555555");
  assert.deepEqual(
    events.filter((e) => e.type === "progress").map((e) => e.kind),
    ["lifecycle", "plan", "command", "command", "file", "tool", "search", "message", "usage"]
  );
  assert.doesNotMatch(result.stdout, /must-not-leak|not-json|secret internal chain/);
  const final = events.at(-1);
  assert.equal(final.type, "result");
  assert.equal(final.status, "completed");
  assert.equal(final.finalMessage, "Completed delegated task.");
  assert.equal(final.usage.cached_input_tokens, 40);
});

test("text mode outputs untruncated multi-line final message under [final]", () => {
  const cwd = fixture();
  const result = invoke(["run", `--cwd=${cwd}`, "--prompt=LONG_REPORT"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[final\]\n## Findings\n\n1\. /);
  assert.match(result.stdout, /2\. FINAL_MARKER_LINE\n\[completion\] completed/);
});

test("run supports explicit permission modes without conflicting flags", () => {
  const cwd = fixture();

  const ws = invoke(["run", "--cwd", cwd, "--permission", "workspace-write", "--prompt", "a"]);
  assert.equal(ws.status, 0, ws.stderr);
  assert.deepEqual(ws.calls[0].args.slice(2, 6), ["--sandbox", "workspace-write", "--ask-for-approval", "never"]);
  assert.ok(!ws.calls[0].args.includes("--approve-for-me"));

  const ro = invoke(["run", "--cwd", cwd, "--permission=read-only", "--prompt", "a"]);
  assert.equal(ro.status, 0, ro.stderr);
  assert.deepEqual(ro.calls[0].args.slice(2, 6), ["--sandbox", "read-only", "--ask-for-approval", "never"]);

  const yolo = invoke(["run", "--cwd", cwd, "--yolo", "--prompt", "a"]);
  assert.equal(yolo.status, 0, yolo.stderr);
  assert.equal(yolo.calls[0].args[2], "--dangerously-bypass-approvals-and-sandbox");

  const conflict = invoke(["run", "--cwd", cwd, "--permission", "auto", "--yolo", "--prompt", "a"]);
  assert.equal(conflict.status, 2);
  assert.match(conflict.stderr, /cannot be combined/);
});

test("run passes model, effort, profile, ephemeral, image, add-dir, and schema", () => {
  const cwd = fixture();
  const extraDir = fixture(false);
  const imgFile = join(extraDir, "mockup.png");
  const schemaFile = join(extraDir, "schema.json");
  const briefFile = join(extraDir, "brief.md");
  writeFileSync(imgFile, "png");
  writeFileSync(schemaFile, JSON.stringify({ type: "object" }));
  writeFileSync(briefFile, "## Goal\nBuild widget\n");

  const result = invoke([
    "run",
    `--cwd=${cwd}`,
    `--brief-file=${briefFile}`,
    "--model=example/model-a",
    "--effort=xhigh",
    "--profile=fast",
    `--image=${imgFile}`,
    `--add-dir=${extraDir}`,
    `--schema=${schemaFile}`,
    "--ephemeral"
  ]);

  assert.equal(result.status, 0, result.stderr);
  const args = result.calls[0].args;
  assert.ok(args.includes("-p"));
  assert.equal(args[args.indexOf("-p") + 1], "fast");
  assert.ok(args.includes("-c"));
  assert.equal(args[args.indexOf("-c") + 1], 'model_reasoning_effort="xhigh"');
  assert.equal(args[args.indexOf("-m") + 1], "example/model-a");
  assert.equal(args[args.indexOf("-i") + 1], resolve(imgFile));
  assert.equal(args[args.indexOf("--add-dir") + 1], resolve(extraDir));
  assert.equal(args[args.indexOf("--output-schema") + 1], resolve(schemaFile));
  assert.ok(args.includes("--ephemeral"));
  assert.equal(result.calls[0].prompt, marked("implement", "## Goal\nBuild widget\n"));
});

test("run validates prompt source exclusivity, open stdin non-blocking, and length boundaries", async () => {
  const cwd = fixture(false);
  const briefFile = join(cwd, "spec.md");
  writeFileSync(briefFile, "from file");

  const dup1 = invoke(["run", "--cwd", cwd, "--prompt", "inline", "--brief-file", briefFile]);
  assert.equal(dup1.status, 2);
  assert.match(dup1.stderr, /only one of/);

  // Explicit --prompt must not block on an open, unclosed stdin pipe
  const child = spawn(process.execPath, [cli, "run", "--cwd", cwd, "--prompt", "non-blocking", "--json"], {
    env: { ...process.env, CODEX_DELEGATE_CODEX_BIN: fake },
    stdio: ["pipe", "pipe", "pipe"]
  });
  const exitCode = await new Promise((resolveExit, rejectExit) => {
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      rejectExit(new Error("timed out waiting for --prompt with open stdin pipe"));
    }, 3000);
    child.on("close", (code) => {
      clearTimeout(timeout);
      resolveExit(code);
    });
  });
  assert.equal(exitCode, 0);

  const warnText = "设计".repeat(9000);
  const warnRes = invoke(["run", "--cwd", cwd, "--json"], { input: warnText });
  assert.equal(warnRes.status, 0, warnRes.stderr);
  assert.match(warnRes.stderr, /\[warning\] task prompt is/);
  assert.equal(warnRes.calls[0].prompt, marked("implement", warnText));

  const hugeRes = invoke(["run", "--cwd", cwd], { input: "x".repeat(50000) });
  assert.equal(hugeRes.status, 2);
  assert.match(hugeRes.stderr, /prompt exceeds 48000/);
  assert.deepEqual(hugeRes.calls, []);
});

test("non-Git directory allows direct run with --skip-git-repo-check but blocks worktree and review", () => {
  const cwd = fixture(false);
  const direct = invoke(["run", "--cwd", cwd, "--prompt", "do work"]);
  assert.equal(direct.status, 0, direct.stderr);
  assert.ok(direct.calls[0].args.includes("--skip-git-repo-check"));

  const wt = invoke(["run", "--cwd", cwd, "--worktree", "--prompt", "do work"]);
  assert.equal(wt.status, 2);
  assert.match(wt.stderr, /requires a Git repository/);

  const rev = invoke(["review", "--cwd", cwd, "--uncommitted"]);
  assert.equal(rev.status, 2);
  assert.match(rev.stderr, /requires a Git repository/);
});

test("run --worktree creates isolated Git worktree, anchors -C to it, and reports path + branch", () => {
  const cwd = fixture();
  const result = invoke(["run", "--cwd", cwd, "--worktree=feat-a", "--worktree-base", "HEAD", "--prompt", "isolated", "--json"]);
  assert.equal(result.status, 0, result.stderr);

  const events = result.stdout.trim().split("\n").map(JSON.parse);
  const final = events.at(-1);
  assert.equal(final.worktree, true);
  assert.equal(final.branch, "codex-delegate/feat-a");
  assert.ok(existsSync(final.workspacePath));
  assert.notEqual(resolve(final.workspacePath), resolve(cwd));
  assert.equal(result.calls[0].args[0], "-C");
  assert.equal(resolve(result.calls[0].args[1]), resolve(final.workspacePath));

  const duplicate = invoke(["run", "--cwd", cwd, "--worktree=feat-a", "--prompt", "again"]);
  assert.equal(duplicate.status, 2);
  assert.match(duplicate.stderr, /already exists/);
});

test("review uses native fast path without focus/adversarial, and custom diff path with focus or --adversarial", () => {
  const cwd = fixture();

  // Native fast path (no focus, no adversarial): passes --uncommitted directly, no "-" prompt arg
  const nativeRev = invoke(["review", "--cwd", cwd, "--uncommitted", "--model", "example/model-a", "--json"]);
  assert.equal(nativeRev.status, 0, nativeRev.stderr);
  const nativeArgs = nativeRev.calls[0].args;
  assert.deepEqual(nativeArgs.slice(2, 6), ["--sandbox", "read-only", "--ask-for-approval", "never"]);
  assert.ok(nativeArgs.includes("review"));
  assert.ok(nativeArgs.includes("--uncommitted"));
  assert.notEqual(nativeArgs.at(-1), "-");

  // Empty diff rejected in custom/adversarial mode before invoking Codex
  const emptyAdv = invoke(["review", "--cwd", cwd, "--uncommitted", "--adversarial"]);
  assert.equal(emptyAdv.status, 2);
  assert.match(emptyAdv.stderr, /no changes found/);
  assert.deepEqual(emptyAdv.calls, []);

  // Small uncommitted change + untracked file -> inlined in custom adversarial prompt, no --uncommitted flag passed to codex
  writeFileSync(join(cwd, "README.md"), "hello\nworld\n");
  writeFileSync(join(cwd, "new.txt"), "brand new file\n");
  const advRev = invoke(["review", "--cwd", cwd, "--uncommitted", "--adversarial", "--prompt", "check auth", "--json"]);
  assert.equal(advRev.status, 0, advRev.stderr);
  const advArgs = advRev.calls[0].args;
  assert.deepEqual(advArgs.slice(2, 6), ["--sandbox", "read-only", "--ask-for-approval", "never"]);
  assert.ok(!advArgs.includes("--uncommitted"));
  assert.equal(advArgs.at(-1), "-");
  assert.match(advRev.calls[0].prompt, /^CODEX_EXECUTION_INTENT: adversarial-review/);
  assert.match(advRev.calls[0].prompt, /check auth/);
  assert.match(advRev.calls[0].prompt, /brand new file/);

  // Large diff (> 16 KB) -> stat + read-only inspection hint instead of full inline diff
  writeFileSync(join(cwd, "big.txt"), `${"line-of-code-0123456789\n".repeat(1200)}`);
  const bigRev = invoke(["review", "--cwd", cwd, "--uncommitted", "--prompt", "check perf"]);
  assert.equal(bigRev.status, 0, bigRev.stderr);
  assert.match(bigRev.calls[0].prompt, /exceeds 16384-byte inline limit/);
  assert.match(bigRev.calls[0].prompt, /big\.txt/);
  assert.doesNotMatch(bigRev.calls[0].prompt, /line-of-code-0123456789/);

  // Reject multiple targets, option-like refs, or elevated permission
  const multiTarget = invoke(["review", "--cwd", cwd, "--uncommitted", "--base", "HEAD"]);
  assert.equal(multiTarget.status, 2);
  assert.match(multiTarget.stderr, /exactly one/);

  const badBase = invoke(["review", "--cwd", cwd, "--base", "--help"]);
  assert.equal(badBase.status, 2);
  assert.match(badBase.stderr, /must not start with '-'/);

  const badCommit = invoke(["review", "--cwd", cwd, "--commit", "-n1"]);
  assert.equal(badCommit.status, 2);
  assert.match(badCommit.stderr, /must not start with '-'/);

  const elevated = invoke(["review", "--cwd", cwd, "--uncommitted", "--yolo"]);
  assert.equal(elevated.status, 2);
  assert.match(elevated.stderr, /always read-only/);
});

test("resume and fork pass thread id, enforce modes, and preserve isolation rules", () => {
  const cwd = fixture();
  const threadId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

  const resImpl = invoke(["resume", threadId, "--cwd", cwd, "--prompt", "fix test", "--effort", "high", "--json"]);
  assert.equal(resImpl.status, 0, resImpl.stderr);
  assert.ok(resImpl.calls[0].args.includes("--approve-for-me"));
  assert.ok(resImpl.calls[0].args.includes("resume"));
  assert.ok(resImpl.calls[0].args.includes(threadId));
  assert.equal(resImpl.calls[0].prompt, marked("resume", "fix test"));

  const resRev = invoke(["resume", threadId, "--cwd", cwd, "--mode", "review", "--prompt", "re-check"]);
  assert.equal(resRev.status, 0, resRev.stderr);
  assert.deepEqual(resRev.calls[0].args.slice(2, 6), ["--sandbox", "read-only", "--ask-for-approval", "never"]);
  assert.equal(resRev.calls[0].prompt, marked("review", "re-check"));

  const resRevElevated = invoke(["resume", threadId, "--cwd", cwd, "--mode", "review", "--yolo", "--prompt", "nope"]);
  assert.equal(resRevElevated.status, 2);
  assert.match(resRevElevated.stderr, /always read-only/);

  const forked = invoke(["fork", threadId, "--cwd", cwd, "--prompt", "try plan B", "--json"]);
  assert.equal(forked.status, 0, forked.stderr);
  assert.ok(forked.calls[0].args.includes("fork"));
  assert.ok(forked.calls[0].args.includes(threadId));
  assert.equal(forked.calls[0].prompt, marked("fork", "try plan B"));
  const final = forked.stdout.trim().split("\n").map(JSON.parse).at(-1);
  assert.equal(final.threadId, "22222222-3333-4444-8555-666666666666");
});

test("models prefers model_catalog_json from config.toml, falls back to models_cache.json, and filters hidden models", () => {
  const codexHome = fixture(false);
  const customCatalog = join(codexHome, "custom-models.json");
  writeFileSync(join(codexHome, "config.toml"), [
    'model = "example/model-a"',
    'model_reasoning_effort = "high"',
    `model_catalog_json = "${customCatalog}"`,
    "",
    "[mcp_servers.test]",
    'model = "must-not-override-top-level"'
  ].join("\n"));
  writeFileSync(customCatalog, JSON.stringify({
    models: [
      { slug: "example/model-a", display_name: "Example Model A", visibility: "list", context_window: 256000, supported_reasoning_levels: [{ effort: "medium" }, { effort: "high" }] },
      { slug: "hidden/model", display_name: "Hidden", visibility: "hide", context_window: 64000 }
    ]
  }));

  const human = invoke(["models"], { extraEnv: { CODEX_HOME: codexHome } });
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /default: model=example\/model-a effort=high/);
  assert.match(human.stdout, /\* example\/model-a — Example Model A context=256000 effort=\[medium,high\]/);
  assert.doesNotMatch(human.stdout, /hidden\/model/);

  const allJson = invoke(["models", "--all", "--json"], { extraEnv: { CODEX_HOME: codexHome } });
  assert.equal(allJson.status, 0, allJson.stderr);
  const parsed = JSON.parse(allJson.stdout);
  assert.equal(parsed.defaultModel, "example/model-a");
  assert.equal(parsed.models.length, 2);

  const badFlag = invoke(["models", "--yolo"], { extraEnv: { CODEX_HOME: codexHome } });
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /models does not support --yolo/);

  // Fallback to models_cache.json when config.toml has no catalog
  const fallbackHome = fixture(false);
  writeFileSync(join(fallbackHome, "models_cache.json"), JSON.stringify({
    models: [{ slug: "example-model-b", display_name: "Example Model B", visibility: "list" }]
  }));
  const fb = invoke(["models", "--json"], { extraEnv: { CODEX_HOME: fallbackHome } });
  assert.equal(fb.status, 0, fb.stderr);
  assert.equal(JSON.parse(fb.stdout).models[0].slug, "example-model-b");
});

test("doctor formats healthy and failing diagnostics and rejects unsupported flags", () => {
  const ok = invoke(["doctor"]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /codex: 0\.174\.0 \(ok\)/);
  assert.match(ok.stdout, /status: healthy/);

  const bad = invoke(["doctor"], { extraEnv: { FAKE_CODEX_DOCTOR_FAIL: "1" } });
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /\[fail\] auth\.credentials: token expired -> Run codex login/);

  const rawJson = invoke(["doctor", "--json"]);
  assert.equal(rawJson.status, 0, rawJson.stderr);
  assert.equal(JSON.parse(rawJson.stdout).codexVersion, "0.174.0");

  const badFlag = invoke(["doctor", "--model", "example/model-a"]);
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /doctor does not support --model/);
});

test("error propagation handles non-zero exit codes, turn.failed, and SIGTERM interruption", async () => {
  const cwd = fixture();

  const authFail = invoke(["run", "--cwd", cwd, "--prompt", "FAIL_AUTH", "--json"]);
  assert.equal(authFail.status, 7);
  const authFinal = authFail.stdout.trim().split("\n").map(JSON.parse).at(-1);
  assert.equal(authFinal.status, "failed");
  assert.match(authFinal.error, /authentication failure/);

  const turnFail = invoke(["run", "--cwd", cwd, "--prompt", "TURN_FAIL", "--json"]);
  assert.equal(turnFail.status, 4);
  const turnFinal = turnFail.stdout.trim().split("\n").map(JSON.parse).at(-1);
  assert.equal(turnFinal.status, "failed");
  assert.match(turnFinal.error, /sandbox denied/);

  const child = spawn(process.execPath, [cli, "run", "--cwd", cwd, "--prompt", "SLOW", "--json"], {
    env: { ...process.env, CODEX_DELEGATE_CODEX_BIN: fake },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  await new Promise((r) => setTimeout(r, 250));
  child.kill("SIGTERM");
  const code = await new Promise((r) => child.on("close", r));
  assert.equal(code, 130);
  const interruptedFinal = stdout.trim().split("\n").map(JSON.parse).at(-1);
  assert.equal(interruptedFinal.status, "interrupted");
});

test("installer supports standard targets, custom --skills-dir, chained symlinks, conflict safety, and clean uninstall", () => {
  const home = fixture(false);
  const binDir = join(home, "bin");
  const agyDir = join(home, "agy-skills");
  const agentsDir = join(home, "agents-skills");
  const claudeDir = join(home, "claude-skills");
  const customDir = join(home, "custom-skills");
  const installer = join(root, "scripts", "install.cjs");

  const env = {
    ...process.env,
    CODEX_DELEGATE_BIN_DIR: binDir,
    CODEX_DELEGATE_ANTIGRAVITY_SKILLS_DIR: agyDir,
    CODEX_DELEGATE_AGENTS_SKILLS_DIR: agentsDir,
    CODEX_DELEGATE_CLAUDE_SKILLS_DIR: claudeDir
  };

  // Pre-create a chained symlink (simulating `skills add` -> ~/.agents/skills -> repo/skills/codex-delegate)
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(agyDir, { recursive: true });
  symlinkSync(join(root, "skills", "codex-delegate"), join(agentsDir, "codex-delegate"));
  symlinkSync(join(agentsDir, "codex-delegate"), join(agyDir, "codex-delegate"));

  const allInstall = spawnSync(process.execPath, [installer, "--target=all"], { encoding: "utf8", env });
  assert.equal(allInstall.status, 0, allInstall.stderr);
  assert.equal(lstatSync(join(binDir, "codex-delegate")).isSymbolicLink(), true);
  for (const dir of [agyDir, agentsDir, claudeDir]) {
    assert.equal(lstatSync(join(dir, "codex-delegate")).isSymbolicLink(), true);
  }

  // Custom --skills-dir install + uninstall
  const customInstall = spawnSync(process.execPath, [installer, `--skills-dir=${customDir}`], { encoding: "utf8", env });
  assert.equal(customInstall.status, 0, customInstall.stderr);
  assert.equal(lstatSync(join(customDir, "codex-delegate")).isSymbolicLink(), true);

  // Idempotent repeat
  const second = spawnSync(process.execPath, [installer, "--target=all"], { encoding: "utf8", env });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /ok/);

  // Uninstall removes only owned links
  const removeCustom = spawnSync(process.execPath, [installer, `--skills-dir=${customDir}`, "--uninstall"], { encoding: "utf8", env });
  assert.equal(removeCustom.status, 0, removeCustom.stderr);
  assert.equal(existsSync(join(customDir, "codex-delegate")), false);

  const remove = spawnSync(process.execPath, [installer, "--target=all", "--uninstall"], { encoding: "utf8", env });
  assert.equal(remove.status, 0, remove.stderr);
  assert.equal(existsSync(join(binDir, "codex-delegate")), false);
  assert.equal(existsSync(join(agyDir, "codex-delegate")), false);

  // Refuses non-symlink conflict
  const conflictBin = join(fixture(false), "bin");
  mkdirSync(conflictBin, { recursive: true });
  writeFileSync(join(conflictBin, "codex-delegate"), "foreign binary");
  const conflict = spawnSync(process.execPath, [installer, "--target=antigravity"], {
    encoding: "utf8",
    env: { ...env, CODEX_DELEGATE_BIN_DIR: conflictBin }
  });
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /refusing to replace non-symlink/);
});
