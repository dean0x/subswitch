import { ACP_FIXED_LIMITS } from "./acp-limits.js";

export const GROK_DEFAULT_MESSAGE_MS = 3_600_000;
/** Also the maximum. It leaves time in the message for the reply after a long tool. */
export const GROK_DEFAULT_HOLD_MS = 3_300_000;
/** The time between two signs of life on a held tool call. */
export const GROK_KEEPALIVE_MS = 15_000;
export const GROK_MIN_VERSION = [2, 0, 25] as const;
/** `grok`, a version of three numbers, then printable text that has no fixed form. */
export const GROK_VERSION_LINE =
  /^grok ((0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,5}))(?![\d.])[\x20-\x7e]{0,80}(?:\r?\n)?$/;
export const GROK_VERSION_MAX_BYTES = 4_096;
export const GROK_VERSION_TIMEOUT_MS = 5_000;
/** The Homebrew cask that installs the program. */
export const GROK_HOMEBREW_CASK = "grok-build";
/** The programs that the tool guard runs, apart from Grok. */
export const GROK_SHELL = "/bin/sh";
export const GROK_CURL = "/usr/bin/curl";
export const GROK_GREP = "/usr/bin/grep";
export const GROK_GUARD_PROGRAMS = [GROK_SHELL, GROK_CURL, GROK_GREP] as const;
/** The time limit of Grok for one hook command. */
export const GROK_HOOK_LIMIT_S = 10;
export const GROK_MODEL_PATTERN = /^grok-\d[a-z0-9.-]{0,122}$/;

/** The tool with which Grok looks up the tools of a server. */
export const GROK_LOOKUP_TOOL = "GetDynamicTools";

/** The names of Grok's own tools. A tool list can name them, because the guard refuses each call. No web tool is here. */
export const GROK_OWN_TOOL_NAMES = [
  "run_terminal_command", "read_file", "search_replace", "list_dir", "grep", "todo_write", "spawn_subagent", "send_feedback",
  "write", "exit_plan_mode", "ask_user_question", "image_gen", "image_edit", "image_to_video", "reference_to_video",
  "Delete", "glob",
] as const;

export const grokStartArgs = (pluginDir: string): readonly string[] =>
  ["--disable-web-search", "agent", "--no-leader", "--plugin-dir", pluginDir, "stdio"];

/** Set for each start. None of them changes a stored setting of the user. */
export const GROK_ENV = {
  GROK_DISABLE_AUTOUPDATER: "1",
  GROK_TELEMETRY_ENABLED: "false",
  GROK_TELEMETRY_TRACE_UPLOAD: "false",
  GROK_TURN_SUMMARY: "0",
  GROK_TITLE_REFRESH: "0",
  GROK_MEMORY: "0",
  // Settings that Grok can read from other tools.
  GROK_CURSOR_SKILLS_ENABLED: "0",
  GROK_CURSOR_RULES_ENABLED: "0",
  GROK_CURSOR_AGENTS_ENABLED: "0",
  GROK_CURSOR_MCPS_ENABLED: "0",
  GROK_CURSOR_HOOKS_ENABLED: "0",
  GROK_CLAUDE_SKILLS_ENABLED: "0",
  GROK_CLAUDE_RULES_ENABLED: "0",
  GROK_CLAUDE_AGENTS_ENABLED: "0",
  GROK_CLAUDE_MCPS_ENABLED: "0",
  GROK_CLAUDE_HOOKS_ENABLED: "0",
  // Grok's own tools.
  GROK_WEB_FETCH: "0",
  GROK_SUBAGENTS: "0",
  GROK_WRITE_FILE: "0",
  GROK_GOAL: "0",
  GROK_LSP_TOOLS: "0",
  GROK_BACKEND_SEARCH: "0",
  GROK_IMAGE_GEN: "0",
  GROK_IMAGE_EDIT: "0",
  GROK_VIDEO_GEN: "0",
  GROK_AGENT_HOST_HOSTED_MCP: "0",
  // The relay refuses a tool result of 1 MiB or more itself. Twice that leaves room for what Grok adds to a result.
  GROK_MAX_MCP_OUTPUT_BYTES: String(2 * ACP_FIXED_LIMITS.maxToolResultBytes),
} as const satisfies Readonly<Record<`GROK_${string}`, string>>;

export const GROK_GUARD_PATH = "/__subswitch/grok/guard";
