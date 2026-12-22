// Request forms of a tool search in Claude Code 2.1.355. The values are made by hand.
export const clientTool = (name: string, defer = false) => ({ name, input_schema: { type: "object" },
  ...(defer ? { defer_loading: true } : {}) });
export const PLACEHOLDER = clientTool("DeferredToolPlaceholder", true);
export const CLIENT_TOOLS = [clientTool("Read"), clientTool("ToolSearch"), PLACEHOLDER];
/** The found tool comes before the placeholder. */
export const FOUND_TOOLS = [clientTool("Read"), clientTool("ToolSearch"), clientTool("WebFetch", true), PLACEHOLDER];
export const reference = (tool_name: string) => ({ type: "tool_reference", tool_name });
export const searchResult = (tool_use_id: string, ...names: readonly string[]) =>
  ({ type: "tool_result", tool_use_id, content: names.map(reference) });
export const toolCall = (id: string, name: string) => ({ type: "tool_use", id, name, input: {} });
