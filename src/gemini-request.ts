import { z } from "zod";
import { buildInstructions } from "./anthropic-parse.js";
import { AnthropicRequestSchema, type AnthropicMessage, type AnthropicRequest, type AnthropicTool } from "./anthropic-wire-types.js";
import type { GeminiErrorCode } from "./gemini-errors.js";
import { isPlainObject } from "./plain-object.js";
import type { ReasoningCache } from "./reasoning-cache.js";
import { err, ok, type Result } from "./result.js";

// Body userAgent and thinkingConfig.thinkingLevel: the capture hides the values.
// requestId and request.sessionId: the capture hides the formats.
// request.labels: agy telemetry values are not available to this route.
// toolConfig and thinkingConfig.thinkingBudget: absent in the capture.
// Claude thinking.budget_tokens has no mapping; the model ID selects the level.
const MAX_DEPTH = 128;

const TOOL_ID_PREFIX = "toolu_subswitch_gemini_";

/** Keep the signature on the server. The client ID records only whether it is required. */
export const geminiClientToolId = (callId: string, requiresSignature: boolean): string =>
  `${TOOL_ID_PREFIX}${requiresSignature ? "s" : "u"}_${Buffer.from(callId).toString("base64url")}`;

/** Both codecs use the original Gemini call ID, not the ID sent to Claude Code. */
export const geminiSignatureKey = (conversationKey: string, callId: string): string =>
  JSON.stringify([conversationKey, callId]);

/** Store one such entry per signed call in a dedicated, strictly bounded ReasoningCache. */
export type GeminiSignatureEntry = readonly [signature: string];

export interface GeminiRequestOptions {
  readonly conversationKey?: string;
  readonly signatures: Pick<ReasoningCache, "get">;
}

export type GeminiRequestError = Extract<GeminiErrorCode, "signature_missing" | "image_unsupported" | "invalid_request">;
type RequestResult<T> = Result<T, GeminiRequestError>;
type Role = "user" | "model";
type Block = Readonly<Record<string, unknown>>;
type Text = { readonly text: string };
type Call = { readonly id: string; readonly name: string; readonly args: Block };
type CallPart = { readonly functionCall: Call; readonly thoughtSignature?: string };
type Part = Text | CallPart
  | { readonly functionResponse: { readonly id: string; readonly name: string; readonly response: { readonly output: string } } };
type Content = { readonly role: Role; readonly parts: readonly Part[] };

interface ToolSchema {
  readonly type?: string;
  readonly description?: string;
  readonly required?: readonly string[];
  readonly properties?: Readonly<Record<string, ToolSchema>>;
  readonly items?: ToolSchema;
  readonly enum?: readonly unknown[];
}
interface ToolDeclaration {
  readonly name: string;
  readonly description?: string;
  readonly parameters?: ToolSchema;
}

/** The handler adds the project from bootstrap before it sends this frame. */
export interface GeminiRequestFrame {
  readonly model: string;
  readonly requestType: "agent";
  readonly request: {
    readonly contents: readonly Content[];
    readonly systemInstruction?: { readonly role: "user"; readonly parts: readonly Text[] };
    readonly tools?: readonly [{ readonly functionDeclarations: readonly ToolDeclaration[] }];
    readonly generationConfig: {
      readonly maxOutputTokens?: number;
      readonly thinkingConfig: { readonly includeThoughts: true };
    };
  };
}

const invalid = err("invalid_request" as const);

// Ingress limits bytes. Bound nesting too, before the conversation key or the wire body needs a JSON serializer.
const withinDepth = (value: unknown, remaining: number): boolean => {
  if (value === null || typeof value !== "object") return true;
  return remaining > 0 && Object.values(value).every(child => withinDepth(child, remaining - 1));
};

export const parseGeminiInput = (value: unknown): RequestResult<AnthropicRequest> => {
  if (!withinDepth(value, MAX_DEPTH)) return invalid;
  const parsed = AnthropicRequestSchema.safeParse(value);
  return parsed.success ? ok(parsed.data) : invalid;
};
const imageUnsupported = err("image_unsupported" as const);
const signatureMissing = err("signature_missing" as const);
const nonempty = (value: unknown): value is string => typeof value === "string" && value !== "";

