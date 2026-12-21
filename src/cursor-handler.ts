import { z } from "zod";
import { AnthropicRequestSchema, type AnthropicRequest, type AnthropicTool } from "./anthropic-wire-types.js";
import { estimateTokens } from "./codex-request.js";
import type { CursorProviderConfig } from "./config.js";
import { CURSOR_MAX_PROMPT_ECHO_BYTES } from "./cursor-contract.js";
import { CURSOR_ERRORS, CURSOR_UNVERIFIED_BILLING, type CursorReply } from "./cursor-errors.js";
import type { CursorResumeTurn } from "./cursor-history.js";
import { CURSOR_FAMILIES, CURSOR_FAMILY_WINNERS, cursorBillingState, cursorModelLookups, type CursorModelLookups } from "./cursor-models.js";
import { selectEffortId, type Effort } from "./effort.js";
import { err, ok, type Result } from "./result.js";

const MAX_TOOL_RESULT_BYTES = 1 * 1024 * 1024;
const paidOnlyFamilies = new Set(CURSOR_FAMILIES
  .filter((version) => !CURSOR_FAMILY_WINNERS.has(version.family) && cursorBillingState(version) === "paid-only")
  .map(({ family }) => family));

// Project only fields used by Cursor. Effort selects a declared CLI ID.
export const cursorRequestSchema = AnthropicRequestSchema.pick({
  model: true, messages: true, system: true, tools: true, stream: true,
}).strip().extend({
  max_tokens: z.int().positive(),
  tool_choice: z.object({ type: z.enum(["tool", "any", "none", "auto"]) }).optional(),
  stop_sequences: z.unknown().optional(),
  output_config: z.object({ effort: z.unknown().optional() }).optional(),
});
export type CursorLegLimits = Pick<CursorProviderConfig, "allowPaidModels" | "maxRunOutputTokens">;

export interface PreparedCursorRequest {
  readonly model: string;
  readonly droppedEffort?: Effort | "other";
  readonly messages: readonly AnthropicRequest["messages"][number][];
  readonly system: AnthropicRequest["system"];
  readonly tools: readonly AnthropicTool[];
  readonly wantStream: boolean;
  readonly maxOutputTokens: number;
}

interface CursorPrompt {
  readonly text: string;
  readonly byteLength: number;
}

const mediaKind = (block: unknown): "image" | "document" | undefined => {
  if (typeof block !== "object" || block === null || !("type" in block)) return undefined;
  return block.type === "image" || block.type === "document" ? block.type : undefined;
};

export const unsupportedMedia = (messages: PreparedCursorRequest["messages"]) => {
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

/** Map a resolved version or exact pin to its final CLI ID before the billing check. */
export const prepareCursorRequest = (
  parsedBody: unknown, canonicalModel: string, limits: CursorLegLimits, catalog: CursorModelLookups = cursorModelLookups,
): Result<PreparedCursorRequest, CursorReply> => {
  const parsed = cursorRequestSchema.safeParse(parsedBody);
  if (!parsed.success) return err(CURSOR_ERRORS.invalid_request);
  const { data } = parsed;
  const version = catalog.version(canonicalModel);
  const selected = version === undefined ? { id: canonicalModel, dropped: undefined }
    : selectEffortId(version.efforts, version.defaultId, data.output_config?.effort);
  const record = catalog.billing(selected.id);
  const billing = cursorBillingState(record);
  if (billing === "unverified") {
    if (record === undefined && version === undefined && paidOnlyFamilies.has(canonicalModel)) {
      return err(limits.allowPaidModels ? CURSOR_ERRORS.paid_family_needs_pin : CURSOR_ERRORS.not_in_pool);
    }
    return err(CURSOR_UNVERIFIED_BILLING);
  }
  if (billing === "paid-only" && limits.allowPaidModels !== true) return err(CURSOR_ERRORS.not_in_pool);
  if (data.stop_sequences !== undefined) return err(CURSOR_ERRORS.stop_sequences_unsupported);
  const choice = data.tool_choice?.type;
  if (choice === "tool" || choice === "any") return err(CURSOR_ERRORS.forced_tool_choice);
  const media = unsupportedMedia(data.messages);
  if (media === "image") return err(CURSOR_ERRORS.image_unsupported);
  if (media === "document") return err(CURSOR_ERRORS.document_unsupported);

  return ok({
    model: selected.id, ...(selected.dropped === undefined ? {} : { droppedEffort: selected.dropped }),
    messages: data.messages, system: data.system,
    tools: choice === "none" ? [] : (data.tools ?? []), wantStream: data.stream === true,
    maxOutputTokens: Math.min(data.max_tokens, limits.maxRunOutputTokens),
  });
};

/** Render a matched turn before any CLI call. Count the exact UTF-8 bytes sent to stdin. */
export const renderCursorPrompt = (turn: CursorResumeTurn): Result<CursorPrompt, CursorReply> => {
  const parts: string[] = [];
  let byteLength = 0;
  const append = (part: string, maxPartBytes?: number): boolean => {
    const partBytes = Buffer.byteLength(part);
    const total = byteLength + partBytes + (parts.length === 0 ? 0 : 1);
    if (total > CURSOR_MAX_PROMPT_ECHO_BYTES || (maxPartBytes !== undefined && partBytes > maxPartBytes)) return false;
    parts.push(part);
    byteLength = total;
    return true;
  };
  for (const result of turn.results) {
    if (!append(JSON.stringify(result), MAX_TOOL_RESULT_BYTES)) return err(CURSOR_ERRORS.input_over_cap);
  }
  for (const text of turn.trailingText) {
    if (!append(text)) return err(CURSOR_ERRORS.input_over_cap);
  }
  const text = parts.join("\n");
  if (Buffer.byteLength(JSON.stringify(text)) > CURSOR_MAX_PROMPT_ECHO_BYTES) return err(CURSOR_ERRORS.input_over_cap);
  return ok({ text, byteLength });
};

export const checkCursorConversationBudget = (tokenSum: number, maxConversationTokens: number): Result<void, CursorReply> =>
  tokenSum > maxConversationTokens ? err(CURSOR_ERRORS.conversation_tokens_exceeded) : ok(undefined);

export const countCursorTokens = (rawBody: Buffer): { readonly input_tokens: number } => ({ input_tokens: estimateTokens(rawBody) });
