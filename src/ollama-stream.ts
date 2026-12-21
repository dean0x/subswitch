import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { Transform } from "node:stream";
import { TextDecoder } from "node:util";
import {
  createAnthropicEventTranslator, type AnthropicEvent, type AnthropicEventWarning, type HiddenBlockEvent,
} from "./anthropic-event-translator.js";
import { MAX_CONTENT_BLOCKS, type AggregateOutcome } from "./codex-response.js";
import { toAnthropicErrorSse, type ProxyError } from "./errors.js";
import { hasOllamaRemoteMarker } from "./ollama-discovery.js";
import { renderOllamaError } from "./ollama-errors.js";
import { isOllamaCloudName, parseOllamaModelId, selectOllamaRuleSet } from "./ollama-models.js";
import { ollamaToolId, ollamaToolName, serializeOllamaToolData } from "./ollama-tool-data.js";
import { object, ownValue } from "./plain-object.js";
import { ReasoningCache } from "./reasoning-cache.js";
import { err, ok, type Result } from "./result.js";
import { reasoningKey } from "./together-request.js";

const MIB = 1024 * 1024;
export const OLLAMA_LINE_BYTES = 4 * MIB;
export const OLLAMA_REPLY_BYTES = 64 * MIB;
const THINKING_TURN_BYTES = MIB;
const REPLAY_ID_PREFIX = "call_replay_";
const replayToolId = () => `${REPLAY_ID_PREFIX}${randomUUID()}`;
const LF = 0x0a;
const EMPTY_BUFFER = Buffer.alloc(0);
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type OllamaStreamFailure =
  | { readonly code: "cloud_refused" | "stream_error" }
  | { readonly code: "bad_reply"; readonly unknownKey?: true };
type OllamaStreamWarning = AnthropicEventWarning | "thinking_too_large";
type EventRecord = Result<AnthropicEvent, string | null>;

interface ToolCall {
  readonly id: string | undefined;
  readonly name: string;
  readonly argumentsJson: string;
}

interface ChatEnd {
  readonly reason: string | undefined;
  readonly usage: { readonly input_tokens: number; readonly output_tokens: number };
}

interface ChatChunk {
  readonly text: string;
  readonly thinking: string | undefined;
  readonly tools: readonly ToolCall[];
  readonly end: ChatEnd | undefined;
}

const badReply = () => err<OllamaStreamFailure>({ code: "bad_reply" });
const unknownKey = () => err<OllamaStreamFailure>({ code: "bad_reply", unknownKey: true });

/** Check one UTF-8 line, with or without its LF. Use the send-time server version. */
export function validateOllamaChunk(bytes: Uint8Array, serverVersion: string): Result<ChatChunk, OllamaStreamFailure> {
  const line = bytes.at(-1) === LF ? bytes.subarray(0, -1) : bytes;
  if (line.length > OLLAMA_LINE_BYTES || line.includes(LF)) return badReply();
  let value: unknown;
  try { value = JSON.parse(UTF8.decode(line)); } catch { return badReply(); }
  const row = object(value);
  if (row === undefined) return badReply();
  if (hasOllamaRemoteMarker(row)) return err({ code: "cloud_refused" });
  const schema = selectOllamaRuleSet(serverVersion)?.replies.chat;
  if (schema === undefined) return badReply();
  const keys = Object.keys(row);
  if (keys.length === 1 && keys[0] === "error") {
    return typeof ownValue(row, "error") === "string" ? err({ code: "stream_error" }) : badReply();
  }
  const name = parseOllamaModelId(ownValue(row, "model"));
  if (name.ok && isOllamaCloudName(name.value)) return err({ code: "cloud_refused" });
  if (keys.some((key) => !Object.hasOwn(schema.shape, key))) return unknownKey();
  // Refuse an oversized array before the schema parser allocates a result per item.
  const rawCalls = ownValue(object(row["message"]), "tool_calls");
  if (Array.isArray(rawCalls) && rawCalls.length > MAX_CONTENT_BLOCKS) return badReply();
  const parsed = schema.safeParse(row);
  if (!parsed.success) {
    return parsed.error.issues.some((issue) => issue.code === "unrecognized_keys") ? unknownKey() : badReply();
  }
  if (!name.ok) return badReply();
  const { message, done, done_reason: reason, prompt_eval_count = 0, eval_count = 0 } = parsed.data;
  if ((!done && reason !== undefined) || reason === "load" || reason === "unload") return badReply();
  const calls = message.tool_calls ?? [];
  if (calls.length + Number(!!message.content) + Number(!!message.thinking) > MAX_CONTENT_BLOCKS) return badReply();
  const tools: ToolCall[] = [];
  for (const { id, function: { name, arguments: input } } of calls) {
    if (!ollamaToolName.safeParse(name).success) return badReply();
    const args = serializeOllamaToolData(input);
    if (!args.ok) return badReply();
    tools.push({ id: ollamaToolId.safeParse(id).data, name, argumentsJson: args.value });
  }
  return ok({ text: message.content, thinking: message.thinking, tools,
    end: done ? { reason, usage: { input_tokens: prompt_eval_count, output_tokens: eval_count } } : undefined });
}

