import { createHash } from "node:crypto";
import { buildInstructions, createNotSentWriter, readBase64Picture, toolResultText, type NotSentWriter } from "./anthropic-parse.js";
import type { AnthropicMessage, AnthropicRequest, AnthropicTool } from "./anthropic-wire-types.js";
import type { ProxyError } from "./errors.js";
import { reasoningKey } from "./reasoning-key.js";
import { err, ok, type Result } from "./result.js";
import {
  TOGETHER_DEFAULT_CAPABILITIES, TOGETHER_DEFAULT_OUTPUT_CAP, type TogetherCapabilities, type TogetherReasoningField,
} from "./together-models.js";
import { readToolSearch, toolReferenceName, toolReferenceText } from "./tool-search.js";

export type TogetherRequestWarning =
  | "image_dropped"
  | "unsupported_block_dropped"
  | "unsupported_tool_skipped"
  | "unknown_tool_choice"
  | "thinking_dropped";

type Block = Record<string, unknown>;
type UserPart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image_url"; readonly image_url: { readonly url: string } };
type ToolCall = {
  readonly id: string;
  readonly type: "function";
  readonly function: { readonly name: string; readonly arguments: string };
};
type Tool = {
  readonly type: "function";
  readonly function: { readonly name: string; readonly description?: string; readonly parameters: Block };
};
type ToolChoice = "auto" | "required" | "none" | { readonly type: "function"; readonly function: { readonly name: string } };
type TogetherMessage =
  | { readonly role: "system"; readonly content: string }
  | { readonly role: "user"; readonly content: string | readonly UserPart[] }
  | { readonly role: "tool"; readonly tool_call_id: string; readonly content: string }
  | ({ readonly role: "assistant"; readonly content: string | null; readonly tool_calls?: readonly ToolCall[] }
      & ReplayedReasoning);
/** A replayed turn carries its reasoning in one of these fields, as the model row names. */
type ReplayedReasoning = { readonly reasoning_content?: string; readonly reasoning?: string };

export interface TogetherRequestOptions {
  readonly model: string;
  readonly outputCap?: number;
  readonly capabilities?: TogetherCapabilities;
  readonly conversationKey?: string;
  readonly getReasoning?: (key: string) => string | undefined;
}

export interface TogetherRequestOutcome {
  readonly body: {
    readonly model: string;
    readonly messages: readonly TogetherMessage[];
    readonly max_tokens: number;
    readonly stream: true;
    readonly stream_options: { readonly include_usage: true };
    readonly tools?: readonly Tool[];
    readonly tool_choice?: ToolChoice;
    readonly temperature?: number;
    readonly top_p?: number;
    readonly stop?: readonly string[];
  };
  readonly warnings: readonly TogetherRequestWarning[];
  readonly clamp?: { readonly requested: number; readonly applied: number };
}

export { reasoningKey } from "./reasoning-key.js";

/**
 * Store key for the reasoning of a text-only turn, from the SHA-256 hex digest of its exact text.
 * A conversation key has no "|" or "#", so this key never equals a tool-turn key.
 */
export const textReasoningKey = (conversationKey: string, textSha256Hex: string): string =>
  `${conversationKey}#text#${textSha256Hex}`;

const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

interface TurnReasoning {
  readonly field: TogetherReasoningField;
  readonly forToolTurn: (firstToolId: string) => string | undefined;
  readonly forTextTurn: (text: string) => string | undefined;
}

// Name each field explicitly. A computed key would widen the message type.
const reasoningFields = (field: TogetherReasoningField, reasoning: string | undefined): ReplayedReasoning => {
  if (reasoning === undefined) return {};
  return field === "reasoning" ? { reasoning } : { reasoning_content: reasoning };
};

const isBlock = (value: unknown): value is Block =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const finiteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const toolOutput = (
  content: unknown, listed: ReadonlySet<string>, warnings: TogetherRequestWarning[], writeNotSent: NotSentWriter,
): Result<string, ProxyError> => {
  if (isString(content)) return ok(content);
  if (!Array.isArray(content)) return ok("");
  const texts: string[] = [];
  for (const block of content) {
    const found = toolReferenceName(block);
    if (isBlock(block) && block["type"] === "text" && isString(block["text"])) {
      texts.push(block["text"]);
    } else if (found !== undefined) {
      texts.push(toolReferenceText(found, listed));
    } else if (isBlock(block) && block["type"] === "image") {
      const text = writeNotSent("toolImage");
      if (!text.ok) return text;
      texts.push(text.value);
    } else {
      warnings.push("unsupported_block_dropped");
    }
  }
  return ok(texts.join("\n"));
};