const parseCallId = (id: string): RequestResult<{ readonly id: string; readonly requiresSignature: boolean }> => {
  if (!id.startsWith(TOOL_ID_PREFIX)) return ok({ id, requiresSignature: false });
  const tagged = id.slice(TOOL_ID_PREFIX.length);
  const tag = tagged.slice(0, 2);
  if (tag !== "s_" && tag !== "u_") return invalid;
  const requiresSignature = tag === "s_";
  const raw = Buffer.from(tagged.slice(2), "base64url").toString("utf8");
  if (raw === "" || geminiClientToolId(raw, requiresSignature) !== id) return invalid;
  return ok({ id: raw, requiresSignature });
};

const mapCall = (block: Block, options: GeminiRequestOptions): RequestResult<CallPart> => {
  const { id, name, input } = block;
  if (!nonempty(id) || !nonempty(name) || !isPlainObject(input)) return invalid;
  const call = parseCallId(id);
  if (!call.ok) return call;
  const functionCall = { id: call.value.id, name, args: input };
  if (!call.value.requiresSignature) return ok({ functionCall });
  if (options.conversationKey === undefined) return signatureMissing;
  const cached = options.signatures.get(geminiSignatureKey(options.conversationKey, functionCall.id));
  if (cached?.length !== 1 || !nonempty(cached[0])) return signatureMissing;
  return ok({ functionCall, thoughtSignature: cached[0] });
};

const isImage = (value: unknown): boolean => isPlainObject(value) && value["type"] === "image";
const hasImage = (content: AnthropicMessage["content"]): boolean => Array.isArray(content) && content.some((block) => {
  if (isImage(block)) return true;
  const nested = block["content"];
  return block["type"] === "tool_result" && Array.isArray(nested) && nested.some(isImage);
});

const toolOutput = (content: unknown): RequestResult<string> => {
  if (content === undefined) return ok("");
  if (typeof content === "string") return ok(content);
  if (!Array.isArray(content)) return invalid;
  const texts: string[] = [];
  for (const block of content as readonly unknown[]) {
    if (!isPlainObject(block)) return invalid;
    switch (block["type"]) {
      case "thinking": case "redacted_thinking": break;
      case "text":
        if (typeof block["text"] !== "string") return invalid;
        texts.push(block["text"]);
        break;
      default: return invalid;
    }
  }
  return ok(texts.join("\n"));
};

const mapResult = (block: Block, call: Call | undefined): RequestResult<Part> => {
  // No qualified part represents a tool failure. Never report one as a successful result.
  if (block["is_error"] !== undefined && block["is_error"] !== false) return invalid;
  if (call === undefined) return invalid;
  const output = toolOutput(block["content"]);
  if (!output.ok) return output;
  return ok({ functionResponse: { id: call.id, name: call.name, response: { output: output.value } } });
};

const mapInstructions = (content: AnthropicRequest["system"]): RequestResult<string | undefined> => {
  if (Array.isArray(content) && content.some(block => block["type"] !== "thinking" && block["type"] !== "redacted_thinking" &&
    (block["type"] !== "text" || typeof block["text"] !== "string"))) return invalid;
  return ok(buildInstructions(content));
};

const mapMessages = (input: AnthropicRequest, options: GeminiRequestOptions): RequestResult<{
  contents: Content[]; instructions: string[];
}> => {
  const contents: Content[] = [];
  const system = mapInstructions(input.system);
  if (!system.ok) return system;
  const instructions = system.value === undefined ? [] : [system.value];
  const calls = new Map<string, Call>();
  const wireIds = new Set<string>();
  for (const { role, content } of input.messages) {
    if (role === "system") {
      const instruction = mapInstructions(content);
      if (!instruction.ok) return instruction;
      if (instruction.value) instructions.push(instruction.value);
      continue;
    }
    if (role !== "assistant" && role !== "user") return invalid;
    const defaultRole = role === "assistant" ? "model" : "user";
    if (typeof content === "string") {
      contents.push({ role: defaultRole, parts: [{ text: content }] });
      continue;
    }
    // Keep each input turn separate. Split its parts only where the wire role changes.
    let turn: { role: Role; parts: Part[] } | undefined;
    const append = (partRole: Role, part: Part): void => {
      if (turn?.role !== partRole) {
        turn = { role: partRole, parts: [] };
        contents.push(turn);
      }
      turn.parts.push(part);
    };
    for (const block of content) {
      switch (block["type"]) {
        case "thinking": case "redacted_thinking": break;
        case "text":
          if (typeof block["text"] !== "string") return invalid;
          append(defaultRole, { text: block["text"] });
          break;
        case "tool_use": {
          const clientId = block["id"];
          if (role !== "assistant" || !nonempty(clientId)) return invalid;
          const part = mapCall(block, options);
          if (!part.ok) return part;
          const call = part.value.functionCall;
          if (wireIds.has(call.id)) return invalid;
          wireIds.add(call.id);
          calls.set(clientId, call);
          append("model", part.value);
          break;
        }
        case "tool_result": {
          const id = block["tool_use_id"];
          if (role !== "user" || !nonempty(id)) return invalid;
          const part = mapResult(block, calls.get(id));
          calls.delete(id);
          if (!part.ok) return part;
          append("model", part.value);
          break;
        }
        default: return invalid;
      }
    }
  }
  return ok({ contents, instructions });
};

