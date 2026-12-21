import { Buffer } from "node:buffer";
import { hash } from "node:crypto";
import { TextDecoder } from "node:util";
import { z } from "zod";
import { buildInstructions, textOfBlocks, toolResultText } from "./anthropic-parse.js";
import { estimateTokens } from "./codex-request.js";
import { MAX_CONTENT_BLOCKS } from "./codex-response.js";
import { deriveConversationKey } from "./conversation-key.js";
import type { OllamaErrorCode } from "./ollama-errors.js";
import { isOllamaCloudName, ollamaModelRoutability, parseOllamaModelId } from "./ollama-models.js";
import type { OllamaExplicitRunner, OllamaModelEvidence } from "./ollama-models.js";
import type { createOllamaThinkingCache, OllamaThinkingScope } from "./ollama-stream.js";
import { object, ownValue, type ObjectValue } from "./plain-object.js";
import type { OllamaFieldDropCode } from "./provider-events.js";
import { err, ok, type Result } from "./result.js";

const QUALIFIER = "ollama:";
const KEEP_ALIVE = "15m";
const TOOL_ARGUMENT_BYTES = 1024 * 1024;
const RESULT_IMAGE = "[Image omitted]";
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const toolName = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const toolId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const jsonObject = z.custom<ObjectValue>((value) => object(value) !== undefined);
const blockList = z.custom<unknown[]>((value) => Array.isArray(value) && value.length <= MAX_CONTENT_BLOCKS);
const list = z.custom<unknown[]>(Array.isArray);
const content = z.union([z.string(), blockList]);
const optionalValue = z.unknown().optional();
const requestShape = z.strictObject({
  model: z.unknown(), messages: list, max_tokens: z.int().nonnegative().optional(), stream: z.boolean().optional(),
  temperature: z.number().optional(), top_p: z.number().optional(), top_k: z.number().optional(),
  stop_sequences: z.array(z.string()).optional(), system: optionalValue, tools: list.optional(),
  tool_choice: optionalValue, metadata: optionalValue, cache_control: optionalValue, thinking: optionalValue,
  output_config: optionalValue, context_management: optionalValue,
});
const messageShape = z.object({ role: z.enum(["user", "assistant"]), content });
const toolShape = z.strictObject({
  type: z.literal("custom").optional(), name: toolName, description: z.string().optional(), input_schema: jsonObject,
  cache_control: optionalValue, defer_loading: z.boolean().optional(), strict: z.boolean().optional(),
});
const choiceShape = z.strictObject({
  type: z.enum(["auto", "any", "tool", "none"]), name: toolName.optional(), disable_parallel_tool_use: z.boolean().optional(),
});
const thinkingShape = z.strictObject({ type: z.enum(["enabled", "adaptive", "disabled"]), budget_tokens: optionalValue });
const outputShape = z.strictObject({ effort: optionalValue });
const textBlock = z.object({ type: z.literal("text"), text: z.string() });
const imageSource = z.object({ type: z.literal("base64"), media_type: z.enum(["image/jpeg", "image/png", "image/gif", "image/webp"]),
  data: z.string() });
const callShape = z.object({ id: toolId, name: toolName, input: jsonObject });
const resultShape = z.object({ tool_use_id: toolId, content, is_error: z.boolean().optional() });

type DropEvent = OllamaFieldDropCode | "unsupported_effort_dropped";
type RequestFailure = Extract<OllamaErrorCode, "invalid_id" | "cloud_refused" | "request_invalid" | "content_unsupported" |
  "tool_unsupported" | "field_unsupported" | "forced_tool_choice" | "image_url">;
type ChatFailure = Extract<OllamaErrorCode, "cloud_refused" | "model_unverified" | "model_unsupported" |
  "content_unsupported" | "prompt_too_long">;

