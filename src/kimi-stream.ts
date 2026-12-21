/**
 * The Kimi stream adapter: parse Kimi SSE, keep thinking for replay and map errors to fixed text.
 * The shared translator rebuilds the client events from known fields only.
 */
import {
  createAnthropicEventTranslator, type AnthropicEvent, type AnthropicEventFault, type AnthropicEventWarning, type HiddenBlockEvent,
} from "./anthropic-event-translator.js";
import { createSseParser, type SseEvent } from "./codex-response.js";
import { toAnthropicErrorSse, type AnthropicErrorType } from "./errors.js";
import type { KimiThinkingBlock } from "./kimi-request.js";
import { isPlainObject, object } from "./plain-object.js";
import { err, ok, type Result } from "./result.js";
import { reasoningKey } from "./together-request.js";

/** The client text for each error type of a Kimi reply, for a status and for an error frame. */
export const KIMI_REPLY_ERRORS: { readonly [T in AnthropicErrorType]: string } = {
  invalid_request_error: "Kimi refused the request as not valid.",
  authentication_error: "Kimi refused the sign-in. Run `kimi login` in your own Terminal.",
  permission_error: "Kimi refused access for this sign-in.",
  not_found_error: "Kimi did not find the model or the endpoint.",
  request_too_large: "The request is too large for Kimi.",
  rate_limit_error: "Kimi refused the request because of a rate limit. Retry later.",
  api_error: "Kimi returned an error. Retry the request.",
};

const PROTOCOL_ERRORS: Readonly<Record<AnthropicEventFault, string>> = {
  duplicate_message_start: "Kimi stream contained a second message_start",
  invalid_block_index: "Kimi stream contained an invalid content block index",
  unsupported_block: "Kimi stream contained an unsupported content block",
  unsupported_delta: "Kimi stream contained an unsupported content delta",
  block_not_open: "Kimi stream closed a content block that is not open",
  open_block: "Kimi stream ended with an open content block",
  missing_message_start: "Kimi stream did not start with message_start",
  incomplete_message: "Kimi stream ended before the message was complete",
};

export interface KimiStreamOptions {
  /** The canonical model id that the client gets in message_start. */
  readonly model: string;
  /** Use a fresh UUID per response. Tests can supply a fixed seed. */
  readonly seed: string;
  readonly maxEventBytes: number;
  /** The most thinking bytes that one response can keep for the replay. */
  readonly maxTurnBytes: number;
  readonly conversationKey?: string | undefined;
  readonly putThinking?: (key: string, blocks: readonly KimiThinkingBlock[]) => void;
}

type KimiStreamWarning = "thinking_too_large" | AnthropicEventWarning;
interface ThinkingDraft { readonly type: KimiThinkingBlock["type"]; readonly text: string[]; readonly signature: string[] }

const isErrorType = (value: unknown): value is AnthropicErrorType =>
  typeof value === "string" && Object.hasOwn(KIMI_REPLY_ERRORS, value);

const isEvent = (value: unknown): value is AnthropicEvent =>
  isPlainObject(value) && typeof value["type"] === "string";

const parseJson = (data: string): unknown => {
  try { return JSON.parse(data); } catch { return undefined; }
};

const decodeEvent = (record: SseEvent, maxEventBytes: number): Result<AnthropicEvent, string> => {
  // The shared parser caps pending data. Cap complete payloads before JSON parse.
  if (Buffer.byteLength(record.data) > maxEventBytes) {
    return err(toAnthropicErrorSse("api_error", "Kimi stream exceeded the event byte limit"));
  }
  const data = parseJson(record.data);
  if (data === undefined) return err(toAnthropicErrorSse("api_error", "Kimi stream contained data that is not JSON"));
  if (!isEvent(data)) return err(toAnthropicErrorSse("api_error", "Kimi stream contained an event without a type"));
  if (data.type === "error") {
    const kimiType = object(data["error"])?.["type"];
    const clientType = isErrorType(kimiType) ? kimiType : "api_error";
    return err(toAnthropicErrorSse(clientType, KIMI_REPLY_ERRORS[clientType]));
  }
  return ok(data);
};

const finishDraft = (draft: ThinkingDraft): KimiThinkingBlock => {
  if (draft.type === "redacted_thinking") return { type: "redacted_thinking", data: draft.text.join("") };
  const signature = draft.signature.join("");
  return { type: "thinking", thinking: draft.text.join(""), ...(signature === "" ? {} : { signature }) };
};

export const createKimiSseTranslator = (options: KimiStreamOptions) => {
  const { model, seed, conversationKey, putThinking, maxEventBytes, maxTurnBytes } = options;
  const drafts = new Map<number, ThinkingDraft>();
  const thinking: KimiThinkingBlock[] = [];
  const warnings = new Set<KimiStreamWarning>();
  let thinkingBytes = 0;

  /** Count a nonempty fragment. Drop the full replay if the turn exceeds its byte limit. */
  const countThinkingBytes = (fragment: string): boolean => {
    if (fragment === "" || thinkingBytes > maxTurnBytes) return false;
    thinkingBytes += Buffer.byteLength(fragment);
    if (thinkingBytes > maxTurnBytes) {
      thinking.length = 0;
      warnings.add("thinking_too_large");
      return false;
    }
    return true;
  };

  const hiddenBlock = (event: HiddenBlockEvent): boolean => {
    const { index } = event;
    switch (event.kind) {
      case "start": {
        const { block } = event;
        const { type, signature } = block;
        if (type !== "thinking" && type !== "redacted_thinking") return false;
        const first = type === "thinking" ? block["thinking"] : block["data"];
        if (typeof first !== "string") return false;
        const draft: ThinkingDraft = { type, text: [], signature: [] };
        if (countThinkingBytes(first)) draft.text.push(first);
        if (typeof signature === "string" && countThinkingBytes(signature)) draft.signature.push(signature);
        drafts.set(index, draft);
        return true;
      }
      case "delta": {
        const draft = drafts.get(index);
        if (draft?.type !== "thinking") return false;
        const { type, thinking: thought, signature } = event.delta;
        if (type === "thinking_delta" && typeof thought === "string") {
          if (countThinkingBytes(thought)) draft.text.push(thought);
        } else if (type === "signature_delta" && typeof signature === "string") {
          if (countThinkingBytes(signature)) draft.signature.push(signature);
        } else {
          return false;
        }
        return true;
      }
      case "stop": {
        const draft = drafts.get(index);
        if (draft === undefined) return false;
        if (thinkingBytes <= maxTurnBytes) thinking.push(finishDraft(draft));
        drafts.delete(index);
        return true;
      }
    }
  };

  return {
    parser: createSseParser(maxEventBytes),
    translator: createAnthropicEventTranslator({
      model, seed, hiddenBlock,
      decode: (record: SseEvent) => decodeEvent(record, maxEventBytes),
      renderProtocolError: (fault) => toAnthropicErrorSse("api_error", PROTOCOL_ERRORS[fault]),
      warn: (warning) => warnings.add(warning),
      onMessageStop: (firstToolId) => {
        if (firstToolId !== undefined && conversationKey !== undefined && thinking.length > 0) {
          putThinking?.(reasoningKey(conversationKey, firstToolId), [...thinking]);
        }
      },
    }),
    diagnostics: (): { readonly warnings: readonly KimiStreamWarning[] } => ({ warnings: [...warnings] }),
  };
};
