import { object, type ObjectValue } from "./plain-object.js";

export type RpcId = number | string;

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const parseJson = (bytes: Buffer): unknown => {
  try { return JSON.parse(decoder.decode(bytes)); } catch { return undefined; }
};
export const parseRpc = (bytes: Buffer): ObjectValue | undefined => {
  const frame = object(parseJson(bytes));
  return frame?.jsonrpc === "2.0" ? frame : undefined;
};
/** True for the form of a request or a reply, also with no valid version or in a list. A log line that is no JSON is not one. */
export const looksLikeRpc = (bytes: Buffer): boolean => {
  const value = parseJson(bytes), frames: readonly unknown[] = Array.isArray(value) ? value : [value];
  return frames.map(object).some(frame => frame !== undefined && ["method", "result", "error"].some(key => Object.hasOwn(frame, key)));
};

export const isRpcId = (value: unknown): value is RpcId =>
  typeof value === "number" ? Number.isSafeInteger(value) : typeof value === "string" && value.length <= 256;

export const isBridgeName = (value: string): boolean => /^ss[a-z2-7]{16}$/u.exec(value)?.[0] === value;
export const isToolName = (value: string): boolean => /^[A-Za-z0-9_.-]+$/u.exec(value)?.[0] === value;

export const rpcResult = (id: RpcId, result: object) => ({ jsonrpc: "2.0", id, result });
export const rpcError = (id: RpcId | null, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

export interface McpTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: ObjectValue;
}

export interface McpToolResult {
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly isError?: boolean;
}

export interface McpHttpServer {
  readonly type: "http";
  readonly name: string;
  readonly url: string;
  readonly headers: readonly { readonly name: string; readonly value: string }[];
}

export const toolCallId = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 && value.length <= 256 ? value : undefined;

export const isToolReport = (kind: unknown): boolean => kind === "tool_call" || kind === "tool_call_update";
/** True also for a kind of report that the relay does not know. */
export const isToolReportLike = (kind: unknown): boolean => typeof kind === "string" && kind.startsWith("tool_call");

const wireIncludes = (frame: unknown, text: string): boolean => {
  // Some Node versions throw on a frame that is nested too deep. The relay can not check it, so it counts as a report.
  try { return JSON.stringify(frame)?.includes(text) === true; } catch { return true; }
};
/** A report in an unknown form can hide a tool of the agent. */
export const hidesReport = (frame: unknown): boolean => wireIncludes(frame, '"tool_call');
/** True only for an object with the kind of a tool report. JSON escapes the quotes in a text, so a quoted report does not count. */
export const hasUpdateReport = (frame: unknown): boolean => wireIncludes(frame, '"sessionUpdate":"tool_call');

/** As `hidesReport`, but the text of a message or a thought is no report. A user can work on ACP code. */
export const updateHidesReport = (update: ObjectValue): boolean => {
  const content = object(update.content);
  return hidesReport(content?.type === "text" && typeof content.text === "string" ? { ...update, content: { ...content, text: "" } } : update);
};
