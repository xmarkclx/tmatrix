import type { RuntimeThreadOptions } from "../../runtime-adapter.js";

/** Read-only GitHub CLI commands an answer-only run may use; everything else that gh does is refused. */
const READ_ONLY_GH_COMMANDS = [
  "gh pr view", "gh pr list", "gh pr diff", "gh pr checks", "gh pr status",
  "gh issue view", "gh issue list", "gh run view", "gh run list", "gh repo view"
];

/**
 * Claude Code permission flags for one thread. Normal runs bypass permission checks.
 * Answer-only runs use dontAsk mode: Claude Code denies, without prompting, every tool
 * call that is neither read-only (Read, Grep, Glob, and Bash commands Claude Code
 * classifies as read-only, such as git log/show/diff) nor allowed below.
 * Settings files are not loaded, because their permissions.allow rules would still apply
 * in dontAsk mode and could allow a write (for example Bash(git commit:*)).
 * Both tool options are variadic, so callers must follow these flags with another option.
 */
export function claudePermissionArgs({ sandboxMode, mcpServers = [] }: RuntimeThreadOptions): string[] {
  if (sandboxMode !== "read-only") return ["--permission-mode", "bypassPermissions"];
  const allowed = [
    "WebFetch", "WebSearch",
    ...READ_ONLY_GH_COMMANDS.map(command => `Bash(${command}:*)`),
    // The runner withholds task-changing TMatrix tools, so every configured MCP server may be used.
    "mcp__tmatrix-status", "mcp__tmatrix-upload",
    ...mcpServers.filter(server => !server.name.startsWith("tmatrix")).map(server => `mcp__${server.name}`)
  ];
  return [
    "--setting-sources=",
    "--permission-mode", "dontAsk",
    "--disallowedTools", "Edit Write NotebookEdit MultiEdit",
    "--allowedTools", allowed.join(" ")
  ];
}
