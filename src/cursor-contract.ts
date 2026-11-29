export const CURSOR_MCP_SERVER_NAME = "subswitch_cursor_bridge";

// Workspaces use workspaceRoot/<port>/<uuid>. Run and enable use configRoot/<port>/<uuid>.
// Models, status, version and MCP list use the neutral cwd and configRoot/<port>/cliConfig.
export const CURSOR_FOLDERS = {
  workspaceRoot: "cursor",
  neutral: "cursor-cwd",
  configRoot: "cursor-config",
  cliConfig: "cli",
} as const;

export const CURSOR_MAX_STDOUT_LINE_BYTES = 4 * 1024 * 1024;
export const CURSOR_MAX_STDERR_BYTES = 64 * 1024;
export const CURSOR_MAX_TOOL_FILE_BYTES = 4 * 1024 * 1024;
export const CURSOR_MAX_PROMPT_BYTES = 8 * 1024 * 1024;
export const CURSOR_KILL_GRACE_MS = 2_000;
export const CURSOR_MAX_DENIED_BUILTIN_ATTEMPTS = 8;