const ToolKeywords = z.object({
  type: z.string().min(1).optional(),
  description: z.string().optional(),
  required: z.array(z.string()).optional(),
  properties: z.custom(isPlainObject).optional(),
  items: z.custom(isPlainObject).optional(),
  enum: z.array(z.unknown()).optional(),
});

const mapToolSchema = (input: unknown, remaining: number): RequestResult<ToolSchema> => {
  if (remaining === 0) return invalid;
  const parsed = ToolKeywords.safeParse(input);
  if (!parsed.success) return invalid;
  const { type, description, required, properties, items, enum: choices } = parsed.data;
  const mappedProperties: [string, ToolSchema][] = [];
  for (const [name, property] of Object.entries(properties ?? {})) {
    const mapped = mapToolSchema(property, remaining - 1);
    if (!mapped.ok) return mapped;
    mappedProperties.push([name, mapped.value]);
  }
  const mappedItems = items === undefined ? ok(undefined) : mapToolSchema(items, remaining - 1);
  if (!mappedItems.ok) return mappedItems;
  return ok({
    ...(type === undefined ? {} : { type: type.toUpperCase() }),
    ...(description === undefined ? {} : { description }),
    ...(required === undefined ? {} : { required }),
    ...(properties === undefined ? {} : { properties: Object.fromEntries(mappedProperties) }),
    ...(mappedItems.value === undefined ? {} : { items: mappedItems.value }),
    ...(choices === undefined ? {} : { enum: choices }),
  });
};

const mapTools = (tools: readonly AnthropicTool[]): RequestResult<ToolDeclaration[]> => {
  const declarations: ToolDeclaration[] = [];
  for (const { name, description, input_schema } of tools) {
    const parameters = input_schema === undefined ? ok(undefined) : mapToolSchema(input_schema, MAX_DEPTH);
    if (!parameters.ok) return parameters;
    declarations.push({ name, ...(description === undefined ? {} : { description }),
      ...(parameters.value === undefined ? {} : { parameters: parameters.value }) });
  }
  return ok(declarations);
};

/** Input comes from the Anthropic parser under the buffered ingress byte cap. No I/O. */
export const buildGeminiRequest = (input: AnthropicRequest, options: GeminiRequestOptions): RequestResult<GeminiRequestFrame> => {
  if ((Array.isArray(input.system) && input.system.some(isImage)) || input.messages.some(({ content }) => hasImage(content))) {
    return imageUnsupported;
  }
  const messages = mapMessages(input, options);
  if (!messages.ok) return messages;
  const tools = mapTools(input.tools ?? []);
  if (!tools.ok) return tools;
  const { contents, instructions } = messages.value;
  return ok({
    model: input.model,
    requestType: "agent",
    request: {
      contents,
      ...(instructions.length === 0 ? {} : { systemInstruction: { role: "user", parts: [{ text: instructions.join("\n\n") }] } }),
      ...(tools.value.length === 0 ? {} : { tools: [{ functionDeclarations: tools.value }] }),
      generationConfig: {
        ...(input.max_tokens === undefined ? {} : { maxOutputTokens: input.max_tokens }),
        thinkingConfig: { includeThoughts: true },
      },
    },
  });
};