const mapUserTurn = (
  content: AnthropicMessage["content"],
  images: boolean,
  listed: ReadonlySet<string>,
  messages: TogetherMessage[],
  warnings: TogetherRequestWarning[],
  writeNotSent: NotSentWriter,
): Result<void, ProxyError> => {
  if (isString(content)) {
    messages.push({ role: "user", content });
    return ok(undefined);
  }
  const parts: UserPart[] = [];
  let hasImage = false;
  for (const block of content) {
    if (block["type"] === "tool_result") {
      const id = block["tool_use_id"];
      if (!isString(id) || id === "") return err({ kind: "translate", message: "Together tool result needs a tool call ID" });
      const text = toolOutput(block["content"], listed, warnings, writeNotSent);
      if (!text.ok) return text;
      messages.push({ role: "tool", tool_call_id: id, content: toolResultText(text.value, block["is_error"]) });
    } else if (block["type"] === "text" && isString(block["text"])) {
      parts.push({ type: "text", text: block["text"] });
    } else if (block["type"] === "image") {
      if (!images) return err({ kind: "translate", message: "Together model does not support images" });
      const picture = readBase64Picture(block["source"]);
      if (!picture.ok) {
        const text = writeNotSent(picture.error);
        if (!text.ok) return text;
        parts.push({ type: "text", text: text.value });
      } else {
        const { mediaType, data } = picture.value;
        parts.push({ type: "image_url", image_url: { url: `data:${mediaType};base64,${data}` } });
        hasImage = true;
      }
    } else {
      warnings.push("unsupported_block_dropped");
    }
  }
  // Tool results must follow the assistant's tool calls, before any other user content.
  if (hasImage) {
    messages.push({ role: "user", content: parts });
  } else if (parts.length > 0) {
    const text = parts.filter((part) => part.type === "text").map((part) => part.text).join("\n");
    messages.push({ role: "user", content: text });
  }
  return ok(undefined);
};

const toolArguments = (input: unknown): Result<string, ProxyError> => {
  const invalid = { kind: "translate", message: "Together tool input must be a JSON object" } as const;
  if (input === undefined) return ok("{}");
  if (!isBlock(input)) return err(invalid);
  try {
    return ok(JSON.stringify(input));
  } catch {
    return err(invalid);
  }
};

const mapAssistantTurn = (
  content: AnthropicMessage["content"],
  replay: TurnReasoning,
  messages: TogetherMessage[],
  warnings: TogetherRequestWarning[],
): Result<void, ProxyError> => {
  if (isString(content)) {
    messages.push({ role: "assistant", content, ...reasoningFields(replay.field, replay.forTextTurn(content)) });
    return ok(undefined);
  }
  const texts: string[] = [];
  const calls: ToolCall[] = [];
  for (const block of content) {
    if (block["type"] === "tool_use") {
      const { id, name, input } = block;
      if (!isString(id) || id === "" || !isString(name) || name === "") {
        return err({ kind: "translate", message: "Together tool call needs an ID and a name" });
      }
      const args = toolArguments(input);
      if (!args.ok) return args;
      calls.push({ id, type: "function", function: { name, arguments: args.value } });
    } else if (block["type"] === "text" && isString(block["text"])) {
      texts.push(block["text"]);
    } else if (block["type"] !== "thinking" && block["type"] !== "redacted_thinking") {
      warnings.push("unsupported_block_dropped");
    }
  }
  const first = calls[0];
  if (first !== undefined) {
    messages.push({
      role: "assistant", content: texts.length > 0 ? texts.join("\n") : null, tool_calls: calls,
      ...reasoningFields(replay.field, replay.forToolTurn(first.id)),
    });
  } else if (texts.length > 0) {
    const text = texts.join("\n");
    messages.push({ role: "assistant", content: text, ...reasoningFields(replay.field, replay.forTextTurn(text)) });
  }
  return ok(undefined);
};

