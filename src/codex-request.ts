import { type Result, ok, err } from "./result.js";
import type { ProxyError } from "./errors.js";
import type { ReasoningCache } from "./reasoning-cache.js";
import type { AnthropicRequest, AnthropicMessage, AnthropicTool } from "./anthropic-wire-types.js";
import {
  buildInstructions, createNotSentWriter, readBase64Picture, textOfBlocks, TOOL_ERROR_MARKER, toolResultText, type NotSentWriter,
} from "./anthropic-parse.js";
import { MODEL_REGISTRY, reasoningEffortsForModel } from "./models.js";
import { object } from "./plain-object.js";
import { readToolSearch, toolReferenceName, toolReferenceText } from "./tool-search.js";

/**
 * Warnings are closed codes (never request content) so they can be logged
 * without violating the redaction policy.
 */
export type TranslateWarning =
  | "image_dropped"
  | "unsupported_block_dropped"
  | "unsupported_tool_skipped"
  | "reasoning_cache_miss"
  | "unknown_tool_choice"
  | "unsupported_effort_dropped";

export interface TranslateOutcome {
  readonly body: Record<string, unknown>;
  readonly stream: boolean;
  readonly warnings: readonly TranslateWarning[];
  readonly effort?: string;
  /** Derived conversation key (v7-shaped UUID) used for prompt_cache_key and session_id. */
  readonly conversationKey?: string;
}

type Block = Record<string, unknown>;
type InputText = { readonly type: "input_text"; readonly text: string };
type InputPart = InputText | { readonly type: "input_image"; readonly image_url: string; readonly detail: "high" };
type OutputText = { readonly type: "output_text"; readonly text: string };

const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const inputText = (text: string): InputText => ({ type: "input_text", text });
const outputText = (text: string): OutputText => ({ type: "output_text", text });

const MAX_IMAGE_URL_CHARS = 20_971_520;
const DATA_URL_OVERHEAD = "data:;base64,".length;
const HIGH_DETAIL_IMAGE_TOKENS = 3_000;

const hasImageStart = (mediaType: string, data: string): boolean => {
  // Sixteen base64 characters hold at most twelve bytes. Do not decode the rest.
  const head = Buffer.from(data.slice(0, 16), "base64");
  switch (mediaType) {
    case "image/png": return head.toString("hex", 0, 8) === "89504e470d0a1a0a";
    case "image/jpeg": return head.toString("hex", 0, 3) === "ffd8ff";
    case "image/gif": {
      const version = head.toString("latin1", 0, 6);
      return version === "GIF87a" || version === "GIF89a";
    }
    case "image/webp": return head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP";
    default: return false;
  }
};

const notSentPart = (writeNotSent: NotSentWriter, reason: Parameters<NotSentWriter>[0]): Result<InputText, ProxyError> => {
  const text = writeNotSent(reason);
  return text.ok ? ok(inputText(text.value)) : text;
};

const toInputPart = (block: Block | undefined, writeNotSent: NotSentWriter): Result<InputPart, ProxyError> => {
  if (block?.["type"] === "text") return ok(inputText(asString(block["text"]) ?? ""));
  if (block?.["type"] !== "image") return notSentPart(writeNotSent, "unsupported");

  const source = object(block["source"]);
  const mediaTypeLength = asString(source?.["media_type"])?.length ?? 0;
  const picture = readBase64Picture(source, MAX_IMAGE_URL_CHARS - DATA_URL_OVERHEAD - mediaTypeLength);
  if (!picture.ok) return notSentPart(writeNotSent, picture.error);
  const { mediaType, data } = picture.value;
  if (data.length % 4 !== 0 || !hasImageStart(mediaType, data)) return notSentPart(writeNotSent, "data");
  return ok({ type: "input_image", image_url: `data:${mediaType};base64,${data}`, detail: "high" });
};

const translateToolResult = (block: Block, builder: InputBuilder): Result<string | InputPart[], ProxyError> => {
  const { content, is_error: isError } = block;
  if (!Array.isArray(content)) return ok(toolResultText(asString(content) ?? "", isError));

  const parts: InputPart[] = [];
  for (const entry of content) {
    if (entry === null || typeof entry !== "object") continue;
    const found = toolReferenceName(entry);
    if (found !== undefined) {
      parts.push(inputText(toolReferenceText(found, builder.listed)));
    } else {
      const part = toInputPart(object(entry), builder.writeNotSent);
      if (!part.ok) return part;
      parts.push(part.value);
    }
  }
  if (parts.every((part) => part.type === "input_text")) {
    return ok(toolResultText(parts.map((part) => part.text).join("\n"), isError));
  }
  if (isError === true) parts.unshift(inputText(TOOL_ERROR_MARKER));
  return ok(parts);
};

