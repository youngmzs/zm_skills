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
