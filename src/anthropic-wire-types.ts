import { z } from "zod";
import { AGY_MODEL_QUALIFIER } from "./agy-contract.js";
import { CURSOR_MODEL_QUALIFIER } from "./cursor-models.js";
import { DEVIN_MODEL_QUALIFIER } from "./devin-models.js";
import { GROK_MODEL_QUALIFIER } from "./grok-models.js";
import type { ProxyError } from "./errors.js";
import { ollamaModelNameKind } from "./ollama-models.js";
import { object } from "./plain-object.js";
import { err, ok, type Result } from "./result.js";
import { ZAI_MODEL_QUALIFIER } from "./zai-models.js";

// ---------------------------------------------------------------------------
// Anthropic Messages API (inbound). Tolerant: passthrough everywhere so fields
// we don't model survive round-trips and never cause spurious 400s.
// ---------------------------------------------------------------------------

const ContentBlock = z.record(z.string(), z.unknown());

export const AnthropicToolSchema = z
  .object({
    name: z.string(),
    description: z.string().optional(),
    input_schema: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

export const AnthropicMessageSchema = z
  .object({
    role: z.string(),
    content: z.union([z.string(), z.array(ContentBlock)]),
  })
  .passthrough();

export const AnthropicRequestSchema = z
  .object({
    model: z.string(),
    max_tokens: z.number().int().positive().optional(),
    stream: z.boolean().optional(),
    system: z.union([z.string(), z.array(ContentBlock)]).optional(),
    messages: z.array(AnthropicMessageSchema),
    tools: z.array(AnthropicToolSchema).optional(),
    tool_choice: z.record(z.string(), z.unknown()).optional(),
    output_config: z.object({ effort: z.string().optional() }).passthrough().optional(),
  })
  .passthrough();

export type AnthropicRequest = z.infer<typeof AnthropicRequestSchema>;
export type AnthropicMessage = z.infer<typeof AnthropicMessageSchema>;
export type AnthropicTool = z.infer<typeof AnthropicToolSchema>;

const MAX_MESSAGES_ARRAY_ENTRIES = 8192;
const invalidMessagesRequest = { kind: "translate", message: "request body is not a valid messages request" } as const;

const arrayLength = (value: unknown): number => Array.isArray(value) ? value.length : 0;

/** Limit the total work on schema-validated arrays before Zod collects any issues. */
export const parseBoundedMessagesRequest = (body: unknown): Result<AnthropicRequest, ProxyError> => {
  const request = object(body);
  const messages: readonly unknown[] = Array.isArray(request?.["messages"]) ? request["messages"] : [];
  let count = messages.length + arrayLength(request?.["tools"]) + arrayLength(request?.["system"]);
  if (count > MAX_MESSAGES_ARRAY_ENTRIES) return err(invalidMessagesRequest);
  for (const message of messages) {
    count += arrayLength(object(message)?.["content"]);
    if (count > MAX_MESSAGES_ARRAY_ENTRIES) return err(invalidMessagesRequest);
  }
  const parsed = AnthropicRequestSchema.safeParse(body);
  return parsed.success ? ok(parsed.data) : err(invalidMessagesRequest);
};

// A qualified name with a local refusal must reach the resolver even when it exceeds the plain-name limit.
// The resolver must distinguish a malformed qualified name from a missing model.
export const ModelPeekSchema = z.object({
  model: z.string().max(200).or(z.string().startsWith("together:")).or(z.string().startsWith("gemini:"))
    .or(z.string().startsWith(CURSOR_MODEL_QUALIFIER)).or(z.string().startsWith(ZAI_MODEL_QUALIFIER))
    .or(z.string().startsWith(AGY_MODEL_QUALIFIER)).or(z.string().startsWith(DEVIN_MODEL_QUALIFIER))
    .or(z.string().startsWith(GROK_MODEL_QUALIFIER))
    .or(z.string().refine(name => ollamaModelNameKind(name) !== undefined)),
});