interface InputBuilder {
  readonly items: Record<string, unknown>[];
  readonly warnings: TranslateWarning[];
  readonly injectedReasoningIds: Set<string>;
  /** The names in the tool list of the client. */
  readonly listed: ReadonlySet<string>;
  readonly writeNotSent: NotSentWriter;
}

const pushMessageItem = (builder: InputBuilder, role: "user" | "assistant", content: readonly (InputPart | OutputText)[]): void => {
  if (content.length > 0) builder.items.push({ type: "message", role, content });
};

const translateUserMessage = (builder: InputBuilder, message: AnthropicMessage): Result<void, ProxyError> => {
  if (typeof message.content === "string") {
    pushMessageItem(builder, "user", [inputText(message.content)]);
    return ok(undefined);
  }
  let pending: InputPart[] = [];
  for (const block of message.content) {
    if (block["type"] === "tool_result") {
      pushMessageItem(builder, "user", pending);
      pending = [];
      const output = translateToolResult(block, builder);
      if (!output.ok) return output;
      builder.items.push({ type: "function_call_output", call_id: asString(block["tool_use_id"]) ?? "", output: output.value });
    } else {
      const part = toInputPart(block, builder.writeNotSent);
      if (!part.ok) return part;
      pending.push(part.value);
    }
  }
  pushMessageItem(builder, "user", pending);
  return ok(undefined);
};

const injectReasoningItems = (builder: InputBuilder, cache: ReasoningCache, callId: string): void => {
  const items = cache.get(callId);
  if (items === undefined) {
    // Degraded, not broken: the model loses its prior chain-of-thought but the
    // conversation still round-trips.
    builder.warnings.push("reasoning_cache_miss");
    return;
  }
  for (const item of items) {
    const id = typeof item === "object" && item !== null ? asString((item as Block)["id"]) : undefined;
    if (id !== undefined) {
      if (builder.injectedReasoningIds.has(id)) continue;
      builder.injectedReasoningIds.add(id);
    }
    builder.items.push(item as Record<string, unknown>);
  }
};

/**
 * Claude Code's subagent harness sends system prompts as a `system`-role entry
 * inside messages[] (verified live). The Responses API models these as
 * developer-role input messages.
 */
const translateSystemMessage = (builder: InputBuilder, message: AnthropicMessage): void => {
  const text =
    typeof message.content === "string" ? message.content : textOfBlocks(message.content as readonly Block[]);
  if (text === "") return;
  builder.items.push({
    type: "message",
    role: "developer",
    content: [{ type: "input_text", text }],
  });
};

const translateAssistantMessage = (builder: InputBuilder, cache: ReasoningCache, message: AnthropicMessage): void => {
  if (typeof message.content === "string") {
    pushMessageItem(builder, "assistant", [outputText(message.content)]);
    return;
  }
  let pending: OutputText[] = [];
  for (const block of message.content) {
    switch (block["type"]) {
      case "text":
        pending.push(outputText(asString(block["text"]) ?? ""));
        break;
      case "tool_use": {
        pushMessageItem(builder, "assistant", pending);
        pending = [];
        const callId = asString(block["id"]) ?? "";
        injectReasoningItems(builder, cache, callId);
        builder.items.push({
          type: "function_call",
          call_id: callId,
          name: asString(block["name"]) ?? "",
          arguments: JSON.stringify(block["input"] ?? {}),
        });
        break;
      }
      case "thinking":
      case "redacted_thinking":
        // Reasoning round-trips through the server-side cache, never through
        // Anthropic thinking blocks.
        break;
      default:
        builder.warnings.push("unsupported_block_dropped");
        break;
    }
  }
  pushMessageItem(builder, "assistant", pending);
};

const translateTools = (
  tools: readonly AnthropicTool[],
  warnings: TranslateWarning[],
): Record<string, unknown>[] | undefined => {
  const translated: Record<string, unknown>[] = [];
  for (const tool of tools) {
    if (tool.input_schema === undefined) {
      // Server-side tools (web_search etc.) have no client-side schema and
      // cannot be expressed as Responses function tools.
      warnings.push("unsupported_tool_skipped");
      continue;
    }
    translated.push({
      type: "function",
      name: tool.name,
      description: tool.description ?? "",
      parameters: stripCacheControl(tool.input_schema),
      strict: false,
    });
  }
  return translated.length > 0 ? translated : undefined;
};

const translateToolChoice = (
  toolChoice: Record<string, unknown> | undefined,
  warnings: TranslateWarning[],
): unknown => {
  if (toolChoice === undefined) return undefined;
  switch (toolChoice["type"]) {
    case "auto":
      return "auto";
    case "any":
      return "required";
    case "none":
      return "none";
    case "tool":
      return { type: "function", name: asString(toolChoice["name"]) ?? "" };
    default:
      warnings.push("unknown_tool_choice");
      return undefined;
  }
};

