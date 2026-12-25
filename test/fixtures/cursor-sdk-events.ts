// FAKE-CURSOR
/** Updates and stream messages in the form of the type files of @cursor/sdk 1.6.1. The IDs are fixture values. */
export const SDK_AGENT = "agent-fixture";
export const SDK_CALL = "call-fixture-1";
export const SDK_MODEL_CALL = "model-call-fixture-1";
export const SDK_USAGE = { inputTokens: 100, outputTokens: 10, cacheReadTokens: 40, cacheWriteTokens: 5 } as const;
/** The same counts in a channel message. The input still includes both cache counts. */
export const CHANNEL_COUNTS = { input: 100, output: 10, cacheRead: 40, cacheWrite: 5 } as const;

const PROVIDER = "custom-user-tools";
const mcp = (toolName: string | undefined, providerIdentifier: string | undefined = PROVIDER) =>
  ({ type: "mcp", args: { providerIdentifier, ...(toolName === undefined ? {} : { toolName }), args: { path: "a.txt" } } });

export const textDelta = (text: string) => ({ type: "text-delta", text });
export const thinkingDelta = (text: string) => ({ type: "thinking-delta", text });
export const toolRequestsListed = (callCount = 1) => ({ type: "tool-requests-listed", callCount });
export const summaryStarted = { type: "summary-started" } as const;

type ToolEvent = "tool-call-started" | "partial-tool-call" | "tool-call-completed";
export const toolEvent = (
  toolName: string | undefined, callId = SDK_CALL, modelCallId = SDK_MODEL_CALL, type: ToolEvent = "tool-call-started",
) => ({ type, callId, modelCallId, toolCall: mcp(toolName) });
/** A tool of the SDK itself, or a tool of another MCP server. */
export const foreignToolEvent = (toolCall: object, type: ToolEvent = "tool-call-started") =>
  ({ type, callId: SDK_CALL, modelCallId: SDK_MODEL_CALL, toolCall });
export const otherServerTool = (toolName: string) => mcp(toolName, "other-server");

export const toolMessage = (name: string, args: object = {}) =>
  ({ type: "tool_call", agent_id: SDK_AGENT, run_id: "run-fixture", call_id: SDK_CALL, name, status: "running", args });
export const customToolMessage = (toolName: string) => toolMessage("mcp", mcp(toolName).args);
export const assistantMessage = (text: string) =>
  ({ type: "assistant", agent_id: SDK_AGENT, run_id: "run-fixture", message: { role: "assistant", content: [{ type: "text", text }] } });

export const modelCallCompleted = (modelCallId = SDK_MODEL_CALL) => ({ type: "model-call-completed", modelCallId, usage: SDK_USAGE });

/** The text that the service sent for a refused request on 2026-12-22. */
export const REFUSAL_TEXT =
  "Request blocked We are unable to complete this request because it was blocked under the model provider's usage guidelines. Try a less sensitive prompt.";
