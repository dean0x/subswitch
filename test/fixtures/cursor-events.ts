// FAKE-CURSOR: synthetic wire records. They contain no captured CLI data.
export const CHAT_ID = "00000000-0000-4000-8000-000000000001";
export const init = { type: "system", subtype: "init", session_id: CHAT_ID, apiKeySource: "login",
  cwd: "/fixture/workspace", model: "fixture-model", permissionMode: "default" };

export const assistant = (text: string, partial = true) => ({ type: "assistant", session_id: CHAT_ID,
  ...(partial ? { timestamp_ms: 1 } : { model_call_id: "fixture-model-call" }),
  message: { role: "assistant", content: [{ type: "text", text }] } });

export const thinking = (text: string) => ({ type: "thinking", subtype: "delta", text,
  timestamp_ms: 2, session_id: CHAT_ID });

export const result = { type: "result", subtype: "success", is_error: false, session_id: CHAT_ID,
  result: "unused full text", duration_ms: 30, duration_api_ms: 20,
  usage: { inputTokens: 17, outputTokens: 11, cacheReadTokens: 23, cacheWriteTokens: 7 } };

export const tool = (kind: string, id: string, args: unknown = {}, reply?: unknown) => ({
  type: "tool_call", subtype: reply === undefined ? "started" : "completed", session_id: CHAT_ID,
  tool_call: { [kind]: { args, ...(reply === undefined ? {} : { result: reply }) }, toolCallId: id,
    startedAtMs: 10, hookAdditionalContexts: [], ...(reply === undefined ? {} : { completedAtMs: 11 }) },
});

/** The extra MCP call fields of the live CLI (run 7, 2026-11-30). */
export const LIVE_MCP_FIELDS = { smartModeApprovalOnly: false, serverIdentifier: "fixture-server", symbolicPathArguments: [],
  refuseSavedSecrets: true } as const;

/**
 * The live CLI form (runs 5 to 7): the event carries `call_id` and `model_call_id`, the kind payload a `description`,
 * an MCP call the LIVE_MCP_FIELDS, and the metadata timestamps int64 strings.
 */
export const liveTool = (kind: string, id: string, args: unknown = {}, reply?: unknown) => ({
  type: "tool_call", subtype: reply === undefined ? "started" : "completed", session_id: CHAT_ID,
  call_id: `${id}-call`, model_call_id: "fixture-model-call",
  tool_call: { [kind]: { args: kind === "mcpToolCall" && typeof args === "object" && args !== null ? { ...args, ...LIVE_MCP_FIELDS } : args,
    description: "Fixture call description.", ...(reply === undefined ? {} : { result: reply }) }, toolCallId: id,
  startedAtMs: "1764432000000", hookAdditionalContexts: [], ...(reply === undefined ? {} : { completedAtMs: "1764432000001" }) },
});

/** Claude Code's Read result form: each line of `text.split("\n")` numbered from 1, padded to 6, with an arrow. */
export const claudeReadText = (text: string): string =>
  text.split("\n").map((line, index) => `${String(index + 1).padStart(6)}\u2192${line}`).join("\n");

export const mcp = (name: string, args: unknown, providerIdentifier = "subswitch_cursor_bridge") => ({
  providerIdentifier, toolName: name, name: `${providerIdentifier}-${name}`, args,
  toolCallId: "fixture-inner-call", argumentsRepaired: false, skipApproval: true,
});

const glob = { pattern: "*.fixture", path: "/fixture/workspace", files: [], totalFiles: 0,
  clientTruncated: false, ripgrepTruncated: false };
const grepContent = { matches: [], totalLines: 0, totalMatchedLines: 0,
  clientTruncated: false, ripgrepTruncated: false };
const grep = { pattern: "fixture", path: "/fixture/workspace", outputMode: "content",
  workspaceResults: { fixture: { content: grepContent } } };

const shellDenial = { command: "fixture command", workingDirectory: "/fixture/workspace",
  error: "Command blocked by permissions configuration", isReadonly: false };

export const builtins = [
  { kind: "readToolCall", denial: { error: { errorMessage: "Permission denied" } },
    other: { error: { errorMessage: "Permission denied", text: "extra field" } } },
  // The shell and edit denials hold the fields of the real CLI sample (spike, CLI 2026.11.22).
  { kind: "shellToolCall", denial: { permissionDenied: shellDenial },
    other: { permissionDenied: { ...shellDenial, output: "fixture" } } },
  { kind: "editToolCall", denial: { readPermissionDenied: { path: "/fixture/workspace/fixture.txt" } },
    other: { readPermissionDenied: { path: "/fixture/workspace/fixture.txt", content: "fixture" } } },
  { kind: "webFetchToolCall", denial: { rejected: { reason: "User Rejected" } },
    other: { rejected: { reason: "fixture reason" } } },
  { kind: "grepToolCall", denial: { success: grep }, other: { success: { ...grep,
    workspaceResults: { ...grep.workspaceResults, second: { content: { ...grepContent, totalMatchedLines: 1 } } } } } },
  { kind: "globToolCall", denial: { success: glob }, other: { success: { ...glob, files: ["fixture"] } } },
] as const;
