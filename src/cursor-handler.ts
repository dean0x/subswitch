import { acpRequestSchema, unsupportedMedia } from "./acp-history.js";
import type { AnthropicRequest, AnthropicTool } from "./anthropic-wire-types.js";
import { estimateTokens } from "./codex-request.js";
import type { CursorProviderConfig } from "./config.js";
import { CURSOR_MAX_PROMPT_ECHO_BYTES } from "./cursor-contract.js";
import {
  CURSOR_ERRORS, CURSOR_MODEL_ERRORS, CURSOR_UNVERIFIED_BILLING, type CursorModelError, type CursorModelReply, type CursorReply,
} from "./cursor-errors.js";
import { cursorHistoryBlockSchema, renderHistoryLines, type CursorResumeTurn } from "./cursor-history.js";
import {
  CURSOR_FAMILIES, CURSOR_FAMILY_WINNERS, cursorBillingState, cursorModelLookups,
  type CursorModelLookups, type CursorSdkLookups, type CursorSdkSelection,
} from "./cursor-models.js";
import { selectEffortId, type Effort } from "./effort.js";
import { object } from "./plain-object.js";
import { err, ok, type Result } from "./result.js";
import { readToolSearch, withReferenceText, type ToolSearch } from "./tool-search.js";

const MAX_TOOL_RESULT_BYTES = 1 * 1024 * 1024;
const paidOnlyFamilies = new Set(CURSOR_FAMILIES
  .filter((version) => !CURSOR_FAMILY_WINNERS.has(version.family) && cursorBillingState(version) === "paid-only")
  .map(({ family }) => family));

export { acpRequestSchema as cursorRequestSchema, unsupportedMedia } from "./acp-history.js";

export type CursorLegLimits = Pick<CursorProviderConfig, "allowPaidModels" | "maxRunOutputTokens">;

