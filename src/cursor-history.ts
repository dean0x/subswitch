import { createHash } from "node:crypto";
import { z } from "zod";
import type { AnthropicMessage, AnthropicTool } from "./anthropic-wire-types.js";
import { err, ok, type Result } from "./result.js";
import { toolReferenceSchema } from "./tool-search.js";

declare const digestBrand: unique symbol;
type Digest<Kind extends string> = string & { readonly [digestBrand]: Kind };
export type CursorHistoryHash = Digest<"history">;
export type CursorSystemDigest = Digest<"system">;
export type CursorToolDigest = Digest<"tools">;

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const MAX_JSON_DEPTH = 128;

/** Input already passed the relay body byte cap. Bound nested serialization without truncation. */
const digestJson = (input: unknown): string | undefined => {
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
    return valid && json !== undefined ? sha256(json) : undefined;
  } catch {
    return undefined;
  }
};

// Project only the wire fields Cursor uses. Do not strip keys from tool input or schema data.
const text = z.object({ type: z.literal("text"), text: z.string() });
const toolUse = z.object({ type: z.literal("tool_use"), id: z.string(), name: z.string(),
  input: z.custom<Record<string, unknown>>((value) => typeof value === "object" && value !== null && !Array.isArray(value)) });
const toolResult = z.object({ type: z.literal("tool_result"), tool_use_id: z.string(),
  content: z.union([z.string(), z.array(z.discriminatedUnion("type", [text, toolReferenceSchema]))]).optional(), is_error: z.boolean().optional() });
const thinking = z.object({ type: z.enum(["thinking", "redacted_thinking"]) });
const content = z.discriminatedUnion("type", [text, toolUse, toolResult, thinking]);
const lastUserContent = z.discriminatedUnion("type", [text, toolResult]);
export { content as cursorHistoryBlockSchema, text as cursorTextBlockSchema };

const blocksOf = (message: AnthropicMessage): readonly Record<string, unknown>[] =>
  typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;

/** Pass the route's canonical model ID, not the requested alias. */
export const hashCursorHistory = (model: string, messages: readonly AnthropicMessage[]): Result<CursorHistoryHash, "history_mismatch"> => {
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
  return digest === undefined ? err("history_mismatch") : ok(digest as CursorHistoryHash);
};

/** Pass the exact system text written for the CLI. */
export const cursorSystemDigest = (systemText: string): CursorSystemDigest =>
  sha256(JSON.stringify(systemText)) as CursorSystemDigest;

/** Pass the effective tools, after tool_choice. Preserve list order, not JSON key order. */
export const cursorToolDigest = (tools: readonly AnthropicTool[]): Result<CursorToolDigest, "input_over_cap"> => {
  const digest = digestJson(tools.map(({ name, description, input_schema }) => ({ name,
    ...(description === undefined ? {} : { description }), ...(input_schema === undefined ? {} : { input_schema }) })));
  return digest === undefined ? err("input_over_cap") : ok(digest as CursorToolDigest);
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
  readonly results: readonly z.infer<typeof toolResult>[];
  readonly trailingText: readonly string[];
}

/** Match results to calls by ID. Return them in the order of the calls. */
export const matchCursorToolResults = (turn: AnthropicMessage, pendingIds: readonly string[]): Result<CursorResumeTurn, "tool_results_mismatch"> => {
  if (turn.role !== "user") return err("tool_results_mismatch");
  const byId = new Map<string, z.infer<typeof toolResult>>();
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