export interface OllamaThinkingScope {
  readonly conversationKey: string;
  readonly canonicalName: string;
  readonly digest: string;
}

interface ThinkingBlock { readonly type: "thinking"; readonly thinking: string }

interface OllamaThinkingCache {
  readonly get: (scope: OllamaThinkingScope, firstToolId: string) => readonly ThinkingBlock[] | undefined;
  readonly put: (scope: OllamaThinkingScope, firstToolId: string, block: ThinkingBlock) => void;
}

const replayKey = ({ conversationKey, canonicalName, digest }: OllamaThinkingScope, id: string): string =>
  reasoningKey(JSON.stringify([conversationKey, canonicalName, digest]), id);

/** Use a separate cache per Ollama runtime. A new model digest cannot read the old entry. */
export function createOllamaThinkingCache(): OllamaThinkingCache {
  const cache = new ReasoningCache(1024, 16 * MIB, "entry");
  return {
    get(scope, id) {
      const block = object(cache.get(replayKey(scope, id))?.[0]);
      const thinking = block?.["thinking"];
      return typeof thinking === "string" ? [{ type: "thinking", thinking }] : undefined;
    },
    put(scope, id, block) {
      if (Buffer.byteLength(block.thinking) <= THINKING_TURN_BYTES) {
        cache.put(replayKey(scope, id), [{ type: "thinking", thinking: block.thinking }]);
      }
    },
  };
}

type Aggregate = (frames: readonly string[]) => Result<AggregateOutcome, ProxyError>;

export interface OllamaStreamOptions {
  /** End the response body cleanly and cancel its upstream request separately. */
  readonly onFailure?: (failure: OllamaStreamFailure) => void;
  readonly model: string;
  readonly seed: string;
  readonly serverVersion: string;
  readonly priorToolIds: ReadonlySet<string>;
  readonly mode?: "stream" | "aggregate";
  readonly replay?: { readonly scope: OllamaThinkingScope; readonly cache: Pick<OllamaThinkingCache, "put"> };
}

function errorFrame(code: OllamaStreamFailure["code"]): string {
  const reply = renderOllamaError(code, "after_headers");
  return toAnthropicErrorSse(reply.type, reply.message);
}

function createToolIdAllocator(seed: string, priorToolIds: ReadonlySet<string>, newReplayId: (() => string) | undefined) {
  let nextId = 0;
  const usedIds = new Set(priorToolIds);
  const reservedCount = usedIds.size;
  const hasCalls = () => usedIds.size > reservedCount;
  const relayPrefix = `toolu_${seed.slice(0, 32).replace(/[^A-Za-z0-9_-]/g, "_")}_`;
  const nextRelayId = () => `${relayPrefix}${nextId++}`;

  function reserveFreeId(next: (index: number) => string): string {
    // Each reserved or new ID can occupy only one candidate.
    const limit = usedIds.size;
    let candidate = next(0);
    for (let skipped = 0; skipped < limit && usedIds.has(candidate); skipped++) candidate = next(skipped + 1);
    usedIds.add(candidate);
    return candidate;
  }

  function toolId(id: string | undefined): string {
    // Two replies to the same request need different replay keys.
    if (!hasCalls() && newReplayId !== undefined) {
      const base = newReplayId();
      return reserveFreeId((index) => index === 0 ? base : `${base}_${index}`);
    }
    if (id !== undefined && !id.startsWith(REPLAY_ID_PREFIX) && !usedIds.has(id)) {
      usedIds.add(id);
      return id;
    }
    return reserveFreeId(nextRelayId);
  }
  return { toolId, hasCalls };
}

