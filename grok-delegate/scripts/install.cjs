#!/usr/bin/env node
"use strict";

const { existsSync, lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync } = require("node:fs");
const { dirname, join, relative, resolve } = require("node:path");
const { homedir } = require("node:os");

const sourceRoot = resolve(process.env.GROK_DELEGATE_SOURCE_ROOT || join(__dirname, ".."));
const dryRun = process.argv.includes("--dry-run");
const uninstall = process.argv.includes("--uninstall");
const targetArg = process.argv.find((arg) => arg.startsWith("--target="));
const target = targetArg ? targetArg.slice("--target=".length) : "codex";
const skillTargets = {
  codex: [resolve(process.env.GROK_DELEGATE_CODEX_SKILLS_DIR || join(homedir(), ".codex", "skills"), "grok-delegate"), join(sourceRoot, "skills", "grok-delegate")],
  agents: [resolve(process.env.GROK_DELEGATE_AGENTS_SKILLS_DIR || join(homedir(), ".agents", "skills"), "grok-delegate"), join(sourceRoot, "skills", "grok-delegate")],
  trae: [resolve(process.env.GROK_DELEGATE_TRAE_SKILLS_DIR || join(homedir(), ".trae", "skills"), "grok-delegate"), join(sourceRoot, "skills", "grok-delegate")],
  "trae-cn": [resolve(process.env.GROK_DELEGATE_TRAE_CN_SKILLS_DIR || join(homedir(), ".trae-cn", "skills"), "grok-delegate"), join(sourceRoot, "skills", "grok-delegate")]
};
const supportedTargets = new Set(["all", ...Object.keys(skillTargets)]);
if (!supportedTargets.has(target)) {
  throw new Error("unsupported install target: " + target + " (use --target=all, codex, agents, trae, or trae-cn)");
}

const targets = [
  [resolve(process.env.GROK_DELEGATE_BIN_DIR || join(homedir(), ".local", "bin"), "grok-delegate"), join(sourceRoot, "bin", "grok-delegate.cjs")],
  ...(target === "all" ? Object.values(skillTargets) : [skillTargets[target]])
];

for (const [destination, source] of targets) {
  if (!existsSync(source)) throw new Error("source does not exist: " + source);
  validate(destination, source);
}

for (const [destination, source] of targets) {
  if (uninstall) {
    if (!lstatSafe(destination)) continue;
    process.stdout.write((dryRun ? "would remove " : "removed ") + destination + "\n");
    if (!dryRun) unlinkSync(destination);
    continue;
  }
  if (lstatSafe(destination)) {
    process.stdout.write("ok " + destination + "\n");
    continue;
  }
  process.stdout.write((dryRun ? "would link " : "linked ") + destination + " -> " + source + "\n");
  if (!dryRun) {
    mkdirSync(dirname(destination), { recursive: true });
    symlinkSync(relative(dirname(destination), source), destination);
  }
}

function validate(destination, source) {
  if (!lstatSafe(destination)) return;
  const stat = lstatSync(destination);
  if (!stat.isSymbolicLink()) throw new Error("refusing to replace non-symlink target: " + destination);
  const current = resolve(dirname(destination), readlinkSync(destination));
  if (current !== resolve(source)) throw new Error("refusing to replace foreign symlink: " + destination + " -> " + current);
}

function lstatSafe(path) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}
