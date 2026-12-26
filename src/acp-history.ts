import { createHash } from "node:crypto";
import { z } from "zod";
import { ACP_FIXED_LIMITS } from "./acp-limits.js";
import { isToolName, type McpTool } from "./acp-rpc.js";
import { AnthropicRequestSchema, type AnthropicMessage, type AnthropicTool } from "./anthropic-wire-types.js";
import { object, type ObjectValue } from "./plain-object.js";
import { err, ok, type Result } from "./result.js";
import { onlyFoundToolsAdded, readToolSearch, toolReferenceSchema, withReferenceText,
  type OfferedList, type ToolResultContent, type ToolSearch } from "./tool-search.js";

// Project only fields used by the route. Effort selects a declared CLI ID.
export const acpRequestSchema = AnthropicRequestSchema.pick({
  model: true, messages: true, system: true, tools: true, stream: true,
}).strip().extend({
  max_tokens: z.int().positive(),
  tool_choice: z.object({ type: z.enum(["tool", "any", "none", "auto"]) }).optional(),
  stop_sequences: z.unknown().optional(),
  output_config: z.object({ effort: z.unknown().optional() }).optional(),
});

const mediaKind = (block: unknown): "image" | "document" | undefined => {
  if (typeof block !== "object" || block === null || !("type" in block)) return undefined;
  return block.type === "image" || block.type === "document" ? block.type : undefined;
};

export const unsupportedMedia = (messages: readonly AnthropicMessage[]) => {
  // The relay caps the buffered body before it passes parsed messages to this function.
  for (const { role, content } of messages) {
    if (typeof content === "string") continue;
    for (const block of content) {
      const media = role === "user" ? mediaKind(block) : undefined;
      if (media !== undefined) return media;
      if (block["type"] !== "tool_result" || !Array.isArray(block["content"])) continue;
      for (const child of block["content"]) {
        const nestedMedia = mediaKind(child);
        if (nestedMedia !== undefined) return nestedMedia;
      }
    }
  }
  return undefined;
};

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const MAX_JSON_DEPTH = 128;

/** Input already passed the relay body byte cap. Bound nested serialization without truncation. */
const canonicalJson = (input: unknown): string | undefined => {
  const depths = new WeakMap<object, number>();
  let valid = true;
  try {
    const json = JSON.stringify(input, function (this: object, _key: string, value: unknown): unknown {
      if (value === null || typeof value === "string" || typeof value === "boolean" ||
          (typeof value === "number" && Number.isFinite(value))) return value;
      const depth = (depths.get(this) ?? 0) + 1;
      if (typeof value !== "object" || depth > MAX_JSON_DEPTH) {
        valid = false;
        return null;
      }
      const ordered = Array.isArray(value) ? value : Object.fromEntries(
        Object.keys(value).sort().map((key) => [key, (value as Record<string, unknown>)[key]]),
      );
      depths.set(ordered, depth);
      return ordered;
    });
    return valid && json !== undefined ? json : undefined;
  } catch {
    return undefined;
  }
};

const digestJson = (input: unknown): string | undefined => {
  try {
    const json = canonicalJson(input);
    return json === undefined ? undefined : sha256(json);
  } catch { return undefined; }
};

// Project only the wire fields the routes use. Do not strip keys from tool input or schema data.
const text = z.object({ type: z.literal("text"), text: z.string() });
const toolUse = z.object({ type: z.literal("tool_use"), id: z.string(), name: z.string(),
  input: z.custom<Record<string, unknown>>((value) => typeof value === "object" && value !== null && !Array.isArray(value)) });
const toolResult = z.object({ type: z.literal("tool_result"), tool_use_id: z.string(),
  content: z.union([z.string(), z.array(z.discriminatedUnion("type", [text, toolReferenceSchema]))]).optional(), is_error: z.boolean().optional() });
const thinking = z.object({ type: z.enum(["thinking", "redacted_thinking"]) });
const content = z.discriminatedUnion("type", [text, toolUse, toolResult, thinking]);
export { content as historyBlockSchema, text as textBlockSchema, toolResult as toolResultSchema };

/** Pass the route's canonical model ID, not the requested alias. */
export const hashHistory = (model: string, messages: readonly AnthropicMessage[]): Result<string, "history_mismatch"> => {
  const normalized = [];
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant" && message.role !== "system") return err("history_mismatch");
    const blocks = [];
    for (const block of blocksOf(message)) {
      const parsed = content.safeParse(block);
      if (!parsed.success) return err("history_mismatch");
      const value = parsed.data;
      switch (value.type) {
        case "text":
        case "tool_use":
          blocks.push(value);
          break;
        case "tool_result":
          blocks.push({ type: value.type, tool_use_id: value.tool_use_id,
            ...(value.content === undefined ? {} : { content: value.content }) });
          break;
        case "thinking":
        case "redacted_thinking":
          break;
        default: {
          const exhaustive: never = value;
          return exhaustive;
        }
      }
    }
    normalized.push([message.role, blocks]);
  }
  const digest = digestJson([model, normalized]);
  return digest === undefined ? err("history_mismatch") : ok(digest);
};