interface NativeTool {
  readonly type: "function";
  readonly function: { readonly name: string; readonly description?: string; readonly parameters: Readonly<ObjectValue> };
}
interface NativeCall {
  readonly id: string;
  readonly function: { readonly name: string; readonly arguments: Readonly<ObjectValue> };
}
type NativeMessage =
  | { readonly role: "system"; readonly content: string }
  | { readonly role: "user"; readonly content: string; readonly images?: readonly string[] }
  | { readonly role: "assistant"; readonly content: string; readonly tool_calls?: readonly NativeCall[]; readonly thinking?: string }
  | { readonly role: "tool"; readonly content: string; readonly tool_name: string; readonly tool_call_id: string };
interface SamplingOptions {
  readonly temperature?: number;
  readonly top_p?: number;
  readonly top_k?: number;
  readonly stop?: readonly string[];
}
interface PreparedRequest {
  readonly canonicalName: string;
  readonly conversationKey: string | undefined;
  readonly mode: "stream" | "aggregate";
  readonly events: readonly DropEvent[];
  readonly inputTokens: number;
  readonly maxTokens: number | undefined;
  readonly wantsThinking: boolean;
  readonly messages: readonly NativeMessage[];
  readonly tools: readonly NativeTool[];
  readonly options: SamplingOptions;
}
interface NativeChat {
  readonly model: string;
  readonly runner: OllamaExplicitRunner;
  readonly stream: true;
  readonly keep_alive: typeof KEEP_ALIVE;
  readonly truncate: false;
  readonly shift: false;
  readonly options: SamplingOptions & { readonly num_ctx: number; readonly num_predict: number };
  readonly messages: readonly NativeMessage[];
  readonly tools?: readonly NativeTool[];
  readonly think?: boolean;
}
type Capabilities = { readonly vision: boolean; readonly thinking: boolean };
type ReplayReader = Pick<ReturnType<typeof createOllamaThinkingCache>, "get">;

const invalid = () => err("request_invalid" as const);
const unsupported = () => err("content_unsupported" as const);
const fieldUnsupported = () => err("field_unsupported" as const);
const hasExtraKeys = (value: ObjectValue, fields: object): boolean => Object.keys(value).some((key) => !Object.hasOwn(fields, key));

// JSON.parse supplies detached data, but accepts numbers that overflow to Infinity.
// Do not let JSON.stringify turn one of those into null. Refuse data too deep to send.
function fitsJson(value: ObjectValue, byteLimit: number): boolean {
  try {
    let finite = true;
    const json = JSON.stringify(value, (_key: string, item: unknown) => {
      if (typeof item === "number" && !Number.isFinite(item)) finite = false;
      return item;
    });
    return finite && Buffer.byteLength(json) <= byteLimit;
  } catch {
    return false;
  }
}

function parseTools(values: readonly unknown[], byteLimit: number): Result<NativeTool[], RequestFailure> {
  const tools: NativeTool[] = [];
  for (const value of values) {
    const row = object(value);
    if (row === undefined) return invalid();
    const type = ownValue(row, "type");
    if ((type !== undefined && type !== "custom") || ownValue(row, "defer_loading") === true) return err("tool_unsupported");
    if (hasExtraKeys(row, toolShape.shape) || ownValue(row, "strict") === true) return fieldUnsupported();
    const parsed = toolShape.safeParse(row);
    if (!parsed.success) return invalid();
    const { name, description, input_schema: parameters } = parsed.data;
    if (!fitsJson(parameters, byteLimit)) return invalid();
    tools.push({ type: "function", function: { name, parameters, ...(description === undefined ? {} : { description }) } });
  }
  return ok(tools);
}

function parseChoice(value: unknown): Result<boolean, RequestFailure> {
  if (value === undefined) return ok(false);
  const row = object(value);
  if (row === undefined) return invalid();
  if (hasExtraKeys(row, choiceShape.shape) || ownValue(row, "disable_parallel_tool_use") === true) return fieldUnsupported();
  const type = ownValue(row, "type");
  if (type !== "auto" && type !== "none" && type !== "any" && type !== "tool") return fieldUnsupported();
  if (type === "any" || type === "tool") return err("forced_tool_choice");
  return choiceShape.safeParse(row).success ? ok(type === "none") : invalid();
}

