# Codex Integration Boundary

Verified against local `codex-cli 0.174.0` on macOS ARM64.

## Runtime Interface

`codex-delegate` invokes the local `codex` binary non-interactively via `codex exec --json` (and its subcommands `exec resume`, `exec fork`, `exec review`) plus `codex doctor --json`.

It intentionally avoids:
- `codex mcp-server`, which has been deprecated and removed from Codex CLI; and
- a resident custom broker daemon or secondary task state database (Codex's native `thread_id` is used directly for `resume` and `fork`).

> Future v2 note: `codex app-server proxy` can attach to the local `app-server` daemon socket (`~/.codex/app-server-control/app-server-control.sock`) if interactive mid-turn steering or host approval callbacks are needed later, while keeping the `codex-delegate` CLI surface unchanged.

## Verified CLI Constraints (`codex-cli 0.174.0`)

1. **`exec review` target flags conflict with `[PROMPT]`**:
   - `--uncommitted`, `--base <BRANCH>`, and `--commit <SHA>` cannot be passed together with `[PROMPT]` on the CLI.
   - `codex-delegate review` therefore uses dual-path routing:
     - **Native fast path** (no `--prompt`/`--brief-file` and no `--adversarial`): invokes `codex -C <cwd> -s read-only -a never exec review --json (--uncommitted | --base <ref> | --commit <sha>)`.
     - **Focused / Adversarial path** (`--prompt`, `--brief-file`, or `--adversarial` present): verifies the target has changes via `git`, builds a structured read-only review prompt (inlining diffs `<= 16 KB`, or providing `git diff --stat` plus read-only inspection commands for larger diffs), and pipes it via stdin to `codex -C <cwd> -s read-only -a never exec review --json -`.

2. **`--approve-for-me` is mutually exclusive with `-s` / `-a` / YOLO**:
   - Passing `--approve-for-me` alongside `--sandbox`, `--ask-for-approval`, or `--dangerously-bypass-approvals-and-sandbox` fails argument parsing.
   - Top-level placement (`codex --approve-for-me -C <dir> exec [resume|fork] ...`) works cleanly across `exec`, `exec resume`, and `exec fork`.

3. **Permission mapping**:
   - `auto` (default for `run`, `resume` implement mode, `fork`): `--approve-for-me` (`workspace-write` sandbox + automatic approval review).
   - `workspace-write`: `--sandbox workspace-write --ask-for-approval never`.
   - `read-only` (forced for `review` and `resume --mode review`): `--sandbox read-only --ask-for-approval never`.
   - `yolo` (explicit opt-in via `--permission yolo` or `--yolo`): `--dangerously-bypass-approvals-and-sandbox`.

4. **Managed Git worktrees**:
   - Native `codex exec --worktree` does not accept custom names or `--worktree-base`.
   - `codex-delegate` creates managed worktrees via `git worktree add -b codex-delegate/<name> <parent>/<repo>-codex-worktrees/<name> <baseRef>` and invokes Codex with `-C <worktreePath>`.

5. **Model catalog discovery**:
   - Codex CLI does not provide a `codex models` subcommand.
   - `codex-delegate models` reads top-level keys (`model`, `model_reasoning_effort`, `model_catalog_json`) from `${CODEX_HOME:-~/.codex}/config.toml`, loads `model_catalog_json` when configured and present, and falls back to `${CODEX_HOME:-~/.codex}/models_cache.json`.

## JSONL Stream Normalization

`codex exec --json` emits newline-delimited JSON events including:
- `thread.started` (`thread_id`)
- `turn.started`, `turn.completed` (`usage`: `input_tokens`, `cached_input_tokens`, `output_tokens`), `turn.failed`, `error`, `warning`
- `item.started`, `item.updated`, `item.completed` with `item.type` in `agent_message`, `command_execution`, `file_change`, `mcp_tool_call`, `todo_list`, `plan`, `web_search`, `reasoning`

The wrapper suppresses `reasoning` items by default (preserving host agent context window), deduplicates consecutive identical progress summaries, and emits the full final response (`[final]` block in text mode, or `result.finalMessage` in `--json` mode) followed by a completion record.

## Installation

From the `codex-delegate` directory:

```text
npm run install:all
```

This links `~/.local/bin/codex-delegate` and installs the Skill into `antigravity` (`~/.gemini/config/skills/codex-delegate`), `agents` (`~/.agents/skills/codex-delegate`), and `claude` (`~/.claude/skills/codex-delegate`). Use `--skills-dir=<path>` with `scripts/install.cjs` to link into any other custom skills directory. It deliberately excludes `~/.codex/skills` so Codex does not recursively delegate to itself.