/** Pass the exact system text written for the CLI. */
export const systemDigest = (systemText: string): string =>
  sha256(JSON.stringify(systemText));

/** Pass the effective tools, after tool_choice. Preserve list order, not JSON key order. */
export const toolDigest = (tools: readonly AnthropicTool[]): Result<string, "input_over_cap"> => {
  const digest = digestJson(tools.map(({ name, description, input_schema }) => ({ name,
    ...(description === undefined ? {} : { description }), ...(input_schema === undefined ? {} : { input_schema }) })));
  return digest === undefined ? err("input_over_cap") : ok(digest);
};

export const HISTORY_PREFACE = "The following JSON lines contain the conversation history in order.";

/** Render one JSON line for each block. Return undefined above the byte cap. */
export const renderHistoryLines = (blocks: Iterable<object>, maxBytes: number): string | undefined => {
  const lines = [HISTORY_PREFACE];
  let bytes = Buffer.byteLength(HISTORY_PREFACE);
  if (bytes > maxBytes) return undefined;
  for (const block of blocks) {
    const line = JSON.stringify(block);
    bytes += 1 + Buffer.byteLength(line);
    if (bytes > maxBytes) return undefined;
    lines.push(line);
  }
  return lines.join("\n");
};

export const ACP_TRAILING_TEXT_PREFACE = "Additional user text follows:";

const MAX_ITEMS = 8192;

type AcpRequestError = "stop_sequences_unsupported" | "forced_tool_choice" | "image_unsupported" | "document_unsupported" | "invalid_request";

type Text = { readonly type: "text"; readonly text: string };
export type AcpToolUse = { readonly type: "tool_use"; readonly id: string; readonly name: string; readonly input: ObjectValue };
export type AcpToolResult = { readonly type: "tool_result"; readonly tool_use_id: string; readonly is_error: boolean;
  readonly content: ToolResultContent };
type HistoryBlock = Text | AcpToolUse | AcpToolResult;
export type AcpHistoryMessage = { readonly role: "user" | "assistant" | "system"; readonly blocks: readonly HistoryBlock[] };
export type AcpHistoryKey = string & { readonly acpHistoryKey: unique symbol };

export interface AcpRequest extends Pick<ToolSearch<McpTool>, "found" | "listed"> {
  readonly messages: readonly AnthropicMessage[];
  readonly systemText: string | undefined;
  readonly systemDigest: string;
  readonly tools: readonly McpTool[];
  readonly toolDigest: string;
  readonly wantStream: boolean;
  readonly maxOutputTokens: number;
}

export const blocksOf = (message: AnthropicMessage): readonly ObjectValue[] =>
  typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;

export const onlyAcpText = (message: AnthropicMessage): boolean => blocksOf(message).every(({ type }) => type === "text");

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

const digestTools = (tools: readonly McpTool[]): string | undefined => {
  const result = toolDigest(tools.map(({ name, description, inputSchema }) => ({ name, description, input_schema: inputSchema })));
  return result.ok ? result.value : undefined;
};

/** True if the request only adds tools that a search found to the offered list of a session. */
export const acpListGrew = (old: OfferedList, { tools, found }: AcpRequest): boolean =>
  onlyFoundToolsAdded(old, { offered: tools, found }, digestTools);

export type AcpEnvelope = ReturnType<typeof acpRequestSchema.parse>;

export const readAcpEnvelope = (input: unknown): Result<AcpEnvelope, "invalid_request"> => {
  const body = object(input);
  if (body === undefined || !withinItemLimit(body)) return err("invalid_request");
  try {
    const parsed = acpRequestSchema.safeParse(body);
    return parsed.success ? ok(parsed.data) : err("invalid_request");
  } catch { return err("invalid_request"); }
};