function parseRequestHints(row: z.infer<typeof requestShape>): Result<{
  readonly events: DropEvent[]; readonly wantsThinking: boolean; readonly noTools: boolean;
}, RequestFailure> {
  const choice = parseChoice(row.tool_choice);
  if (!choice.ok) return choice;
  const events: DropEvent[] = choice.value ? ["tool_choice_none"] : [];
  let wantsThinking = false;
  if (row.thinking !== undefined) {
    const thinking = object(row.thinking);
    if (thinking === undefined || hasExtraKeys(thinking, thinkingShape.shape)) return fieldUnsupported();
    const parsed = thinkingShape.safeParse(thinking);
    if (!parsed.success) return fieldUnsupported();
    wantsThinking = parsed.data.type !== "disabled";
    if (Object.hasOwn(thinking, "budget_tokens")) events.push("budget_tokens");
  }
  if (row.output_config !== undefined) {
    const output = object(row.output_config);
    if (output === undefined || hasExtraKeys(output, outputShape.shape)) return fieldUnsupported();
    if (Object.hasOwn(output, "effort")) events.push("unsupported_effort_dropped");
  }
  if (row.context_management !== undefined) events.push("context_management");
  return ok({ events, wantsThinking, noTools: choice.value });
}

function parseTextBlock(value: unknown): Result<z.infer<typeof textBlock>, RequestFailure> {
  const row = object(value);
  if (row === undefined) return invalid();
  if (ownValue(row, "type") !== "text") return unsupported();
  const parsed = textBlock.safeParse(row);
  return parsed.success ? ok(parsed.data) : invalid();
}

function parseSystem(value: unknown): Result<string | undefined, RequestFailure> {
  if (value === undefined || typeof value === "string") return ok(buildInstructions(value));
  const parsed = blockList.safeParse(value);
  if (!parsed.success) return invalid();
  const blocks: z.infer<typeof textBlock>[] = [];
  for (const block of parsed.data) {
    const text = parseTextBlock(block);
    if (!text.ok) return text;
    blocks.push(text.value);
  }
  return ok(buildInstructions(blocks));
}

function parseImage(source: unknown): Result<string, RequestFailure> {
  if (ownValue(object(source), "type") === "url") return err("image_url");
  const parsed = imageSource.safeParse(source);
  if (!parsed.success) return invalid();
  const data = parsed.data.data;
  if (data.length % 4 !== 0 || !BASE64.test(data) || Buffer.from(data, "base64").toString("base64") !== data) return invalid();
  return ok(data);
}

function resultContent(value: z.infer<typeof content>): Result<string, RequestFailure> {
  if (typeof value === "string") return ok(value);
  const blocks: z.infer<typeof textBlock>[] = [];
  for (const item of value) {
    if (ownValue(object(item), "type") === "image") {
      blocks.push({ type: "text", text: RESULT_IMAGE });
    } else {
      const text = parseTextBlock(item);
      if (!text.ok) return text;
      blocks.push(text.value);
    }
  }
  return ok(textOfBlocks(blocks));
}

function parseResult(block: ObjectValue, pending: Map<string, string>): Result<NativeMessage, RequestFailure> {
  const parsed = resultShape.safeParse(block);
  if (!parsed.success) return invalid();
  const { tool_use_id: id, content, is_error } = parsed.data;
  const name = pending.get(id);
  if (name === undefined) return invalid();
  const text = resultContent(content);
  if (!text.ok) return text;
  pending.delete(id);
  return ok({ role: "tool", tool_name: name, tool_call_id: id, content: toolResultText(text.value, is_error) });
}

interface History {
  readonly seen: Set<string>;
  readonly pending: Map<string, string>;
  readonly messages: NativeMessage[];
}

