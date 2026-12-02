import { join } from "node:path";

export const NAMED_SOURCE = "live-check-named";
export const HAIKU = "claude-haiku-5-5";
export const AGENT_NAME = "named-check";
export const namedAgents = JSON.stringify({ [AGENT_NAME]: {
  description: "Live check", prompt: "Follow the probe request.", model: NAMED_SOURCE,
} });

export const clientEnv = (home: string, port: number, token: string): NodeJS.ProcessEnv => ({
  PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, CLAUDE_CONFIG_DIR: join(home, "config"),
  XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"), TMPDIR: join(home, "tmp"),
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, CLAUDE_CODE_OAUTH_TOKEN: token, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_MAX_OUTPUT_TOKENS: "1024", CLAUDE_CODE_MAX_RETRIES: "0",
});

export const clientArgs = (tools: string, allowed: string, modelArgs: readonly string[]): string[] => [
  "--print", "--restricted", "--no-chrome", "--setting-sources", "", "--settings", '{"disableAllHooks":true}',
  "--disable-slash-commands", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--permission-mode", "dontAsk",
  "--tools", tools, "--allowedTools", allowed, ...modelArgs, "--effort", "low", "--output-format", "json",
];
