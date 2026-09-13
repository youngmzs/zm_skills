# Grok integration boundary

Verified against the local Grok Build CLI 1.0.5 on macOS ARM64.

## Headless invocation

The CLI supports single-turn headless execution with --prompt-file, --cwd,
--model, --resume, and --output-format streaming-json. Grok does not consume
piped stdin as prompt text, so the wrapper writes prompts to a private temporary
file and removes it after the child process exits.

The stream is newline-delimited JSON. Relevant events include plan,
tool_call, tool_call_update, text, usage, end, and error. The end event carries
sessionId and final usage when available. The event list is extensible; unknown
events are ignored.

Headless -p does not create a worktree. The wrapper creates an ordinary Git
worktree and branch before starting Grok when --worktree is requested.

## Permission mapping

- run and implementation-mode resume pass --always-approve.
- review passes --permission-mode dontAsk, allows only read_file, grep,
  and list_dir, and denies MCP calls with --deny MCPTool(*).
- The approval mode does not elevate macOS permissions or disable Grok's
  independent sandbox. Grok deny rules, hooks, and administrative policy may
  still block tool calls.

The installed CLI's --help output confirms these options. See the official
[headless mode guide](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/14-headless-mode.md)
and [permissions guide](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/22-permissions-and-safety.md).