function mapTurn({ role, content }: z.infer<typeof messageShape>, history: History): Result<void, RequestFailure> {
  if (role === "assistant" && history.pending.size > 0) return invalid();
  if (typeof content === "string") {
    if (history.pending.size > 0) return invalid();
    history.messages.push({ role, content });
    return ok(undefined);
  }
  const text: z.infer<typeof textBlock>[] = [];
  const images: string[] = [];
  const calls: NativeCall[] = [];
  for (const value of content) {
    const block = object(value);
    if (block === undefined) return invalid();
    switch (ownValue(block, "type")) {
      case "text": {
        const parsed = parseTextBlock(block);
        if (!parsed.ok) return parsed;
        text.push(parsed.value);
        break;
      }
      case "image": {
        if (role !== "user") return unsupported();
        const image = parseImage(ownValue(block, "source"));
        if (!image.ok) return image;
        images.push(image.value);
        break;
      }
      case "tool_use": {
        if (role !== "assistant") return invalid();
        const parsed = callShape.safeParse(block);
        if (!parsed.success) return invalid();
        const { id, name, input } = parsed.data;
        if (history.seen.has(id) || !fitsJson(input, TOOL_ARGUMENT_BYTES)) return invalid();
        history.seen.add(id);
        history.pending.set(id, name);
        calls.push({ id, function: { name, arguments: input } });
        break;
      }
      case "tool_result": {
        if (role !== "user") return invalid();
        if (text.length > 0 || images.length > 0) return unsupported();
        const result = parseResult(block, history.pending);
        if (!result.ok) return result;
        history.messages.push(result.value);
        break;
      }
      case "thinking":
      case "redacted_thinking":
        break;
      default:
        return unsupported();
    }
  }
  const joined = textOfBlocks(text);
  if (role === "assistant" && (calls.length > 0 || text.length > 0)) {
    history.messages.push({ role, content: joined, ...(calls.length > 0 ? { tool_calls: calls } : {}) });
  }
  if (role === "user") {
    if (history.pending.size > 0) return invalid();
    if (text.length > 0 || images.length > 0) {
      history.messages.push({ role, content: joined, ...(images.length > 0 ? { images } : {}) });
    }
  }
  return ok(undefined);
}

function parseHistory(values: readonly unknown[], system: string | undefined): Result<NativeMessage[], RequestFailure> {
  const messages: NativeMessage[] = system === undefined ? [] : [{ role: "system", content: system }];
  const history: History = { messages, seen: new Set(), pending: new Map() };
  for (const value of values) {
    const turn = messageShape.safeParse(value);
    if (!turn.success) return invalid();
    const mapped = mapTurn(turn.data, history);
    if (!mapped.ok) return mapped;
  }
  if (history.pending.size > 0 || messages.every((message) => message.role === "system")) return invalid();
  return ok(messages);
}

// The shared key caps each component. Hash the whole first turn and system text
// first, so that two long conversations which differ after that cap stay apart.
function replayConversationKey(model: string, system: string | undefined, messages: readonly NativeMessage[]): string | undefined {
  const firstUser = messages.find((message) => message.role === "user");
  if (firstUser === undefined) return undefined;
  return deriveConversationKey({
    model, system: system === undefined ? undefined : hash("sha256", system),
    messages: [{ role: "user", content: hash("sha256", JSON.stringify(firstUser)) }],
  });
}

/** Stage 1. Run before start, connect, or discovery. No provider data is necessary. */
export function parseOllamaRequest(body: Buffer, bodyWindow: number): Result<PreparedRequest, RequestFailure> {
  if (!Number.isSafeInteger(bodyWindow) || bodyWindow <= 0 || body.length > bodyWindow) return invalid();
  let value: unknown;
  try { value = JSON.parse(UTF8.decode(body)); } catch { return invalid(); }
  const row = object(value);
  if (row === undefined) return invalid();
  if (hasExtraKeys(row, requestShape.shape)) return fieldUnsupported();
  const model = ownValue(row, "model");
  if (typeof model !== "string" || !model.startsWith(QUALIFIER)) return err("invalid_id");
  const name = parseOllamaModelId(model.slice(QUALIFIER.length));
  if (!name.ok) return name;
  if (isOllamaCloudName(name.value)) return err("cloud_refused");
  const request = requestShape.safeParse(row);
  if (!request.success) return invalid();
  const hints = parseRequestHints(request.data);
  if (!hints.ok) return hints;
  const tools = parseTools(request.data.tools ?? [], bodyWindow);
  if (!tools.ok) return tools;
  const system = parseSystem(request.data.system);
  if (!system.ok) return system;
  const messages = parseHistory(request.data.messages, system.value);
  if (!messages.ok) return messages;
  const { stream, max_tokens, temperature, top_p, top_k, stop_sequences } = request.data;
  return ok({
    canonicalName: name.value, conversationKey: replayConversationKey(name.value, system.value, messages.value),
    mode: stream === true ? "stream" : "aggregate",
    inputTokens: estimateTokens(body), maxTokens: max_tokens, wantsThinking: hints.value.wantsThinking,
    events: hints.value.events, messages: messages.value, tools: hints.value.noTools ? [] : tools.value,
    options: { ...(temperature === undefined ? {} : { temperature }), ...(top_p === undefined ? {} : { top_p }),
      ...(top_k === undefined ? {} : { top_k }), ...(stop_sequences === undefined ? {} : { stop: stop_sequences }) },
  });
}

