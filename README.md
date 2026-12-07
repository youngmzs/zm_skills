# Personal Skills

This directory contains personal Skills and agent plugins. Each top-level
directory groups one Skill or plugin project.

## Projects

- [grok-delegate](grok-delegate/) — delegates implementation or read-only code
  review to the local Grok CLI.
- [codex-delegate](codex-delegate/) — delegates implementation, debugging, and
  read-only code review to the local Codex CLI, with live progress and optional
  Git worktrees for implementation.

## Install `grok-delegate` in Codex

Prerequisites: Node.js 20 or newer, and the Grok Build CLI installed and signed
in. This project does not install Grok itself.

After cloning this repository, run the install command from its root:

```sh
npm --prefix grok-delegate run install:codex
```

No `npm install` step is needed. The command creates two links:

- `~/.codex/skills/grok-delegate` points to the Skill files in this checkout.
- `~/.local/bin/grok-delegate` points to the CLI wrapper in this checkout.

Start a new Codex task and invoke the Skill with `$grok-delegate`. Verify the
CLI link with:

```sh
~/.local/bin/grok-delegate --help
```

If you want to remove the links later, run this from the repository root:

```sh
npm --prefix grok-delegate run uninstall:codex
```

The installer removes only links owned by this checkout. If Codex cannot find
`grok-delegate`, make sure `~/.local/bin` is on the `PATH` visible to Codex.

## Install `codex-delegate`

You need Node.js 20 or newer and the `codex` CLI. If you haven't signed in yet,
run `codex login`.

From the repository root, run the installation command.

```sh
npm --prefix codex-delegate run install:all
```

The installer links the wrapper at `~/.local/bin/codex-delegate` and the skill
in `~/.gemini/config/skills`, `~/.agents/skills`, and `~/.claude/skills`. To
install for one host, use `install:antigravity`, `install:agents`, or
`install:claude` in place of `install:all`.

Make sure `~/.local/bin` is on your host agent's `PATH`, then ask the agent to
use the `codex-delegate` skill. Verify the wrapper with its help command.

```sh
~/.local/bin/codex-delegate --help
```

To remove the links created by `install:all`, run this from the repository root.

```sh
npm --prefix codex-delegate run uninstall:all
```