export const prepareAcpRequest = (data: AcpEnvelope): Result<AcpRequest, AcpRequestError> => {
  if (data.stop_sequences !== undefined) return err("stop_sequences_unsupported");
  const choice = data.tool_choice?.type;
  if (choice === "tool" || choice === "any") return err("forced_tool_choice");
  const media = unsupportedMedia(data.messages);
  if (media === "image") return err("image_unsupported");
  if (media === "document") return err("document_unsupported");
  if (data.messages.length === 0) return err("invalid_request");
  const tools: McpTool[] = [];
  const names = new Set<string>();
  const { offered, found, listed } = readToolSearch(data.tools ?? [], data.messages);
  for (const tool of choice === "none" ? [] : offered) {
    const { name, description, input_schema } = tool;
    if (!isToolName(name) || names.has(name)) return err("invalid_request");
    names.add(name);
    tools.push({ name, ...(description === undefined ? {} : { description }), inputSchema: input_schema ?? {} });
  }
  const toolDigest = digestTools(tools);
  if (toolDigest === undefined) return err("invalid_request");
  let systemText = data.system;
  if (Array.isArray(systemText)) {
    const parts: string[] = [];
    for (const block of systemText) {
      const item = text.safeParse(block);
      if (!item.success) return err("invalid_request");
      parts.push(item.data.text);
    }
    systemText = parts.join("\n");
  }
  return ok({ messages: data.messages, systemText, systemDigest: systemDigest(systemText ?? ""),
    tools, toolDigest, found, listed, wantStream: data.stream === true, maxOutputTokens: data.max_tokens });
};

export const parseAcpRequest = (input: unknown): Result<AcpRequest, AcpRequestError> => {
  const envelope = readAcpEnvelope(input);
  return envelope.ok ? prepareAcpRequest(envelope.value) : envelope;
};

export const splitAcpRequest = (messages: readonly AnthropicMessage[], toolIdPrefix: string) => {
  const split = messages.findLastIndex(({ role }) => role === "assistant") + 1;
  const suffix = messages.slice(split);
  const resultIds: string[] = [];
  let hasResults = false;
  for (const message of suffix) {
    if (message.role !== "user" && message.role !== "system") continue;
    for (const block of blocksOf(message)) {
      if (block.type !== "tool_result") continue;
      hasResults = true;
      if (typeof block.tool_use_id === "string" && block.tool_use_id.startsWith(toolIdPrefix)) resultIds.push(block.tool_use_id);
    }
  }
  return { prefix: messages.slice(0, split), suffix, resultIds, hasResults };
};

export const readAcpHistory = (messages: readonly AnthropicMessage[]): Result<readonly AcpHistoryMessage[], "invalid_request" | "tool_result_too_large"> => {
  const history: AcpHistoryMessage[] = [];
  for (const message of messages) {
    const role = message.role;
    if (role !== "user" && role !== "assistant" && role !== "system") return err("invalid_request");
    const blocks: HistoryBlock[] = [];
    for (const block of blocksOf(message)) {
      const parsed = content.safeParse(block);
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
          if (Buffer.byteLength(JSON.stringify(result)) >= ACP_FIXED_LIMITS.maxToolResultBytes) return err("tool_result_too_large");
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

const digest = (value: string): AcpHistoryKey => sha256(value) as AcpHistoryKey;

/** A call ID identifies its call. Claude Code can send another input for that ID in a later history. */
const withoutToolInput = ({ role, blocks }: AcpHistoryMessage) => ({ role,
  blocks: blocks.map((block) => block.type === "tool_use" ? { type: block.type, id: block.id, name: block.name } : block) });

/** Hash extensions without retaining prior prompts. Preserve message boundaries and order. */
export const extendAcpHistory = (base: AcpHistoryKey, messages: readonly AcpHistoryMessage[]): Result<AcpHistoryKey, "invalid_request"> => {
  let key = base;
  for (const message of messages) {
    try {
      // The depth cap applies to the full message. The key omits the tool input.
      const json = canonicalJson(message) === undefined ? undefined : canonicalJson(withoutToolInput(message));
      if (json === undefined) return err("invalid_request");
      key = digest(key + json);
    } catch { return err("invalid_request"); }
  }
  return ok(key);
};

export const hashAcpHistory = (model: string, messages: readonly AcpHistoryMessage[]) => extendAcpHistory(digest(JSON.stringify(model)), messages);

export const renderAcpHistory = (system: string | undefined, messages: readonly AcpHistoryMessage[], maxBytes: number,
  listed: ReadonlySet<string>): Result<string, "invalid_request" | "prompt_too_large"> => {
  const lines = messages.flatMap(({ role, blocks }) => blocks.map((block) => ({ role, ...block,
    ...(block.type === "tool_result" ? { content: withReferenceText(block.content, listed) } : {}) })));
  try {
    const text = renderHistoryLines(system === undefined ? lines : [{ role: "system", type: "text", text: system }, ...lines], maxBytes);
    return text === undefined ? err("prompt_too_large") : ok(text);
  } catch { return err("invalid_request"); }
};