const mapTools = (tools: readonly AnthropicTool[], warnings: TogetherRequestWarning[]): Tool[] => {
  const mapped: Tool[] = [];
  for (const tool of tools) {
    if (tool.input_schema === undefined || (tool["type"] !== undefined && tool["type"] !== "custom")) {
      warnings.push("unsupported_tool_skipped");
      continue;
    }
    mapped.push({ type: "function", function: {
      name: tool.name, parameters: { ...tool.input_schema },
      ...(tool.description !== undefined ? { description: tool.description } : {}),
    } });
  }
  return mapped;
};

const mapToolChoice = (choice: AnthropicRequest["tool_choice"], warnings: TogetherRequestWarning[]): ToolChoice | undefined => {
  if (choice === undefined) return undefined;
  switch (choice["type"]) {
    case "auto": return "auto";
    case "any": return "required";
    case "none": return "none";
    case "tool":
      if (isString(choice["name"]) && choice["name"] !== "") return { type: "function", function: { name: choice["name"] } };
      break;
  }
  warnings.push("unknown_tool_choice");
  return undefined;
};

const mapMessages = (
  request: AnthropicRequest,
  options: TogetherRequestOptions,
  capabilities: TogetherCapabilities,
  listed: ReadonlySet<string>,
  warnings: TogetherRequestWarning[],
): Result<TogetherMessage[], ProxyError> => {
  const messages: TogetherMessage[] = [];
  const writeNotSent = createNotSentWriter((warning) => warnings.push(warning));
  const instructions = buildInstructions(request.system);
  if (instructions) messages.push({ role: "system", content: instructions });
  const { conversationKey, getReasoning } = options;
  const { reasoningReplay, reasoningField } = capabilities;
  const replay: TurnReasoning = {
    field: reasoningField,
    forToolTurn: (id) => reasoningReplay !== "off" && conversationKey !== undefined
      ? getReasoning?.(reasoningKey(conversationKey, id))
      : undefined,
    // Hash the exact text that goes upstream, with no trim. A changed character gives a key with no entry.
    forTextTurn: (text) => reasoningReplay === "every-turn" && conversationKey !== undefined
      ? getReasoning?.(textReasoningKey(conversationKey, sha256Hex(text)))
      : undefined,
  };
  for (const { role, content } of request.messages) {
    if (role === "system") {
      const text = buildInstructions(content);
      if (text) messages.push({ role: "system", content: text });
    } else if (role === "assistant" || role === "user") {
      const mapped = role === "assistant"
        ? mapAssistantTurn(content, replay, messages, warnings)
        : mapUserTurn(content, capabilities.images, listed, messages, warnings, writeNotSent);
      if (!mapped.ok) return mapped;
    } else {
      return err({ kind: "translate", message: "Together request has an unsupported message role" });
    }
  }
  return ok(messages);
};

/** Map parsed Anthropic input with the canonical model ID and user config cap. */
export const translateTogetherRequest = (
  request: AnthropicRequest,
  options: TogetherRequestOptions,
): Result<TogetherRequestOutcome, ProxyError> => {
  const { model, outputCap = TOGETHER_DEFAULT_OUTPUT_CAP, capabilities = TOGETHER_DEFAULT_CAPABILITIES } = options;
  const warnings: TogetherRequestWarning[] = [];
  const { offered, listed } = readToolSearch(request.tools ?? [], request.messages);
  const messages = mapMessages(request, options, capabilities, listed, warnings);
  if (!messages.ok) return messages;
  const tools = mapTools(offered, warnings);
  const toolChoice = mapToolChoice(request.tool_choice, warnings);
  if (Object.hasOwn(request, "thinking")) warnings.push("thinking_dropped");

  const requested = request.max_tokens ?? outputCap;
  const applied = Math.min(requested, outputCap, capabilities.maxOutputTokens ?? outputCap);
  const temperature = finiteNumber(request["temperature"]);
  const topP = finiteNumber(request["top_p"]);
  const stop = request["stop_sequences"];
  return ok({
    body: {
      // Both client modes use the same upstream stream. The runner folds it for a JSON reply.
      model, messages: messages.value, max_tokens: applied, stream: true, stream_options: { include_usage: true },
      ...(tools.length > 0 ? { tools } : {}),
      ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(topP !== undefined ? { top_p: topP } : {}),
      ...(Array.isArray(stop) && stop.every(isString) ? { stop: [...stop] } : {}),
    },
    warnings,
    ...(applied < requested ? { clamp: { requested, applied } } : {}),
  });
};