function checkedContext(request: PreparedRequest, model: OllamaModelEvidence): Result<{
  readonly numCtx: number; readonly runner: OllamaExplicitRunner;
}, ChatFailure> {
  if (request.canonicalName !== model.key.canonicalName) return err("model_unverified");
  const routable = ollamaModelRoutability(model);
  if (!routable.ok) {
    switch (routable.error) {
      case "cloud_refused": return err("cloud_refused");
      case "context_too_short":
      case "no_tools": return err("model_unsupported");
      case "invalid_id":
      case "context_unverified":
      case "runner_unproven":
      case "model_unverified": return err("model_unverified");
    }
  }
  if (model.runner === undefined) return err("model_unverified");
  return request.inputTokens >= routable.value.numCtx ? err("prompt_too_long") : ok({ numCtx: routable.value.numCtx, runner: model.runner });
}

/** Use checked discovery evidence for a no-connect overflow check, when available. */
export function checkOllamaPrompt(request: PreparedRequest, model: OllamaModelEvidence): Result<void, ChatFailure> {
  const context = checkedContext(request, model);
  return context.ok ? ok(undefined) : context;
}

/** Stage 2. Use the send-time evidence and capabilities from the proven show read. */
export function buildOllamaChat(
  request: PreparedRequest, model: OllamaModelEvidence, capabilities: Capabilities, cache?: ReplayReader,
): Result<{ readonly body: NativeChat; readonly replayScope: OllamaThinkingScope | undefined }, ChatFailure> {
  // Every runner needs this check. On MLX, num_ctx does not limit the prompt.
  const context = checkedContext(request, model);
  if (!context.ok) return context;
  const { numCtx, runner } = context.value;
  const think = capabilities.thinking ? request.wantsThinking : undefined;
  const replayScope = think === true && request.conversationKey !== undefined ? {
    conversationKey: request.conversationKey, canonicalName: request.canonicalName, digest: model.key.digest,
  } : undefined;
  const messages: NativeMessage[] = [];
  let remaining = numCtx - request.inputTokens;
  for (const message of request.messages) {
    if (message.role === "user" && message.images !== undefined && !capabilities.vision) return unsupported();
    const id = message.role === "assistant" ? message.tool_calls?.[0]?.id : undefined;
    const thinking = id !== undefined && replayScope !== undefined ? cache?.get(replayScope, id)?.[0]?.thinking : undefined;
    if (message.role === "assistant" && thinking !== undefined) {
      remaining -= estimateTokens(Buffer.from(thinking, "utf8"));
      if (remaining <= 0) return err("prompt_too_long");
      messages.push({ ...message, thinking });
    } else {
      messages.push(message);
    }
  }
  return ok({ replayScope, body: {
    model: request.canonicalName, runner, stream: true, keep_alive: KEEP_ALIVE, truncate: false, shift: false,
    options: { num_ctx: numCtx, num_predict: Math.max(1, Math.min(request.maxTokens ?? remaining, remaining)), ...request.options },
    messages, ...(request.tools.length === 0 ? {} : { tools: request.tools }), ...(think === undefined ? {} : { think }),
  } });
}
