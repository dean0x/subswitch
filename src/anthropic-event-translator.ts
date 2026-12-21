import { Transform } from "node:stream";
import { MAX_CONTENT_BLOCKS } from "./codex-response.js";
import { isPlainObject, object } from "./plain-object.js";
import type { Result } from "./result.js";

const USAGE_KEYS = ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"] as const;
const STOP_REASONS: ReadonlySet<string> = new Set(["end_turn", "max_tokens", "stop_sequence", "tool_use", "pause_turn", "refusal"]);
const MESSAGE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export type AnthropicEvent = Readonly<Record<string, unknown>> & { readonly type: string };
export type AnthropicEventWarning = "unknown_event" | "unknown_stop_reason";
export type AnthropicEventFault =
  | "duplicate_message_start" | "invalid_block_index" | "unsupported_block" | "unsupported_delta"
  | "block_not_open" | "open_block" | "missing_message_start" | "incomplete_message" | "unknown_stop_reason";
export type UnknownStopReasonPolicy = "end_turn" | "error";

export type HiddenBlockEvent =
  | { readonly kind: "start"; readonly index: number; readonly block: Readonly<Record<string, unknown>> }
  | { readonly kind: "delta"; readonly index: number; readonly delta: Readonly<Record<string, unknown>> }
  | { readonly kind: "stop"; readonly index: number };

type Block =
  | { readonly type: "text" | "tool_use"; readonly index: number; readonly open: boolean }
  | { readonly type: "hidden"; readonly open: boolean };

interface AnthropicEventTranslatorOptions<Input> {
  readonly model: string;
  readonly seed: string;
  readonly unknownStopReason: UnknownStopReasonPolicy;
  /** A failed decode carries a fixed terminal SSE frame, or null if the adapter owns the reply. */
  readonly decode: (chunk: Input) => Result<AnthropicEvent, string | null>;
  readonly renderProtocolError: (fault: AnthropicEventFault) => string;
  readonly warn: (warning: AnthropicEventWarning) => void;
  /** Return true only for a supported block event that must not reach the client. */
  readonly hiddenBlock?: (event: HiddenBlockEvent) => boolean;
  /** Runs once at a valid message_stop, never on a fault or a truncated stream. */
  readonly onMessageStop?: (firstToolId: string | undefined) => void;
}

/** Only the known token counts of a usage object. */
const usageOf = (value: unknown): Record<string, number> => {
  const usage: Record<string, number> = {};
  if (!isPlainObject(value)) return usage;
  for (const key of USAGE_KEYS) {
    const count = value[key];
    if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) usage[key] = count;
  }
  return usage;
};