const stripCacheControl = (value: Record<string, unknown>): Record<string, unknown> => {
  const { cache_control: _dropped, ...rest } = value;
  return rest;
};

/**
 * Map Claude Code's `output_config.effort` onto Responses `reasoning.effort`.
 *
 * The accepted vocabulary lives in models.ts and is read through a TOTAL accessor,
 * so this is one positive membership test against one authority.
 *
 * @param model MUST be the CANONICAL registry id, never an alias or family name.
 *              An alias falls back to the default set and would silently WIDEN
 *              validation for a model that declares a narrower one.
 *              `handleMessages` in codex-handler.ts substitutes the canonical id into
 *              the request before translateRequest reads it — that is what guarantees
 *              this precondition holds here. (applies ADR-007)
 */
const translateEffort = (
  model: string,
  outputConfig: AnthropicRequest["output_config"],
  warnings: TranslateWarning[],
): string | undefined => {
  const effort = outputConfig?.effort;
  if (effort === undefined) return undefined;
  if (!reasoningEffortsForModel(MODEL_REGISTRY, model).includes(effort)) {
    // Effort is a hint: an unrecognized value degrades to the backend default
    // instead of failing the whole request with an upstream 400. (avoids PF-004)
    warnings.push("unsupported_effort_dropped");
    return undefined;
  }
  return effort;
};

export const translateRequest = (
  request: AnthropicRequest,
  cache: ReasoningCache,
  conversationKey?: string,
): Result<TranslateOutcome, ProxyError> => {
  const { offered, listed } = readToolSearch(request.tools ?? [], request.messages);
  const warnings: TranslateWarning[] = [];
  const writeNotSent = createNotSentWriter((warning) => warnings.push(warning));
  const builder: InputBuilder = { items: [], warnings, injectedReasoningIds: new Set(), listed, writeNotSent };

  for (const message of request.messages) {
    if (message.role === "user") {
      const translated = translateUserMessage(builder, message);
      if (!translated.ok) return translated;
    } else if (message.role === "assistant") {
      translateAssistantMessage(builder, cache, message);
    } else if (message.role === "system") {
      translateSystemMessage(builder, message);
    } else {
      return err({ kind: "translate", message: `unsupported message role: ${message.role}` });
    }
  }

  const instructions = buildInstructions(request.system);
  const tools = translateTools(offered, builder.warnings);
  const toolChoice = translateToolChoice(request.tool_choice, builder.warnings);
  const effort = translateEffort(request.model, request.output_config, builder.warnings);

  const body: Record<string, unknown> = {
    model: request.model,
    input: builder.items,
    stream: true,
    store: false,
    include: ["reasoning.encrypted_content"],
    parallel_tool_calls: true,
    ...(instructions !== undefined ? { instructions } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
    ...(effort !== undefined ? { reasoning: { effort } } : {}),
    // max_tokens is intentionally not mapped: the Codex backend rejects
    // max_output_tokens with 400 "Unsupported parameter" (verified live). [avoids PF-002]
    ...(conversationKey !== undefined ? { prompt_cache_key: conversationKey } : {}),
  };

  return ok({
    body,
    stream: request.stream === true,
    warnings: builder.warnings,
    ...(effort !== undefined ? { effort } : {}),
    ...(conversationKey !== undefined ? { conversationKey } : {}),
  });
};

/** Estimate one token per four bytes in a Buffer or four code units in a string. */
export const estimateTokens = (rawBody: Buffer | string): number => Math.ceil(rawBody.length / 4);

/** Count each picture at high detail, even if the relay cannot send it. Exclude base64 data in pictures and documents. */
export const estimateCodexTokens = (rawBody: Buffer, parsedBody: unknown): number => {
  const messages = object(parsedBody)?.["messages"];
  if (!Array.isArray(messages)) return estimateTokens(rawBody);

  let base64Chars = 0;
  let pictureTokens = 0;
  const countBlock = (block: Block | undefined): void => {
    const type = block?.["type"];
    if (type !== "image" && type !== "document") return;
    if (type === "image") pictureTokens += HIGH_DETAIL_IMAGE_TOKENS;
    const source = object(block?.["source"]);
    if (source?.["type"] === "base64" && typeof source["data"] === "string") {
      base64Chars += source["data"].length;
    }
  };

  // The relay caps the body size. Visit only message blocks and their tool results.
  for (const message of messages) {
    const content = object(message)?.["content"];
    if (!Array.isArray(content)) continue;
    for (const entry of content) {
      const block = object(entry);
      if (block?.["type"] === "tool_result" && Array.isArray(block["content"])) {
        for (const result of block["content"]) countBlock(object(result));
      } else {
        countBlock(block);
      }
    }
  }
  return Math.ceil(Math.max(0, rawBody.length - base64Chars) / 4) + pictureTokens;
};
