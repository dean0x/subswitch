import { isAbsolute, normalize } from "node:path";
import { z } from "zod";
import { err, ok, type Result } from "./result.js";

const KiB = 1024;
const MiB = 1024 * KiB;
export const CURSOR_CHANNEL_LIMITS = {
  lineBytes: 8 * MiB,
  promptBytes: 4 * MiB,
  toolInputBytes: 256 * KiB,
  toolResultBytes: MiB,
  /** The limits of one tool list. */
  tools: 256,
  toolDescriptionBytes: 64 * KiB,
  runEvents: 65_536,
} as const;

const MAX_JSON_DEPTH = 32;
const MAX_JSON_NODES = 32_768;
const MAX_JSON_ARRAY = 512;
const LF = 10;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const positiveId = z.int().min(1).max(Number.MAX_SAFE_INTEGER);
const count = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const header = { generation: positiveId, operationId: positiveId };
const chat = { chat: positiveId };
// Run events use the operation ID of send, not an ID from the provider.
const event = { ...chat, event: positiveId.max(CURSOR_CHANNEL_LIMITS.runEvents) };
/** The most model calls of one run. */
export const CURSOR_RUN_STEPS = 256;
const modelStep = positiveId.max(CURSOR_RUN_STEPS);
const runLimits = z.strictObject({ maxSteps: modelStep, maxOutputTokens: positiveId.max(328_000) });
const toolName = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
const modelId = z.string().min(1).max(256).regex(/^[A-Za-z0-9_.:-]+$/);
const text = (maxBytes: number, minLength = 0) =>
  z.string().min(minLength).max(maxBytes).refine(value => Buffer.byteLength(value) <= maxBytes);

const absolutePath = text(4096, 1).refine(path => isAbsolute(path) && normalize(path) === path && !path.includes("\0"));

export type CursorJsonValue = null | boolean | number | string | CursorJsonValue[] | CursorJsonObject;
export interface CursorJsonObject { [key: string]: CursorJsonValue }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
// The decoder checks the JSON tree before Zod. Do not validate arbitrary tool values recursively in Zod.
const jsonObject = z.custom<CursorJsonObject>(isRecord);
const compactJsonFits = (value: object, limit: number): boolean => Buffer.byteLength(JSON.stringify(value)) <= limit;
const tool = z.strictObject({ name: toolName, description: text(CURSOR_CHANNEL_LIMITS.toolDescriptionBytes).optional(), inputSchema: jsonObject });
const result = z.strictObject({
  content: z.array(z.strictObject({ type: z.literal("text"), text: text(CURSOR_CHANNEL_LIMITS.toolResultBytes) })).max(MAX_JSON_ARRAY),
  isError: z.boolean(),
}).refine(value => compactJsonFits(value, CURSOR_CHANNEL_LIMITS.toolResultBytes));
const auth = z.discriminatedUnion("source", [
  z.strictObject({ source: z.literal("env"), key: z.string().min(16).max(512).refine(key => !/[^\x21-\x7E]/.test(key)) }),
  z.strictObject({ source: z.literal("stored") }),
  z.strictObject({ source: z.literal("none") }),
]);
export type CursorChannelAuth = z.infer<typeof auth>;

const modelSelection = z.strictObject({
  id: modelId,
  params: z.array(z.strictObject({ id: text(64, 1), value: text(128, 1) })).max(16),
});

const message = <K extends string, S extends z.ZodRawShape>(kind: K, fields: S) =>
  z.strictObject({ ...header, ...fields, kind: z.literal(kind) });

const parentSchema = z.discriminatedUnion("kind", [
  // The parent computes the trusted SDK roots. The host checks them again.
  message("hello", { auth, roots: z.array(absolutePath).min(1).max(8), store: absolutePath }),
  message("create", { ...chat, model: modelSelection, tools: z.array(tool).max(CURSOR_CHANNEL_LIMITS.tools) }),
  message("check", chat),
  message("send", { ...chat, prompt: text(CURSOR_CHANNEL_LIMITS.promptBytes), limits: runLimits }),
  message("answer", { ...chat, call: positiveId, result }),
  message("cancel", { ...chat, runOperationId: positiveId }),
  message("close", chat),
  message("heartbeat", {}),
  message("model_list", {}),
  message("sign_in_state", {}),
  message("login", {}),
  message("shutdown", {}),
]);

