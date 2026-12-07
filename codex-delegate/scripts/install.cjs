#!/usr/bin/env node
"use strict";

const {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  unlinkSync
} = require("node:fs");
const { dirname, join, relative, resolve } = require("node:path");
const { homedir } = require("node:os");

const sourceRoot = resolve(process.env.CODEX_DELEGATE_SOURCE_ROOT || join(__dirname, ".."));
const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const uninstall = args.includes("--uninstall");
const targetArg = args.find((arg) => arg.startsWith("--target="));
const skillsDirArg = args.find((arg) => arg.startsWith("--skills-dir="));
const customSkillsDir = skillsDirArg ? skillsDirArg.slice("--skills-dir=".length) : "";
if (skillsDirArg && !customSkillsDir) {
  throw new Error("--skills-dir=<path> requires a non-empty directory path");
}
const target = targetArg ? targetArg.slice("--target=".length) : (customSkillsDir ? "custom" : "antigravity");

const binSource = join(sourceRoot, "bin", "codex-delegate.cjs");
const skillSource = join(sourceRoot, "skills", "codex-delegate");

// Deliberately excludes ~/.codex/skills to avoid Codex self-delegation recursion.
const skillTargets = {
  antigravity: [
    resolve(process.env.CODEX_DELEGATE_ANTIGRAVITY_SKILLS_DIR || join(homedir(), ".gemini", "config", "skills"), "codex-delegate"),
    skillSource
  ],
  agents: [
    resolve(process.env.CODEX_DELEGATE_AGENTS_SKILLS_DIR || join(homedir(), ".agents", "skills"), "codex-delegate"),
    skillSource
  ],
  claude: [
    resolve(process.env.CODEX_DELEGATE_CLAUDE_SKILLS_DIR || join(homedir(), ".claude", "skills"), "codex-delegate"),
    skillSource
  ]
};

const supportedTargets = new Set(["all", "bin", "custom", ...Object.keys(skillTargets)]);
if (!supportedTargets.has(target) || (target === "custom" && !customSkillsDir)) {
  throw new Error(
    `unsupported install target: ${target} (use --target=all, bin, antigravity, agents, claude, or --skills-dir=<path>)`
  );
}

const binTarget = [
  resolve(process.env.CODEX_DELEGATE_BIN_DIR || join(homedir(), ".local", "bin"), "codex-delegate"),
  binSource
];

const selectedSkillTargets = [];
if (target === "all") {
  selectedSkillTargets.push(...Object.values(skillTargets));
} else if (skillTargets[target]) {
  selectedSkillTargets.push(skillTargets[target]);
}
if (customSkillsDir) {
  selectedSkillTargets.push([resolve(customSkillsDir, "codex-delegate"), skillSource]);
}

const targets = target === "bin" && !customSkillsDir
  ? [binTarget]
  : [binTarget, ...selectedSkillTargets];

for (const [destination, source] of targets) {
  if (!existsSync(source)) throw new Error(`source does not exist: ${source}`);
  validate(destination, source);
}

if (!uninstall && !dryRun) {
  try {
    chmodSync(binSource, 0o755);
  } catch {
    // Ignore chmod failures on filesystems that do not support POSIX modes.
  }
}

for (const [destination, source] of targets) {
  if (uninstall) {
    if (!lstatSafe(destination)) continue;
    process.stdout.write(`${dryRun ? "would remove" : "removed"} ${destination}\n`);
    if (!dryRun) unlinkSync(destination);
    continue;
  }
  if (lstatSafe(destination)) {
    process.stdout.write(`ok ${destination}\n`);
    continue;
  }
  process.stdout.write(`${dryRun ? "would link" : "linked"} ${destination} -> ${source}\n`);
  if (!dryRun) {
    mkdirSync(dirname(destination), { recursive: true });
    symlinkSync(relative(dirname(destination), source), destination);
  }
}

function validate(destination, source) {
  if (!lstatSafe(destination)) return;
  const stat = lstatSync(destination);
  if (!stat.isSymbolicLink()) {
    throw new Error(`refusing to replace non-symlink target: ${destination}`);
  }
  const expectedReal = realpathSafe(source) || resolve(source);
  const currentReal = realpathSafe(destination);
  if (currentReal && currentReal === expectedReal) return;
  const currentRaw = resolve(dirname(destination), readlinkSync(destination));
  if (currentRaw === resolve(source) || currentRaw === expectedReal) return;
  throw new Error(`refusing to replace foreign symlink: ${destination} -> ${currentReal || currentRaw}`);
}

function realpathSafe(path) {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function lstatSafe(path) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error && error.code === "ENOENT") return false;
    throw error;
  }
}
