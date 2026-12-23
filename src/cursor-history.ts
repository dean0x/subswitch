import { z } from "zod";
import { blocksOf, hashHistory, systemDigest, textBlockSchema, toolDigest, toolResultSchema } from "./acp-history.js";
import type { AnthropicMessage, AnthropicTool } from "./anthropic-wire-types.js";
import { err, ok, type Result } from "./result.js";

declare const digestBrand: unique symbol;
type Digest<Kind extends string> = string & { readonly [digestBrand]: Kind };
export type CursorHistoryHash = Digest<"history">;
export type CursorSystemDigest = Digest<"system">;
export type CursorToolDigest = Digest<"tools">;

const lastUserContent = z.discriminatedUnion("type", [textBlockSchema, toolResultSchema]);
export { HISTORY_PREFACE, historyBlockSchema as cursorHistoryBlockSchema, renderHistoryLines,
  textBlockSchema as cursorTextBlockSchema } from "./acp-history.js";

/** Pass the route's canonical model ID, not the requested alias. */
export const hashCursorHistory = (model: string, messages: readonly AnthropicMessage[]): Result<CursorHistoryHash, "history_mismatch"> => {
  const digest = hashHistory(model, messages);
  return digest.ok ? ok(digest.value as CursorHistoryHash) : digest;
};

export const cursorSystemDigest = (systemText: string): CursorSystemDigest => systemDigest(systemText) as CursorSystemDigest;

export const cursorToolDigest = (tools: readonly AnthropicTool[]): Result<CursorToolDigest, "input_over_cap"> => {
  const digest = toolDigest(tools);
  return digest.ok ? ok(digest.value as CursorToolDigest) : digest;
};

const isTurnMessage = (message: AnthropicMessage): boolean => message.role === "user" ||
  (message.role === "system" && blocksOf(message).every((block) => block["type"] === "text"));

/**
 * One turn: user messages and later system text messages, at least one user message. Claude Code can send a
 * reminder message before the prompt and a system message after it. Their blocks join in order; the system
 * text reaches the CLI as prompt text.
 */
const joinTurn = (messages: readonly AnthropicMessage[]): AnthropicMessage | undefined => {
  if (!messages.some(({ role }) => role === "user") || !messages.every(isTurnMessage)) return undefined;
  const [only] = messages;
  return messages.length === 1 ? only : { role: "user", content: messages.flatMap(blocksOf) };
};

/** A new chat holds one turn and no assistant message. */
export const newCursorChatTurn = (messages: readonly AnthropicMessage[]): AnthropicMessage | undefined => joinTurn(messages);

export interface CursorResumeHistory {
  readonly history: CursorHistoryHash;
  readonly turn: AnthropicMessage;
}

/** The history ends at the last assistant message. The messages after it are the new turn. */
export const splitCursorResume = (model: string, messages: readonly AnthropicMessage[]): Result<CursorResumeHistory, "history_mismatch"> => {
  const last = messages.findLastIndex(({ role }) => role === "assistant");
  const turn = last < 0 ? undefined : joinTurn(messages.slice(last + 1));
  if (turn === undefined) return err("history_mismatch");
  const history = hashCursorHistory(model, messages.slice(0, last + 1));
  return history.ok ? ok({ history: history.value, turn }) : history;
};

interface CursorResumeTurn {
  readonly results: readonly z.infer<typeof toolResultSchema>[];
  readonly trailingText: readonly string[];
}

/** Match results to calls by ID. Return them in the order of the calls. */
export const matchCursorToolResults = (turn: AnthropicMessage, pendingIds: readonly string[]): Result<CursorResumeTurn, "tool_results_mismatch"> => {
  if (turn.role !== "user") return err("tool_results_mismatch");
  const byId = new Map<string, z.infer<typeof toolResultSchema>>();
  const trailingText: string[] = [];
  for (const block of blocksOf(turn)) {
    const parsed = lastUserContent.safeParse(block);
    if (!parsed.success) return err("tool_results_mismatch");
    const value = parsed.data;
    if (value.type === "text") {
      trailingText.push(value.text);
    } else {
      // Claude Code sends parallel results in the order in which the tools end.
      if (trailingText.length > 0 || byId.has(value.tool_use_id)) return err("tool_results_mismatch");
      byId.set(value.tool_use_id, value);
    }
  }
  const results = pendingIds.flatMap((id) => byId.get(id) ?? []);
  return results.length === pendingIds.length && byId.size === pendingIds.length
    ? ok({ results, trailingText }) : err("tool_results_mismatch");
};

export type { CursorResumeTurn };