function createChunkMapper(
  { seed, priorToolIds }: OllamaStreamOptions, newReplayId: (() => string) | undefined,
  emit: (event: AnthropicEvent) => void, warn: (warning: OllamaStreamWarning) => void,
) {
  let nextIndex = 0;
  let started = false;
  let textIndex: number | undefined;
  let thinkingIndex: number | undefined;
  const { toolId, hasCalls } = createToolIdAllocator(seed, priorToolIds, newReplayId);

  function openBlock(content_block: Readonly<Record<string, unknown>>): number {
    const index = nextIndex++;
    emit({ type: "content_block_start", index, content_block });
    return index;
  }

  function closeText(): void {
    if (textIndex === undefined) return;
    emit({ type: "content_block_stop", index: textIndex });
    textIndex = undefined;
  }

  return {
    accept({ text, thinking, tools }: ChatChunk): boolean {
      const hasThinking = thinking !== undefined && thinking !== "";
      const newBlocks = Number(hasThinking && thinkingIndex === undefined) +
        Number(text !== "" && textIndex === undefined) + tools.length;
      if (nextIndex + newBlocks > MAX_CONTENT_BLOCKS) return false;
      if (!started) {
        started = true;
        emit({ type: "message_start" });
      }
      if (hasThinking) {
        thinkingIndex ??= openBlock({ type: "thinking", thinking: "" });
        emit({ type: "content_block_delta", index: thinkingIndex, delta: { type: "thinking_delta", thinking } });
      }
      if (text !== "") {
        textIndex ??= openBlock({ type: "text", text: "" });
        emit({ type: "content_block_delta", index: textIndex, delta: { type: "text_delta", text } });
      }
      if (tools.length > 0) closeText();
      for (const { id, name, argumentsJson } of tools) {
        const index = openBlock({ type: "tool_use", id: toolId(id), name, input: {} });
        emit({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: argumentsJson } });
        emit({ type: "content_block_stop", index });
      }
      return true;
    },
    finish({ reason, usage }: ChatEnd): void {
      closeText();
      if (thinkingIndex !== undefined) emit({ type: "content_block_stop", index: thinkingIndex });
      if (reason !== "stop" && reason !== "length") warn("unknown_stop_reason");
      let stopReason = "end_turn";
      if (reason === "length") stopReason = "max_tokens";
      else if (hasCalls()) stopReason = "tool_use";
      emit({ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage });
      emit({ type: "message_stop" });
    },
  };
}

function createLineBuffer(mapLine: (line: Buffer) => void, fail: (verdict: OllamaStreamFailure) => void) {
  let pending = EMPTY_BUFFER;
  let pendingBytes = 0;
  return {
    append(fragment: Buffer, complete: boolean): void {
      const size = pendingBytes + fragment.length;
      if (size > OLLAMA_LINE_BYTES) { fail({ code: "bad_reply" }); return; }
      if (pendingBytes === 0 && complete) { mapLine(fragment); return; }
      if (size > pending.length) {
        const grown = Buffer.alloc(Math.min(OLLAMA_LINE_BYTES, Math.max(1024, pending.length * 2, size)));
        pending.copy(grown, 0, 0, pendingBytes);
        pending = grown;
      }
      fragment.copy(pending, pendingBytes);
      pendingBytes = complete ? 0 : size;
      if (complete) mapLine(pending.subarray(0, size));
    },
    flush(): void {
      if (pendingBytes > 0) mapLine(pending.subarray(0, pendingBytes));
    },
    clear(): void {
      pending = EMPTY_BUFFER;
      pendingBytes = 0;
    },
  };
}