const counts = z.strictObject({ input: count, output: count, cacheRead: count, cacheWrite: count });
const signInState = z.discriminatedUnion("source", [
  z.strictObject({ source: z.literal("env") }),
  z.strictObject({ source: z.literal("stored"), expiresAtMs: positiveId.max(8_640_000_000_000_000) }),
  z.strictObject({ source: z.literal("signed_out") }),
]);
const loginUrl = text(4096, 1).refine(value => {
  const url = URL.parse(value);
  return url?.protocol === "https:" && url.username === "" && url.password === "" && url.href === value;
});
const authFaults = ["signed_out", "key_refused", "auth_file_unavailable", "auth_file_unsafe"] as const;
const runFault = z.enum([
  ...authFaults, "rate_limited", "usage_limit", "plan_no_sdk", "network_error", "provider_refusal", "provider_error", "run_failed",
  "run_limit_reached", "foreign_tool", "foreign_session", "tool_event_timeout", "late_tool_call",
  "too_many_tool_calls", "tool_input_too_large", "tool_call_lost",
]);

const hostSchema = z.discriminatedUnion("kind", [
  message("ready", {}),
  message("start_fault", { code: z.enum(["sdk_missing", "sdk_incompatible", "host_start_failed", ...authFaults]) }),
  message("ack", {}),
  message("operation_fault", { code: z.enum([...authFaults, "rate_limited", "usage_limit", "plan_no_sdk", "network_error", "run_failed"]) }),
  message("chat_state", { current: z.boolean() }),
  message("text_delta", { ...event, text: text(CURSOR_CHANNEL_LIMITS.promptBytes, 1) }),
  message("hidden_usage", { ...event, bytes: positiveId.max(CURSOR_CHANNEL_LIMITS.promptBytes) }),
  message("tool_call", {
    ...event, call: positiveId, modelStep, name: toolName,
    input: jsonObject.refine(value => compactJsonFits(value, CURSOR_CHANNEL_LIMITS.toolInputBytes)),
  }),
  message("usage", { ...event, modelStep, counts }),
  message("summary_started", event),
  message("run_end", { ...event, outcome: z.enum(["completed", "cancelled"]), counts: counts.optional() }),
  message("run_fault", { ...event, code: runFault, counts: counts.optional() }),
  message("heartbeat", {}),
  message("model_list", { models: z.array(z.strictObject({ id: modelId, name: text(256, 1) })).max(MAX_JSON_ARRAY) }),
  message("sign_in_state", { state: signInState }),
  message("login_url", { url: loginUrl }),
  message("login_end", { status: z.enum(["success", "auth_file_unsafe", "auth_file_unavailable", "login_failed"]) }),
]);

export type CursorParentToHost = z.infer<typeof parentSchema>;
export type CursorHostToParent = z.infer<typeof hostSchema>;
export type CursorChannelFault =
  "line_too_large" | "incomplete_line" | "invalid_utf8" | "invalid_json" | "json_budget" | "invalid_message";

const checkJsonBudget = (value: unknown, depth: number, budget: { nodes: number }): CursorChannelFault | undefined => {
  if (depth > MAX_JSON_DEPTH || --budget.nodes < 0) return "json_budget";
  if (typeof value === "number" && !Number.isFinite(value)) return "invalid_message";
  if (Array.isArray(value)) {
    if (value.length > MAX_JSON_ARRAY) return "json_budget";
    for (const child of value) {
      const fault = checkJsonBudget(child, depth + 1, budget);
      if (fault !== undefined) return fault;
    }
  } else if (isRecord(value)) {
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      const fault = checkJsonBudget(value[key], depth + 1, budget);
      if (fault !== undefined) return fault;
    }
  }
  return undefined;
};

/** Count the UTF-8 bytes of a text in JSON, quotes included. JSON.stringify escapes a lone surrogate. */
const jsonTextBytes = (value: string): number => {
  let bytes = Buffer.byteLength(value) + 2;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5C) bytes += 1;
    else if (code < 0x20) bytes += "\b\t\n\f\r".includes(value.charAt(index)) ? 1 : 5;
    else if (code >= 0xD800 && code <= 0xDFFF) {
      const next = value.charCodeAt(index + 1);
      if (code <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) index++;
      else bytes += 3;
    }
  }
  return bytes;
};