/** Convert decoded events to client SSE frames. The adapter owns upstream input and fixed errors. */
export const createAnthropicEventTranslator = <Input>(options: AnthropicEventTranslatorOptions<Input>): Transform => {
  const { model, seed, unknownStopReason, decode, renderProtocolError, warn, hiddenBlock, onMessageStop } = options;
  const blocks = new Map<number, Block>();
  let nextIndex = 0;
  let state: "waiting" | "started" | "terminal" = "waiting";
  let firstToolId: string | undefined;

  const fail = (fault: AnthropicEventFault): void => {
    state = "terminal";
    translator.push(renderProtocolError(fault));
  };

  const emit = (data: AnthropicEvent): void => {
    // Only tool input can contain arbitrary nested data. Even valid JSON can be too deep to serialize.
    let payload: string;
    try { payload = JSON.stringify(data); } catch { fail("unsupported_block"); return; }
    translator.push(`event: ${data.type}\ndata: ${payload}\n\n`);
  };

  const startMessage = (data: AnthropicEvent): void => {
    if (state === "started") { fail("duplicate_message_start"); return; }
    state = "started";
    const message = object(data["message"]) ?? {};
    const id = message["id"];
    emit({ type: "message_start", message: {
      id: typeof id === "string" && MESSAGE_ID.test(id) ? id : `msg_${seed}`, type: "message", role: "assistant",
      model, content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0, ...usageOf(message["usage"]) },
    } });
  };

  const startBlock = (data: AnthropicEvent): void => {
    const index = data["index"];
    const block = data["content_block"];
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index >= MAX_CONTENT_BLOCKS || blocks.has(index)) {
      fail("invalid_block_index");
      return;
    }
    if (!isPlainObject(block)) { fail("unsupported_block"); return; }
    const { type, text, id, name, input } = block;
    if (type !== "text" && type !== "tool_use") {
      if (hiddenBlock?.({ kind: "start", index, block }) === true) blocks.set(index, { type: "hidden", open: true });
      else fail("unsupported_block");
      return;
    }
    const client = nextIndex;
    if (type === "text" && typeof text === "string") {
      blocks.set(index, { index: client, type, open: true });
      emit({ type: "content_block_start", index: client, content_block: { type, text } });
    } else if (type === "tool_use" && typeof id === "string" && id !== "" && typeof name === "string" && name !== "" &&
        (input === undefined || isPlainObject(input))) {
      blocks.set(index, { index: client, type, open: true });
      firstToolId ??= id;
      emit({ type: "content_block_start", index: client, content_block: { type, id, name, input: input ?? {} } });
    } else {
      fail("unsupported_block");
      return;
    }
    nextIndex++;
  };

  const blockDelta = (data: AnthropicEvent): void => {
    const index = data["index"];
    if (typeof index !== "number") { fail("unsupported_delta"); return; }
    const block = blocks.get(index);
    if (block?.open !== true) { fail("unsupported_delta"); return; }
    const delta = object(data["delta"]) ?? {};
    const { type, text, partial_json: partialJson } = delta;
    if (block.type === "hidden") {
      if (hiddenBlock?.({ kind: "delta", index, delta }) !== true) fail("unsupported_delta");
    } else if (block.type === "text" && type === "text_delta" && typeof text === "string") {
      emit({ type: "content_block_delta", index: block.index, delta: { type, text } });
    } else if (block.type === "tool_use" && type === "input_json_delta" && typeof partialJson === "string") {
      emit({ type: "content_block_delta", index: block.index, delta: { type, partial_json: partialJson } });
    } else {
      fail("unsupported_delta");
    }
  };

  const stopBlock = (data: AnthropicEvent): void => {
    const index = data["index"];
    if (typeof index !== "number") { fail("block_not_open"); return; }
    const block = blocks.get(index);
    if (block?.open !== true) { fail("block_not_open"); return; }
    blocks.set(index, { ...block, open: false });
    if (block.type === "hidden") {
      if (hiddenBlock?.({ kind: "stop", index }) !== true) fail("block_not_open");
    } else {
      emit({ type: "content_block_stop", index: block.index });
    }
  };

  const messageDelta = (data: AnthropicEvent): void => {
    const delta = object(data["delta"]) ?? {};
    const reason = delta["stop_reason"];
    let stopReason: string | null = null;
    if (typeof reason === "string" && STOP_REASONS.has(reason)) {
      stopReason = reason;
    } else if (reason !== null && reason !== undefined) {
      warn("unknown_stop_reason");
      if (unknownStopReason === "error") { fail("unknown_stop_reason"); return; }
      stopReason = "end_turn";
    }
    const sequence = delta["stop_sequence"];
    emit({ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: typeof sequence === "string" ? sequence : null },
      usage: usageOf(data["usage"]) });
  };

  const stopMessage = (): void => {
    // Only visible blocks must close before the client message can stop.
    for (const block of blocks.values()) {
      if (block.type !== "hidden" && block.open) { fail("open_block"); return; }
    }
    state = "terminal";
    onMessageStop?.(firstToolId);
    emit({ type: "message_stop" });
  };

  const accept = (data: AnthropicEvent): void => {
    const { type } = data;
    if (type === "ping") { emit({ type }); return; }
    if (type === "message_start") { startMessage(data); return; }
    if (state === "waiting") { fail("missing_message_start"); return; }
    switch (type) {
      case "content_block_start": startBlock(data); break;
      case "content_block_delta": blockDelta(data); break;
      case "content_block_stop": stopBlock(data); break;
      case "message_delta": messageDelta(data); break;
      case "message_stop": stopMessage(); break;
      default: warn("unknown_event");
    }
  };

  const translator = new Transform({
    writableObjectMode: true,
    readableObjectMode: true,
    transform(chunk: Input, _encoding, callback) {
      if (state !== "terminal") {
        const decoded = decode(chunk);
        if (decoded.ok) {
          accept(decoded.value);
        } else {
          state = "terminal";
          if (decoded.error !== null) translator.push(decoded.error);
        }
      }
      callback();
    },
    flush(callback) {
      if (state !== "terminal") fail("incomplete_message");
      callback();
    },
  });
  return translator;
};
