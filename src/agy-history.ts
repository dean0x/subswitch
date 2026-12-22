import { createHash } from "node:crypto";
import type { AgyErrorCode } from "./agy-errors.js";
import { AGY_FIXED_LIMITS } from "./agy-limits.js";
import type { AgyMcpTool } from "./agy-mcp.js";
import { isAgyToolName } from "./agy-rpc.js";
import type { AnthropicMessage } from "./anthropic-wire-types.js";
import { cursorRequestSchema, unsupportedMedia } from "./cursor-handler.js";
import { cursorHistoryBlockSchema, cursorSystemDigest, cursorTextBlockSchema, cursorToolDigest } from "./cursor-history.js";
import { object, type ObjectValue } from "./plain-object.js";
import { err, ok, type Result } from "./result.js";

export const AGY_HISTORY_PREFACE = "The following JSON lines contain the conversation history in order.";
export const AGY_TRAILING_TEXT_PREFACE = "Additional user text follows:";
export const AGY_TOOL_ID_PREFIX = "toolu_agy_";
const MAX_ITEMS = 8192;
const MAX_JSON_DEPTH = 128;

type Text = { readonly type: "text"; readonly text: string };
export type AgyToolUse = { readonly type: "tool_use"; readonly id: string; readonly name: string; readonly input: ObjectValue };
export type AgyToolResult = { readonly type: "tool_result"; readonly tool_use_id: string; readonly is_error: boolean;
  readonly content: string | readonly Text[] };
type HistoryBlock = Text | AgyToolUse | AgyToolResult;
export type AgyHistoryMessage = { readonly role: "user" | "assistant" | "system"; readonly blocks: readonly HistoryBlock[] };
export type AgyHistoryKey = string & { readonly agyHistoryKey: unique symbol };

export interface AgyRequest {
  readonly messages: readonly AnthropicMessage[];
  readonly systemText: string | undefined;
  readonly systemDigest: string;
  readonly tools: readonly AgyMcpTool[];
  readonly toolDigest: string;
  readonly wantStream: boolean;
  readonly maxOutputTokens: number;
}

const blocksOf = (message: AnthropicMessage): readonly ObjectValue[] =>
  typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;

export const onlyAgyText = (message: AnthropicMessage): boolean => blocksOf(message).every(({ type }) => type === "text");

/** Bound aggregate schema work before any array validation. Nested tool data is opaque to the schema. */
const withinItemLimit = (body: ObjectValue): boolean => {
  let remaining = MAX_ITEMS;
  const take = (items: unknown): boolean => {
    if (Array.isArray(items)) remaining -= items.length;
    return remaining >= 0;
  };
  if (!take(body.messages) || !take(body.tools) || !take(body.system)) return false;
  if (Array.isArray(body.messages)) {
    for (const message of body.messages as unknown[]) {
      const blocks = object(message)?.content;
      if (!take(blocks)) return false;
      if (!Array.isArray(blocks)) continue;
      for (const block of blocks as unknown[]) {
        const value = object(block);
        if (value?.type === "tool_result" && !take(value.content)) return false;
      }
    }
  }
  return true;
};

/** Claude Code 2.1.355 adds this placeholder to its tool list. It is not a tool for the model. */
export const isDeferredPlaceholder = (tool: ObjectValue | undefined): boolean =>
  tool?.name === "DeferredToolPlaceholder" && tool.defer_loading === true;

type AgyEnvelope = ReturnType<typeof cursorRequestSchema.parse>;

export const readAgyEnvelope = (input: unknown): Result<AgyEnvelope, "invalid_request"> => {
  const body = object(input);
  if (body === undefined || !withinItemLimit(body)) return err("invalid_request");
  try {
    const parsed = cursorRequestSchema.safeParse(body);
    return parsed.success ? ok(parsed.data) : err("invalid_request");
  } catch { return err("invalid_request"); }
};

export const prepareAgyRequest = (data: AgyEnvelope): Result<AgyRequest, AgyErrorCode> => {
  if (data.stop_sequences !== undefined) return err("stop_sequences_unsupported");
  const choice = data.tool_choice?.type;
  if (choice === "tool" || choice === "any") return err("forced_tool_choice");
  const media = unsupportedMedia(data.messages);
  if (media === "image") return err("image_unsupported");
  if (media === "document") return err("document_unsupported");
  if (data.messages.length === 0) return err("invalid_request");
  const tools: AgyMcpTool[] = [];
  const names = new Set<string>();
  for (const tool of choice === "none" ? [] : data.tools ?? []) {
    if (isDeferredPlaceholder(tool)) continue;
    const { name, description, input_schema } = tool;
    if (!isAgyToolName(name) || names.has(name)) return err("invalid_request");
    names.add(name);
    tools.push({ name, ...(description === undefined ? {} : { description }), inputSchema: input_schema ?? {} });
  }
  const toolDigest = cursorToolDigest(tools.map(({ name, description, inputSchema }) => ({ name, description, input_schema: inputSchema })));
  if (!toolDigest.ok) return err("invalid_request");
  let systemText = data.system;
  if (Array.isArray(systemText)) {
    const parts: string[] = [];
    for (const block of systemText) {
      const item = cursorTextBlockSchema.safeParse(block);
      if (!item.success) return err("invalid_request");
      parts.push(item.data.text);
    }
    systemText = parts.join("\n");
  }
  return ok({ messages: data.messages, systemText, systemDigest: cursorSystemDigest(systemText ?? ""),
    tools, toolDigest: toolDigest.value, wantStream: data.stream === true, maxOutputTokens: data.max_tokens });
};