/** Check the JSON size without the JSON. Call checkJsonBudget first, because it limits the depth. */
const checkJsonSize = (value: unknown, budget: { bytes: number }): CursorChannelFault | undefined => {
  const take = (bytes: number): CursorChannelFault | undefined => (budget.bytes -= bytes) < 0 ? "line_too_large" : undefined;
  // Each UTF-16 unit gives one byte or more, so a longer text does not need a count.
  const takeText = (text: string) => take(text.length > budget.bytes ? text.length : jsonTextBytes(text));
  if (typeof value === "string") return takeText(value);
  if (value === null || typeof value === "boolean" || typeof value === "number") return take(String(value).length);
  if (Array.isArray(value)) {
    let fault = take(2 + Math.max(0, value.length - 1));
    for (const child of value) {
      if (fault !== undefined) return fault;
      fault = checkJsonSize(child, budget);
    }
    return fault;
  }
  // A toJSON method can replace a value after this count. A plain object with JSON values has none.
  if (!isRecord(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return "invalid_message";
  let fault = take(2);
  let separator = 0;
  for (const [key, child] of Object.entries(value)) {
    if (fault !== undefined) return fault;
    if (child === undefined) continue;
    fault = take(separator + 1) ?? takeText(key) ?? checkJsonSize(child, budget);
    separator = 1;
  }
  return fault;
};

type ChannelResult<T> = Result<T, CursorChannelFault>;
export interface CursorLineReader<M> {
  push(chunk: Uint8Array, accept: (message: M) => void): ChannelResult<void>;
  finish(): ChannelResult<void>;
}

const lineReader = <M>(decode: (line: Uint8Array) => ChannelResult<M>): CursorLineReader<M> => {
  let buffer = Buffer.alloc(0);
  let size = 0;
  let fault: CursorChannelFault | undefined;
  const fail = (error: CursorChannelFault): ChannelResult<void> => {
    fault = error;
    buffer = Buffer.alloc(0);
    size = 0;
    return err(error);
  };
  const append = (part: Buffer): void => {
    if (size + part.length > buffer.length) {
      const next = Buffer.alloc(Math.min(CURSOR_CHANNEL_LIMITS.lineBytes, Math.max(size + part.length, buffer.length * 2)));
      buffer.copy(next, 0, 0, size);
      buffer = next;
    }
    part.copy(buffer, size);
    size += part.length;
  };
  return {
    push(chunk, accept) {
      if (fault !== undefined) return err(fault);
      const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      for (let start = 0; start < bytes.length;) {
        const remaining = CURSOR_CHANNEL_LIMITS.lineBytes - size;
        const part = bytes.subarray(start, start + remaining + 1);
        const lf = part.indexOf(LF);
        if (lf < 0) {
          if (part.length > remaining) return fail("line_too_large");
          append(part);
          break;
        }
        const tail = part.subarray(0, lf);
        if (size > 0) append(tail);
        const decoded = decode(size > 0 ? buffer.subarray(0, size) : tail);
        size = 0;
        if (!decoded.ok) return fail(decoded.error);
        accept(decoded.value);
        start += lf + 1;
      }
      return ok(undefined);
    },
    finish() {
      if (fault !== undefined) return err(fault);
      if (size > 0) return fail("incomplete_line");
      buffer = Buffer.alloc(0);
      return ok(undefined);
    },
  };
};

const codec = <M>(schema: z.ZodType<M>) => {
  const decode = (line: Uint8Array): ChannelResult<M> => {
    if (line.length > CURSOR_CHANNEL_LIMITS.lineBytes) return err("line_too_large");
    let raw: string;
    try { raw = utf8.decode(line); } catch { return err("invalid_utf8"); }
    let value: unknown;
    try { value = JSON.parse(raw); } catch { return err("invalid_json"); }
    const fault = checkJsonBudget(value, 0, { nodes: MAX_JSON_NODES });
    if (fault !== undefined) return err(fault);
    const parsed = schema.safeParse(value);
    return parsed.success ? ok(parsed.data) : err("invalid_message");
  };
  return {
    decode,
    encode(message: M): ChannelResult<Buffer> {
      const fault = checkJsonBudget(message, 0, { nodes: MAX_JSON_NODES })
        ?? checkJsonSize(message, { bytes: CURSOR_CHANNEL_LIMITS.lineBytes });
      if (fault !== undefined) return err(fault);
      const line = Buffer.from(`${JSON.stringify(message)}\n`);
      const checked = decode(line.subarray(0, -1));
      return checked.ok ? ok(line) : checked;
    },
    createReader: (): CursorLineReader<M> => lineReader(decode),
  };
};

export const cursorParentToHost = codec(parentSchema);
export const cursorHostToParent = codec(hostSchema);

type OperationState =
  | { readonly kind: "commands"; readonly lastOperationId: number }
  | { readonly kind: "responses"; readonly lastOperationId: number; readonly pending: Pick<ReadonlySet<number>, "has"> };

/** Use the generation of the channel reader, not the generation claimed by a wire message. */
export const classifyCursorHostMessage = (
  generation: number, readerGeneration: number, operations: OperationState,
  frame?: { readonly generation: number; readonly operationId: number },
): "accept" | "discard" | "fault" => {
  if (readerGeneration !== generation) return "discard";
  if (frame?.generation !== generation || !Number.isSafeInteger(frame.operationId) || frame.operationId < 1) return "fault";
  const { operationId } = frame;
  switch (operations.kind) {
    case "commands": return operationId > operations.lastOperationId ? "accept" : "fault";
    case "responses":
      if (operationId > operations.lastOperationId) return "fault";
      return operations.pending.has(operationId) ? "accept" : "discard";
    default: {
      const unreachable: never = operations;
      return unreachable;
    }
  }
};
