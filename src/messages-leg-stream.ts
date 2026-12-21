/** Parse Messages SSE, retain thinking for replay, and map faults to fixed replies. */
import {
  createAnthropicEventTranslator, type AnthropicEvent, type AnthropicEventFault, type AnthropicEventWarning,
  type HiddenBlockEvent, type UnknownStopReasonPolicy,
} from "./anthropic-event-translator.js";
import { createSseParser, type SseEvent } from "./codex-response.js";
import { toAnthropicErrorSse, type AnthropicErrorType } from "./errors.js";
import type { MessagesThinkingBlock } from "./messages-leg-request.js";
import { isPlainObject, object } from "./plain-object.js";
import { reasoningKey } from "./reasoning-key.js";
import { err, ok, type Result } from "./result.js";

const PROTOCOL_ERRORS: Readonly<Record<AnthropicEventFault, string>> = {
  duplicate_message_start: "contained a second message_start",
  invalid_block_index: "contained an invalid content block index",
  unsupported_block: "contained an unsupported content block",
  unsupported_delta: "contained an unsupported content delta",
  block_not_open: "closed a content block that is not open",
  open_block: "ended with an open content block",
  missing_message_start: "did not start with message_start",
  incomplete_message: "ended before the message was complete",
  unknown_stop_reason: "contained an unknown stop reason",
};

interface MessagesErrorDecision {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface MessagesErrorReply extends MessagesErrorDecision {
  readonly type: AnthropicErrorType;
  readonly message: string;
}

export interface MessagesStreamOptions {
  readonly name: string;
  readonly replyErrors: Readonly<Record<AnthropicErrorType, string>>;
  readonly unknownStopReason: UnknownStopReasonPolicy;
  /** Map a parsed error event to fixed text. Never return text from the event. */
  readonly errorFrame?: (data: AnthropicEvent) => {
    readonly type: AnthropicErrorType;
    readonly text: string;
    readonly decision?: MessagesErrorDecision;
  } | undefined;
  readonly onErrorReply?: (reply: MessagesErrorReply) => void;
  /** The canonical model id that the client gets in message_start. */
  readonly model: string;
  /** Use a fresh UUID per response. Tests can supply a fixed seed. */
  readonly seed: string;
  readonly maxEventBytes: number;
  /** The most thinking bytes that one response can keep for the replay. */
  readonly maxTurnBytes: number;
  readonly conversationKey?: string | undefined;
  readonly putThinking?: (key: string, blocks: readonly MessagesThinkingBlock[]) => void;
}

type MessagesStreamWarning = "thinking_too_large" | AnthropicEventWarning;
interface ThinkingDraft { readonly type: MessagesThinkingBlock["type"]; readonly text: string[]; readonly signature: string[] }

const isErrorType = (value: unknown, replyErrors: MessagesStreamOptions["replyErrors"]): value is AnthropicErrorType =>
  typeof value === "string" && Object.hasOwn(replyErrors, value);

const isEvent = (value: unknown): value is AnthropicEvent =>
  isPlainObject(value) && typeof value["type"] === "string";

const parseJson = (data: string): unknown => {
  try { return JSON.parse(data); } catch { return undefined; }
};

const finishDraft = (draft: ThinkingDraft): MessagesThinkingBlock => {
  if (draft.type === "redacted_thinking") return { type: "redacted_thinking", data: draft.text.join("") };
  const signature = draft.signature.join("");
  return { type: "thinking", thinking: draft.text.join(""), ...(signature === "" ? {} : { signature }) };
};

export const createMessagesSseTranslator = (options: MessagesStreamOptions) => {
  const { name, replyErrors, model, seed, conversationKey, putThinking, maxEventBytes, maxTurnBytes,
    unknownStopReason, errorFrame, onErrorReply } = options;
  const drafts = new Map<number, ThinkingDraft>();
  const thinking: MessagesThinkingBlock[] = [];
  const warnings = new Set<MessagesStreamWarning>();
  let thinkingBytes = 0;

  const streamError = (message: string): string => toAnthropicErrorSse("api_error", `${name} stream ${message}`);

  const decode = (record: SseEvent): Result<AnthropicEvent, string> => {
    // The shared parser caps pending data. Cap complete payloads before JSON parse.
    if (Buffer.byteLength(record.data) > maxEventBytes) return err(streamError("exceeded the event byte limit"));
    const data = parseJson(record.data);
    if (data === undefined) return err(streamError("contained data that is not JSON"));
    if (!isEvent(data)) return err(streamError("contained an event without a type"));
    if (data.type === "error") {
      if (errorFrame !== undefined) {
        const frame = errorFrame(data);
        if (frame === undefined) return err(toAnthropicErrorSse("api_error", replyErrors.api_error));
        if (frame.decision !== undefined) onErrorReply?.({ ...frame.decision, type: frame.type, message: frame.text });
        return err(toAnthropicErrorSse(frame.type, frame.text));
      }
      const upstreamType = object(data["error"])?.["type"];
      const clientType = isErrorType(upstreamType, replyErrors) ? upstreamType : "api_error";
      return err(toAnthropicErrorSse(clientType, replyErrors[clientType]));
    }
    return ok(data);
  };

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
    parser: createSseParser(maxEventBytes, false, errorFrame === undefined ? "emit" : "discard"),
    translator: createAnthropicEventTranslator({
      model, seed, unknownStopReason, hiddenBlock, decode,
      renderProtocolError: (fault) => streamError(PROTOCOL_ERRORS[fault]),
      warn: (warning) => warnings.add(warning),
      onMessageStop: (firstToolId) => {
        if (firstToolId !== undefined && conversationKey !== undefined && thinking.length > 0) {
          putThinking?.(reasoningKey(conversationKey, firstToolId), [...thinking]);
        }
      },
    }),
    diagnostics: (): { readonly warnings: readonly MessagesStreamWarning[] } => ({ warnings: [...warnings] }),
  };
};