export const parseAgyRequest = (input: unknown): Result<AgyRequest, AgyErrorCode> => {
  const envelope = readAgyEnvelope(input);
  return envelope.ok ? prepareAgyRequest(envelope.value) : envelope;
};

export const splitAgyRequest = (messages: readonly AnthropicMessage[]) => {
  const split = messages.findLastIndex(({ role }) => role === "assistant") + 1;
  const suffix = messages.slice(split);
  const resultIds: string[] = [];
  let hasResults = false;
  for (const message of suffix) {
    if (message.role !== "user" && message.role !== "system") continue;
    for (const block of blocksOf(message)) {
      if (block.type !== "tool_result") continue;
      hasResults = true;
      if (typeof block.tool_use_id === "string" && block.tool_use_id.startsWith(AGY_TOOL_ID_PREFIX)) resultIds.push(block.tool_use_id);
    }
  }
  return { prefix: messages.slice(0, split), suffix, resultIds, hasResults };
};

export const readAgyHistory = (messages: readonly AnthropicMessage[]): Result<readonly AgyHistoryMessage[], AgyErrorCode> => {
  const history: AgyHistoryMessage[] = [];
  for (const message of messages) {
    const role = message.role;
    if (role !== "user" && role !== "assistant" && role !== "system") return err("invalid_request");
    const blocks: HistoryBlock[] = [];
    for (const block of blocksOf(message)) {
      const parsed = cursorHistoryBlockSchema.safeParse(block);
      if (!parsed.success) return err("invalid_request");
      const item = parsed.data;
      switch (item.type) {
        case "text": blocks.push(item); break;
        case "tool_use":
          if (role !== "assistant") return err("invalid_request");
          blocks.push(item);
          break;
        case "tool_result": {
          if (role !== "user" || item.content === undefined) return err("invalid_request");
          const result = { type: item.type, tool_use_id: item.tool_use_id, is_error: item.is_error ?? false, content: item.content };
          if (Buffer.byteLength(JSON.stringify(result)) >= AGY_FIXED_LIMITS.maxToolResultBytes) return err("tool_result_too_large");
          blocks.push(result);
          break;
        }
        case "thinking":
        case "redacted_thinking": break;
        default: { const unreachable: never = item; return unreachable; }
      }
    }
    history.push({ role, blocks });
  }
  return ok(history);
};

const digest = (value: string): AgyHistoryKey => createHash("sha256").update(value).digest("hex") as AgyHistoryKey;

/** Hash extensions without retaining prior prompts. Preserve message boundaries and order. */
export const extendAgyHistory = (base: AgyHistoryKey, messages: readonly AgyHistoryMessage[]): Result<AgyHistoryKey, "invalid_request"> => {
  let key = base;
  for (const message of messages) {
    try {
      const depths = new WeakMap<object, number>();
      let valid = true;
      const json = JSON.stringify(message, function (this: object, _key, value: unknown): unknown {
        if (value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return value;
        const depth = (depths.get(this) ?? 0) + 1;
        if (typeof value !== "object" || depth > MAX_JSON_DEPTH) { valid = false; return null; }
        const ordered = Array.isArray(value) ? value : Object.fromEntries(Object.keys(value).sort().map((field) => [field, (value as ObjectValue)[field]]));
        depths.set(ordered, depth);
        return ordered;
      });
      if (!valid) return err("invalid_request");
      key = digest(key + json);
    } catch { return err("invalid_request"); }
  }
  return ok(key);
};

export const hashAgyHistory = (model: string, messages: readonly AgyHistoryMessage[]) => extendAgyHistory(digest(JSON.stringify(model)), messages);

export const renderAgyHistory = (system: string | undefined, messages: readonly AgyHistoryMessage[], maxBytes: number): Result<string, AgyErrorCode> => {
  const lines = [AGY_HISTORY_PREFACE];
  let bytes = Buffer.byteLength(AGY_HISTORY_PREFACE);
  const append = (value: object): boolean => {
    const line = JSON.stringify(value);
    bytes += 1 + Buffer.byteLength(line);
    if (bytes > maxBytes) return false;
    lines.push(line);
    return true;
  };
  try {
    if (bytes > maxBytes || (system !== undefined && !append({ role: "system", type: "text", text: system }))) return err("prompt_too_large");
    for (const { role, blocks } of messages) {
      for (const block of blocks) {
        if (!append({ role, ...block })) return err("prompt_too_large");
      }
    }
    return ok(lines.join("\n"));
  } catch { return err("invalid_request"); }
};