function createChunkParser(
  options: OllamaStreamOptions, warn: (warning: OllamaStreamWarning) => void, newReplayId: () => string,
) {
  const { serverVersion, mode, onFailure, replay } = options;
  let failure: OllamaStreamFailure | undefined;
  let done: ChatEnd | undefined;
  let replyBytes = 0;
  function fail(verdict: OllamaStreamFailure): void {
    failure = verdict;
    lines.clear();
    parser.push(err(mode === "aggregate" && verdict.code === "cloud_refused" ? null : errorFrame(verdict.code)));
    parser.push(null);
    onFailure?.(verdict);
  }
  const lines = createLineBuffer((line) => {
    const checked = validateOllamaChunk(line, serverVersion);
    if (!checked.ok) fail(checked.error);
    else if (!mapper.accept(checked.value)) fail({ code: "bad_reply" });
    else done = checked.value.end;
  }, fail);
  const mapper = createChunkMapper(options, replay === undefined ? undefined : newReplayId,
    (event) => parser.push(ok(event)), warn);
  const parser = new Transform({
    readableObjectMode: true,
    transform(buffer: Buffer, _encoding, callback) {
      const size = Math.min(buffer.length, OLLAMA_REPLY_BYTES - replyBytes);
      replyBytes += size;
      const bytes = buffer.subarray(0, size);
      for (let start = 0; start < bytes.length && failure === undefined;) {
        if (done !== undefined) { fail({ code: "bad_reply" }); break; }
        const lf = bytes.indexOf(LF, start);
        const end = lf === -1 ? bytes.length : lf;
        lines.append(bytes.subarray(start, end), lf !== -1);
        start = end + 1;
      }
      if (failure === undefined && size < buffer.length) fail({ code: "bad_reply" });
      callback();
    },
    flush(callback) {
      if (failure === undefined) lines.flush();
      lines.clear();
      if (failure === undefined) {
        if (done === undefined) fail({ code: "bad_reply" });
        else mapper.finish(done);
      }
      callback();
    },
  });
  return { parser, failure: () => failure };
}

/** Convert NDJSON to client frames. Use wrapAggregate with the runner's normal frame collector. */
export function createOllamaNdjsonTranslator(options: OllamaStreamOptions, newReplayId = replayToolId) {
  const { model, seed, replay } = options;
  const warnings = new Set<OllamaStreamWarning>();
  const thinking: string[] = [];
  let thinkingBytes = 0;
  const { parser, failure } = createChunkParser(options, (warning) => warnings.add(warning), newReplayId);

  function hiddenBlock(event: HiddenBlockEvent): boolean {
    if (event.kind !== "delta") return true;
    const part = event.delta["thinking"];
    if (typeof part !== "string") return false;
    if (replay === undefined || thinkingBytes > THINKING_TURN_BYTES) return true;
    thinkingBytes += Buffer.byteLength(part);
    if (thinkingBytes <= THINKING_TURN_BYTES) thinking.push(part);
    else {
      thinking.length = 0;
      warnings.add("thinking_too_large");
    }
    return true;
  }

  const translator = createAnthropicEventTranslator({
    model, seed, hiddenBlock, unknownStopReason: "end_turn",
    decode: (record: EventRecord) => record,
    renderProtocolError: () => errorFrame("bad_reply"),
    warn: (warning) => warnings.add(warning),
    onMessageStop: (firstToolId) => {
      if (replay !== undefined && firstToolId !== undefined && thinking.length > 0) {
        replay.cache.put(replay.scope, firstToolId, { type: "thinking", thinking: thinking.join("") });
      }
    },
  });

  // A cloud refusal owns the aggregate. Do not collect partial frames as a message or an error-frame 502.
  const wrapAggregate = (collect: Aggregate): Aggregate => (frames) => {
    if (failure()?.code !== "cloud_refused") return collect(frames);
    const { message } = renderOllamaError("cloud_refused", "aggregate");
    return err({ kind: "translate", message });
  };
  return { parser, translator, wrapAggregate, diagnostics: () => ({ failure: failure(), warnings: [...warnings] }) };
}