export interface PreparedCursorRequest extends Pick<ToolSearch<AnthropicTool>, "found" | "listed"> {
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

/** Map a resolved version or exact pin to its final compiled ID, then check its billing. */
const selectCursorModel = (
  effort: unknown, canonicalModel: string, allowPaidModels: boolean, catalog: CursorModelLookups,
): Result<ReturnType<typeof selectEffortId>, CursorModelError> => {
  const version = catalog.version(canonicalModel);
  const selected = version === undefined ? { id: canonicalModel, dropped: undefined }
    : selectEffortId(version.efforts, version.defaultId, effort);
  const record = catalog.billing(selected.id);
  const billing = cursorBillingState(record);
  if (billing === "unverified") {
    if (record === undefined && version === undefined && paidOnlyFamilies.has(canonicalModel)) {
      return err(allowPaidModels ? "paid_family_needs_pin" : "not_in_pool");
    }
    return err("unverified_billing");
  }
  return billing === "paid-only" && allowPaidModels !== true ? err("not_in_pool") : ok(selected);
};

export interface CheckedCursorModel {
  readonly model: string;
  readonly sdk: CursorSdkSelection;
  readonly droppedEffort?: Effort | "other";
  /** The output cap of the config that this check used. */
  readonly maxRunOutputTokens: number;
}

/**
 * Check the model, the effort and the billing of one request with the current limits. This runs for each request, also
 * for tool results, before the shared engine parses the body. So the body can have any form, and the engine refuses a bad one.
 */
export const checkCursorModel = (
  body: unknown, canonicalModel: string, { allowPaidModels, maxRunOutputTokens }: CursorLegLimits,
  catalog: CursorSdkLookups = cursorModelLookups,
): Result<CheckedCursorModel, CursorModelReply> => {
  const selected = selectCursorModel(object(object(body)?.output_config)?.effort, canonicalModel, allowPaidModels, catalog);
  if (!selected.ok) return err(CURSOR_MODEL_ERRORS[selected.error]);
  const { id, dropped } = selected.value;
  const sdk = catalog.selection(id);
  if (sdk === undefined) return err(CURSOR_MODEL_ERRORS.unverified_billing);
  return ok({ model: id, sdk, ...(dropped === undefined ? {} : { droppedEffort: dropped }), maxRunOutputTokens });
};

const CLI_MODEL_ERRORS = {
  not_in_pool: CURSOR_ERRORS.not_in_pool,
  paid_family_needs_pin: CURSOR_ERRORS.paid_family_needs_pin,
  unverified_billing: CURSOR_UNVERIFIED_BILLING,
} as const satisfies Readonly<Record<CursorModelError, CursorReply>>;

export const prepareCursorRequest = (
  parsedBody: unknown, canonicalModel: string, limits: CursorLegLimits, catalog: CursorModelLookups = cursorModelLookups,
): Result<PreparedCursorRequest, CursorReply> => {
  const parsed = acpRequestSchema.safeParse(parsedBody);
  if (!parsed.success) return err(CURSOR_ERRORS.invalid_request);
  const { data } = parsed;
  const selected = selectCursorModel(data.output_config?.effort, canonicalModel, limits.allowPaidModels, catalog);
  if (!selected.ok) return err(CLI_MODEL_ERRORS[selected.error]);
  if (data.stop_sequences !== undefined) return err(CURSOR_ERRORS.stop_sequences_unsupported);
  const choice = data.tool_choice?.type;
  if (choice === "tool" || choice === "any") return err(CURSOR_ERRORS.forced_tool_choice);
  const media = unsupportedMedia(data.messages);
  if (media === "image") return err(CURSOR_ERRORS.image_unsupported);
  if (media === "document") return err(CURSOR_ERRORS.document_unsupported);

  const { offered, found, listed } = readToolSearch(data.tools ?? [], data.messages);
  return ok({
    model: selected.value.id, ...(selected.value.dropped === undefined ? {} : { droppedEffort: selected.value.dropped }),
    messages: data.messages, system: data.system,
    tools: choice === "none" ? [] : offered, found, listed, wantStream: data.stream === true,
    maxOutputTokens: Math.min(data.max_tokens, limits.maxRunOutputTokens),
  });
};

type ToolResult = CursorResumeTurn["results"][number];
const resultText = (result: ToolResult, listed: ReadonlySet<string>) =>
  ({ ...result, ...(result.content === undefined ? {} : { content: withReferenceText(result.content, listed) }) });

const promptOf = (text: string): Result<CursorPrompt, CursorReply> =>
  Buffer.byteLength(JSON.stringify(text)) > CURSOR_MAX_PROMPT_ECHO_BYTES ? err(CURSOR_ERRORS.input_over_cap)
    : ok({ text, byteLength: Buffer.byteLength(text) });

/** Render a matched turn before any CLI call. Count the exact UTF-8 bytes sent to stdin. */
export const renderCursorPrompt = (turn: CursorResumeTurn, listed: ReadonlySet<string>): Result<CursorPrompt, CursorReply> => {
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
    if (!append(JSON.stringify(resultText(result, listed)), MAX_TOOL_RESULT_BYTES)) return err(CURSOR_ERRORS.input_over_cap);
  }
  for (const text of turn.trailingText) {
    if (!append(text)) return err(CURSOR_ERRORS.input_over_cap);
  }
  return promptOf(parts.join("\n"));
};

/** Render the full conversation for a new chat. The caller matched its last results to the calls of the old chat. */
export const renderCursorHistory = (
  messages: PreparedCursorRequest["messages"], listed: ReadonlySet<string>,
): Result<CursorPrompt, CursorReply> => {
  const lines: object[] = [];
  for (const { role, content } of messages) {
    for (const block of typeof content === "string" ? [{ type: "text", text: content }] : content) {
      const parsed = cursorHistoryBlockSchema.safeParse(block);
      if (!parsed.success) return err(CURSOR_ERRORS.history_mismatch);
      const { data } = parsed;
      if (data.type === "thinking" || data.type === "redacted_thinking") continue;
      const line = data.type === "tool_result" ? resultText(data, listed) : data;
      if (data.type === "tool_result" && Buffer.byteLength(JSON.stringify(line)) > MAX_TOOL_RESULT_BYTES) return err(CURSOR_ERRORS.input_over_cap);
      lines.push({ role, ...line });
    }
  }
  const text = renderHistoryLines(lines, CURSOR_MAX_PROMPT_ECHO_BYTES);
  return text === undefined ? err(CURSOR_ERRORS.input_over_cap) : promptOf(text);
};

export const checkCursorConversationBudget = (tokenSum: number, maxConversationTokens: number): Result<void, CursorReply> =>
  tokenSum > maxConversationTokens ? err(CURSOR_ERRORS.conversation_tokens_exceeded) : ok(undefined);

export const countCursorTokens = (rawBody: Buffer): { readonly input_tokens: number } => ({ input_tokens: estimateTokens(rawBody) });
