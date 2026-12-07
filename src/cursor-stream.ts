import { randomBytes } from "node:crypto";
import { Transform } from "node:stream";
import { TextDecoder } from "node:util";
import { z } from "zod";
import { MAX_CONTENT_BLOCKS } from "./codex-response.js";
import { CURSOR_MAX_DENIED_BUILTIN_ATTEMPTS, CURSOR_MAX_STDOUT_LINE_BYTES, CURSOR_MCP_SERVER_NAME } from "./cursor-contract.js";
import { CURSOR_ERRORS, type CursorErrorCode } from "./cursor-errors.js";
import { toAnthropicErrorSse } from "./errors.js";
import { isPlainObject } from "./plain-object.js";
import { err, ok, type Result } from "./result.js";

const LINE_CAP = CURSOR_MAX_STDOUT_LINE_BYTES;
const MAX_LINES = 100_000;
const CHARS_PER_TOKEN = 4;
const count = z.number().int().nonnegative();
const timestamp = count.optional();
const session = z.guid().optional();
const jsonObject = z.custom<Record<string, unknown>>(isPlainObject);
const envelope = z.looseObject({ type: z.string() });
// Strict: init states the sign-in source and the session form. An unknown key can change how the relay must read them.
const init = z.strictObject({ type: z.literal("system"), subtype: z.literal("init"), session_id: z.guid(),
  apiKeySource: z.string().optional(), cwd: z.string().optional(), model: z.string().optional(), permissionMode: z.string().optional() });
/**
 * The event and message envelopes below carry telemetry. The CLI adds such keys over time (CLI 2026.11.22 added
 * `usage.reasoningTokens`, 2026-12-07). They drop an unknown key and check the known keys as before. A text block
 * stays strict: an unknown key there can carry content that the relay would drop.
 */
const assistant = z.object({ type: z.literal("assistant"), session_id: session, timestamp_ms: count,
  model_call_id: z.string().optional(), message: z.object({ role: z.literal("assistant"),
    content: z.array(z.strictObject({ type: z.literal("text"), text: z.string() })).max(MAX_CONTENT_BLOCKS) }) });
const thinking = z.object({ type: z.literal("thinking"), subtype: z.enum(["delta", "completed"]),
  text: z.string().optional(), session_id: session, timestamp_ms: timestamp, model_call_id: z.string().optional() });
const result = z.object({ type: z.literal("result"), subtype: z.literal("success"), is_error: z.literal(false),
  session_id: session, request_id: z.string().optional(), duration_ms: timestamp, duration_api_ms: timestamp,
  result: z.string().optional(), usage: z.object({ inputTokens: count, outputTokens: count,
    cacheReadTokens: count, cacheWriteTokens: count, reasoningTokens: count.optional() }) });

const emptyMatches = z.strictObject({ matches: z.tuple([]), totalLines: z.literal(0), totalMatchedLines: z.literal(0),
  clientTruncated: z.literal(false), ripgrepTruncated: z.literal(false) });
const workspaceResult = z.strictObject({ content: emptyMatches });
const workspaceResults = jsonObject.refine((object) => {
  const values = Object.values(object);
  return values.length > 0 && values.every((value) => workspaceResult.safeParse(value).success);
});
const denials = {
  readToolCall: z.strictObject({ error: z.strictObject({ errorMessage: z.literal("Permission denied") }) }),
  shellToolCall: z.strictObject({ permissionDenied: z.strictObject({ command: z.string(), workingDirectory: z.string(),
    error: z.literal("Command blocked by permissions configuration"), isReadonly: z.boolean() }) }),
  editToolCall: z.strictObject({ readPermissionDenied: z.strictObject({ path: z.string() }) }),
  webFetchToolCall: z.strictObject({ rejected: z.strictObject({ reason: z.literal("User Rejected") }) }),
  globToolCall: z.strictObject({ success: z.strictObject({ pattern: z.string(), path: z.string(),
    files: z.tuple([]), totalFiles: z.literal(0), clientTruncated: z.literal(false), ripgrepTruncated: z.literal(false) }) }),
  grepToolCall: z.strictObject({ success: z.strictObject({ pattern: z.string(), path: z.string(), outputMode: z.string(),
    workspaceResults }) }),
} as const;
type Builtin = keyof typeof denials;

export type CursorToolRefusalSite = "event_shape" | "metadata" | "kind_count" | "builtin" | "builtin_started" | "payload" |
  "lookup_server" | "unknown_kind" | "mcp_args" | "mcp_tool_name" | "late_cap" | "mcp_input" | "unknown_event";
interface SchemaFact {
  readonly code: string | null;
  readonly path: readonly string[];
  readonly keys: readonly string[];
}
interface RefusalPath extends SchemaFact { readonly site: CursorToolRefusalSite }
/** The JSON type class of a field. `digits` is a string of decimal digits, `fraction` a number with a fraction. */
export type CursorFieldType = "absent" | "null" | "boolean" | "integer" | "fraction" | "digits" | "string" | "array" | "object";
type FieldTypes = Readonly<Record<string, CursorFieldType>>;
export interface CursorSchemaIssue extends SchemaFact { readonly schema: "event" | "metadata" | "payload" | "mcp_args" }
/**
 * Each check runs on its own, so one refused event names every field that a check refuses. The field lists give the
 * expected names (absent when missing) and then the other name-like keys, at most 16 for each level.
 */
export interface CursorToolShape {
  readonly event: FieldTypes;
  readonly toolCall: FieldTypes;
  readonly kind: FieldTypes;
  readonly args: FieldTypes;
  readonly issues: readonly CursorSchemaIssue[];
}
/** Probe mode only: the path that refused a tool event, with name-like schema facts. It never holds a value. */
export interface CursorToolRefusal extends RefusalPath { readonly shape: CursorToolShape }
/** The stream check that ended a run with `run_failed`. */
export type CursorStreamCheck = "line" | "envelope" | "init" | "init_repeat" | "resume_chat" | "chat_order" | "result" |
  "thinking" | "assistant" | "tool_input" | "no_result" | "tool_window";
/** Probe mode only: the stream check that refused, with the name-like facts of its first schema issue. It never holds a value. */
export interface CursorStreamRefusal extends SchemaFact { readonly check: CursorStreamCheck }
const NAME_LIKE = /^[A-Za-z0-9_.:-]{1,64}$/;
const MAX_FACT_NAMES = 8;
const MAX_SHAPE_FIELDS = 16;
const MAX_CHECK_ISSUES = 12;
const nameLike = (values: readonly unknown[]): string[] => values.map(String).filter((value) => NAME_LIKE.test(value))
  .slice(0, MAX_FACT_NAMES);
const issueFact = (issue: z.core.$ZodIssue | undefined, keys: readonly unknown[] = []): SchemaFact => ({
  code: issue === undefined ? null : nameLike([issue.code])[0] ?? null, path: nameLike(issue?.path ?? []),
  keys: nameLike([...keys, ...(issue?.code === "unrecognized_keys" ? issue.keys : [])]),
});
const refusalFact = (site: CursorToolRefusalSite, keys: readonly unknown[] = [], error?: z.ZodError): RefusalPath =>
  ({ site, ...issueFact(error?.issues[0], keys) });
const DIGITS = /^\d{1,20}$/;
const fieldType = (value: unknown): CursorFieldType => {
  if (value === undefined) return "absent";
  if (value === null) return "null";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "fraction";
  if (typeof value === "string") return DIGITS.test(value) ? "digits" : "string";
  return Array.isArray(value) ? "array" : "object";
};
/** The type class of each name-like field: the expected names first, then the others, at most 16. It never holds a value. */
export const cursorFieldTypes = (value: unknown, expected: readonly string[]): FieldTypes => {
  const object = isPlainObject(value) ? value : {};
  const names = [...new Set([...expected, ...Object.keys(object)])].filter((name) => NAME_LIKE.test(name)).slice(0, MAX_SHAPE_FIELDS);
  return Object.fromEntries(names.map((name) => [name, fieldType(Object.hasOwn(object, name) ? object[name] : undefined)]));
};
const issuesOf = (schema: CursorSchemaIssue["schema"], check: { readonly success: boolean; readonly error?: z.ZodError | undefined }):
  CursorSchemaIssue[] => (check.error?.issues ?? []).slice(0, MAX_CHECK_ISSUES).map((issue) => ({ schema, ...issueFact(issue) }));
const isBuiltin = (kind: string): kind is Builtin => Object.hasOwn(denials, kind);

const callId = z.string().min(1).max(256).optional();
/**
 * Run 6 (2026-11-30) refused the live `startedAtMs` with `invalid_type`: not a non-negative integer, and not absent.
 * The relay does not use these values. Accept a millisecond count with or without a fraction, or its int64 JSON string.
 */
const metadataTime = z.union([z.number().nonnegative(), z.string().regex(/^(?:0|[1-9]\d{0,15})$/)]).optional();
/** The live CLI (2026-11-29) adds `call_id` and `model_call_id`; every other unknown key still fails. */
const toolEvent = z.strictObject({ type: z.literal("tool_call"), subtype: z.enum(["started", "completed"]),
  session_id: session, timestamp_ms: timestamp, call_id: callId, model_call_id: callId, tool_call: jsonObject });
const toolMetadata = z.strictObject({ toolCallId: z.string().min(1).max(256), startedAtMs: metadataTime,
  completedAtMs: metadataTime, hookAdditionalContexts: z.array(z.unknown()).optional() });
/**
 * Run 7 (2026-11-30) showed the live kind payload `description` and the MCP call fields below. The relay reads only
 * `providerIdentifier`, `toolName` and `args`; it checks the type and a bound of the others. A tool description that the
 * relay passes to the CLI can be long, so the description bound is 256 Ki characters.
 */
const MAX_DESCRIPTION_CHARS = 262_144;
const description = z.string().max(MAX_DESCRIPTION_CHARS).optional();
const started = z.strictObject({ args: jsonObject, description });
const completed = z.strictObject({ args: jsonObject, description, result: z.unknown() });
const cliName = z.string().max(256).optional();
const flag = z.boolean().optional();
/** Loose: an MCP call field that the CLI adds later does not stop a run. The relay never reads one. */
const mcpArgs = z.looseObject({ providerIdentifier: z.literal(CURSOR_MCP_SERVER_NAME),
  toolName: z.string().min(1).max(128), args: jsonObject, name: cliName, toolCallId: cliName, serverIdentifier: cliName,
  smartModeApprovalOnly: flag, skipApproval: flag, argumentsRepaired: flag, refuseSavedSecrets: flag,
  symbolicPathArguments: z.array(z.unknown()).max(64).optional() });
const lookupArgs = z.looseObject({ providerIdentifier: z.literal(CURSOR_MCP_SERVER_NAME).optional() });
const METADATA_NAMES = Object.keys(toolMetadata.shape);

/** Probe mode only: the type class of each field of a refused event, and the issues of each check run on its own. */
const toolShape = (event: unknown): CursorToolShape => {
  const call = isPlainObject(event) && isPlainObject(event["tool_call"]) ? event["tool_call"] : {};
  const metadata = Object.fromEntries(METADATA_NAMES.map((name) => [name, Object.hasOwn(call, name) ? call[name] : undefined]));
  const kind = Object.keys(call).find((name) => !METADATA_NAMES.includes(name));
  const payload = kind === undefined ? undefined : call[kind];
  const reply = isPlainObject(event) && event["subtype"] === "completed" ? completed : started;
  const args = isPlainObject(payload) ? payload["args"] : undefined;
  const mcp = kind === "mcpToolCall";
  return {
    event: cursorFieldTypes(event, Object.keys(toolEvent.shape)), toolCall: cursorFieldTypes(call, METADATA_NAMES),
    kind: cursorFieldTypes(payload, Object.keys(reply.shape)), args: cursorFieldTypes(args, mcp ? Object.keys(mcpArgs.shape) : []),
    issues: [...issuesOf("event", toolEvent.safeParse(event)), ...issuesOf("metadata", toolMetadata.safeParse(metadata)),
      ...(payload === undefined ? [] : issuesOf("payload", reply.safeParse(payload))),
      ...(mcp && args !== undefined ? issuesOf("mcp_args", mcpArgs.safeParse(args)) : [])],
  };
};

interface Usage {
  readonly input_tokens?: number;
  readonly output_tokens: number;
  readonly cache_read_input_tokens?: number;
  readonly cache_creation_input_tokens?: number;
}
const usageOf = ({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }: z.infer<typeof result>["usage"]): Usage =>
  ({ input_tokens: inputTokens, output_tokens: outputTokens, cache_read_input_tokens: cacheReadTokens,
    cache_creation_input_tokens: cacheWriteTokens });

type StreamError = Extract<CursorErrorCode, "run_failed" | "sign_in_source" | "tool_not_allowed" |
  "builtin_result_not_denied" | "denied_builtin_limit">;
export type CursorStreamStop = { readonly type: "tool_use" | "max_tokens" } |
  { readonly type: "error"; readonly code: StreamError; readonly event: (typeof CURSOR_ERRORS)[StreamError]["event"] };

interface Clock {
  readonly now: () => number;
  readonly after: (ms: number, fire: () => void) => () => void;
}
const clock: Clock = {
  now: () => performance.now(),
  after: (ms, fire) => { const timer = setTimeout(fire, ms); return () => clearTimeout(timer); },
};

interface CursorStreamOptions {
  readonly model: string;
  readonly maxOutputTokens: number;
  readonly toolCallWindowMs: number;
  readonly toolNames: ReadonlySet<string>;
  readonly stopOnBuiltinTool?: boolean;
  /** Probe mode only: the path that refused a tool event. */
  readonly onToolRefusal?: (fact: CursorToolRefusal) => void;
  /** Probe mode only: the stream check that ended the run with `run_failed`. */
  readonly onStreamRefusal?: (fact: CursorStreamRefusal) => void;
  readonly expectedChatId?: string;
  /** Ask the process owner to stop the group. The owner logs only the fixed error event. */
  readonly stop: (stop: CursorStreamStop) => void;
  /** Hold success frames until the process owner verifies the exit. */
  readonly holdFinalFrame?: (frame: string) => void;
  readonly clock?: Clock;
}

type StopReason = "end_turn" | "tool_use" | "max_tokens";
interface ToolUse { readonly id: string; readonly name: string }
interface ToolDraft extends ToolUse { readonly inputJson: string }
interface CursorTurn {
  readonly full: boolean;
  readonly stopReason: StopReason;
  readonly usage: Usage;
  readonly tools: readonly ToolUse[];
  readonly lateSiblingNames: readonly string[];
}

type Line = Result<unknown, "run_failed">;
const badLine = err("run_failed" as const);
const decode = (bytes: Buffer, decoder: TextDecoder): Line | undefined => {
  try {
    const text = decoder.decode(bytes);
    if (text.trim() === "") return;
    return ok(JSON.parse(text) as unknown);
  } catch {
    return badLine;
  }
};

/** Check bytes before each copy. Keep only a fragment of the current line between writes. */
const createLineParser = (): Transform => {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let fragment = Buffer.alloc(0);
  let size = 0;
  let lines = 0;
  let failed = false;
  const fail = (stream: Transform): void => {
    failed = true;
    fragment = Buffer.alloc(0);
    stream.push(badLine);
  };
  const emit = (stream: Transform, bytes: Buffer): void => {
    if (++lines > MAX_LINES) { fail(stream); return; }
    const line = decode(bytes, decoder);
    if (line === undefined) return;
    if (line.ok) stream.push(line);
    else fail(stream);
  };
  return new Transform({
    readableObjectMode: true,
    transform(chunk: Buffer, _encoding, done) {
      for (let from = 0; !failed && from < chunk.length;) {
        const newline = chunk.indexOf(0x0a, from);
        const end = newline < 0 ? chunk.length : newline;
        const length = end - from;
        if (size + length > LINE_CAP) { fail(this); break; }
        if (size === 0 && newline >= 0) {
          emit(this, chunk.subarray(from, end));
        } else {
          if (fragment.length < size + length) {
            const next = Buffer.allocUnsafe(Math.min(LINE_CAP, Math.max(4096, fragment.length * 2, size + length)));
            fragment.copy(next, 0, 0, size);
            fragment = next;
          }
          chunk.copy(fragment, size, from, end);
          size += length;
          if (newline >= 0) {
            emit(this, fragment.subarray(0, size));
            size = 0;
          }
        }
        from = end + 1;
      }
      done();
    },
    flush(done) {
      if (!failed && size > 0) emit(this, fragment.subarray(0, size));
      fragment = Buffer.alloc(0);
      done();
    },
  });
};

/** JSON.parse can produce non-finite numbers and objects too deep to serialize. Do not alter the input. */
const serializeInput = (input: Record<string, unknown>): Result<string, "tool_not_allowed"> => {
  let finite = true;
  try {
    const json = JSON.stringify(input, (_key, value: unknown) => {
      if (typeof value === "number" && !Number.isFinite(value)) finite = false;
      return value;
    });
    return finite ? ok(json) : err("tool_not_allowed");
  } catch {
    return err("tool_not_allowed");
  }
};

/** Compose [stdout, parser, translator]. Frames use object mode to keep each SSE frame intact. */
export const createCursorStream = (options: CursorStreamOptions) => {
  const { now, after } = options.clock ?? clock;
  const pendingBuiltins = new Map<string, Builtin>();
  const tools: ToolDraft[] = [];
  const toolIds = new Set<string>();
  let chatId: string | undefined;
  let usage: Usage | undefined;
  let outcome: Result<CursorTurn, StreamError> | undefined;
  let outputChars = 0;
  let unknownEvents = 0;
  let interactionQueries = 0;
  let denied = 0;
  const lateSiblingNames: string[] = [];
  let toolInputBytes = 0;
  let messageStarted = false;
  let textOpen = false;
  let deadline: number | undefined;
  let deadlineReached = false;
  let cancelAlarm: (() => void) | undefined;

  const emit = (frame: { readonly type: string } & Readonly<Record<string, unknown>>, final = false): void => {
    const wire = `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`;
    if (final && options.holdFinalFrame !== undefined) options.holdFinalFrame(wire);
    else translator.push(wire);
  };
  const startMessage = (final = false): void => {
    if (messageStarted) return;
    messageStarted = true;
    emit({ type: "message_start", message: { id: `msg_cursor_${randomBytes(16).toString("hex")}`, type: "message", role: "assistant",
      model: options.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } }, final);
  };
  const complete = (reason: StopReason, finalUsage: Usage): void => {
    startMessage(true);
    if (textOpen) emit({ type: "content_block_stop", index: 0 }, true);
    const calls = reason === "tool_use" ? tools : [];
    const indexOffset = textOpen ? 1 : 0;
    for (const [order, { id, name, inputJson }] of calls.entries()) {
      const index = indexOffset + order;
      emit({ type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } }, true);
      emit({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: inputJson } }, true);
      emit({ type: "content_block_stop", index }, true);
    }
    emit({ type: "message_delta", delta: { stop_reason: reason, stop_sequence: null }, usage: finalUsage }, true);
    emit({ type: "message_stop" }, true);
    outcome = ok({ full: reason !== "max_tokens", stopReason: reason, usage: finalUsage,
      tools: calls.map(({ id, name }) => ({ id, name })), lateSiblingNames: [...lateSiblingNames] });
  };
  const clearAlarm = (): void => { cancelAlarm?.(); cancelAlarm = undefined; };
  const fail = (code: StreamError): void => {
    clearAlarm();
    outcome = err(code);
    const { type, text, event } = CURSOR_ERRORS[code];
    options.stop({ type: "error", code, event });
    translator.push(toAnthropicErrorSse(type, text));
  };
  const failRun = (check: CursorStreamCheck, error?: z.ZodError): void => {
    options.onStreamRefusal?.({ check, ...issueFact(error?.issues[0]) });
    fail("run_failed");
  };
  const requireBuiltinDenials = (): boolean => {
    if (pendingBuiltins.size === 0) return true;
    fail("builtin_result_not_denied");
    return false;
  };
  const estimate = (): Usage => ({ output_tokens: Math.ceil(outputChars / CHARS_PER_TOKEN) });
  const account = (chars: number): boolean => {
    outputChars += chars;
    if (outputChars < options.maxOutputTokens * CHARS_PER_TOKEN) return true;
    if (!requireBuiltinDenials()) return false;
    clearAlarm();
    options.stop({ type: "max_tokens" });
    complete("max_tokens", estimate());
    return false;
  };
  const endWindow = (): void => {
    if (deadlineReached) return;
    deadlineReached = true;
    if (requireBuiltinDenials()) {
      clearAlarm();
      options.stop({ type: "tool_use" });
    }
  };

  const refuseTool = (fact: RefusalPath, event: unknown): void => {
    if (options.onToolRefusal !== undefined) options.onToolRefusal({ ...fact, shape: toolShape(event) });
    fail("tool_not_allowed");
  };
  const watchBuiltin = (kind: Builtin, id: string, subtype: "started" | "completed", payload: unknown, event: unknown): void => {
    if (subtype === "started") {
      if (!started.safeParse(payload).success || pendingBuiltins.has(id) || pendingBuiltins.size >= MAX_CONTENT_BLOCKS) {
        refuseTool(refusalFact("builtin_started", [kind]), event);
      } else pendingBuiltins.set(id, kind);
      return;
    }
    const reply = completed.safeParse(payload);
    if (pendingBuiltins.get(id) !== kind || !reply.success || !denials[kind].safeParse(reply.data.result).success) {
      fail("builtin_result_not_denied");
      return;
    }
    pendingBuiltins.delete(id);
    if (++denied >= CURSOR_MAX_DENIED_BUILTIN_ATTEMPTS) fail("denied_builtin_limit");
  };
  const watchTool = (event: unknown): void => {
    const parsed = toolEvent.safeParse(event);
    if (!parsed.success) { refuseTool(refusalFact("event_shape", [], parsed.error), event); return; }
    const { subtype, tool_call: { toolCallId, startedAtMs, completedAtMs, hookAdditionalContexts, ...kinds } } = parsed.data;
    const metadata = toolMetadata.safeParse({ toolCallId, startedAtMs, completedAtMs, hookAdditionalContexts });
    const [kind, extra] = Object.keys(kinds);
    if (!metadata.success) { refuseTool(refusalFact("metadata", [], metadata.error), event); return; }
    if (kind === undefined || extra !== undefined) { refuseTool(refusalFact("kind_count", Object.keys(kinds)), event); return; }
    const id = metadata.data.toolCallId;
    if (isBuiltin(kind)) {
      if (options.stopOnBuiltinTool) refuseTool(refusalFact("builtin", [kind]), event);
      else watchBuiltin(kind, id, subtype, kinds[kind], event);
      return;
    }
    const payload = (subtype === "started" ? started : completed).safeParse(kinds[kind]);
    if (!payload.success) { refuseTool(refusalFact("payload", [kind], payload.error), event); return; }
    if (kind === "getMcpToolsToolCall") {
      const lookup = lookupArgs.safeParse(payload.data.args);
      if (!lookup.success) refuseTool(refusalFact("lookup_server", [], lookup.error), event);
      return;
    }
    if (kind !== "mcpToolCall") { refuseTool(refusalFact("unknown_kind", [kind]), event); return; }
    const args = mcpArgs.safeParse(payload.data.args);
    if (!args.success) { refuseTool(refusalFact("mcp_args", [], args.error), event); return; }
    if (!options.toolNames.has(args.data.toolName)) { refuseTool(refusalFact("mcp_tool_name", [args.data.toolName]), event); return; }
    if (subtype === "completed") return;
    if (deadlineReached) {
      if (lateSiblingNames.length >= MAX_CONTENT_BLOCKS) refuseTool(refusalFact("late_cap"), event);
      else lateSiblingNames.push(args.data.toolName);
      return;
    }
    const input = serializeInput(args.data.args);
    if (!input.ok || toolIds.has(id) || tools.length >= MAX_CONTENT_BLOCKS - 1) { refuseTool(refusalFact("mcp_input"), event); return; }
    if (!account(input.value.length)) return;
    toolInputBytes += Buffer.byteLength(input.value);
    if (toolInputBytes > LINE_CAP) { failRun("tool_input"); return; }
    toolIds.add(id);
    tools.push({ id: `toolu_${randomBytes(16).toString("hex")}`, name: args.data.toolName, inputJson: input.value });
    if (deadline === undefined) {
      deadline = now() + options.toolCallWindowMs;
      cancelAlarm = after(options.toolCallWindowMs, endWindow);
    }
  };

  const accept = (line: Line): void => {
    if (outcome !== undefined) return;
    if (!line.ok) { failRun("line"); return; }
    if (!deadlineReached && deadline !== undefined && now() >= deadline) {
      endWindow();
      if (outcome !== undefined) return;
    }
    const event = envelope.safeParse(line.value);
    if (!event.success) { failRun("envelope", event.error); return; }
    const { type } = event.data;
    if (type === "user") return;
    if (type === "interaction_query") { interactionQueries++; return; }
    if (type === "system") {
      const parsed = init.safeParse(line.value);
      if (!parsed.success) { failRun("init", parsed.error); return; }
      if (chatId !== undefined) { failRun("init_repeat"); return; }
      if (parsed.data.apiKeySource !== "login") { fail("sign_in_source"); return; }
      if (options.expectedChatId !== undefined && parsed.data.session_id !== options.expectedChatId) { failRun("resume_chat"); return; }
      chatId = parsed.data.session_id;
      return;
    }
    if (type !== "tool_call" && type !== "assistant" && type !== "thinking" && type !== "result") {
      if (Object.hasOwn(event.data, "tool_call")) { refuseTool(refusalFact("unknown_event", [type]), line.value); return; }
      unknownEvents++;
      return;
    }
    const eventChat = event.data["session_id"];
    if (chatId === undefined || (eventChat !== undefined && eventChat !== chatId) || usage !== undefined) {
      failRun("chat_order");
      return;
    }
    if (type === "tool_call") { watchTool(line.value); return; }
    if (deadlineReached) return;
    if (type === "result") {
      if (!requireBuiltinDenials()) return;
      const parsed = result.safeParse(line.value);
      if (!parsed.success) { failRun("result", parsed.error); return; }
      usage = usageOf(parsed.data.usage);
      return;
    }
    if (type === "thinking") {
      const parsed = thinking.safeParse(line.value);
      if (!parsed.success) { failRun("thinking", parsed.error); return; }
      if (parsed.data.subtype === "delta" && parsed.data.text === undefined) { failRun("thinking"); return; }
      if (parsed.data.subtype === "delta") account(parsed.data.text?.length ?? 0);
      return;
    }
    // The CLI emits an opaque full message after the deltas. Only deltas enter the content path.
    if (!Object.hasOwn(event.data, "timestamp_ms")) return;
    const parsed = assistant.safeParse(line.value);
    if (!parsed.success) { failRun("assistant", parsed.error); return; }
    const text = parsed.data.message.content.map((part) => part.text).join("");
    if (text === "") return;
    startMessage();
    if (!textOpen) {
      textOpen = true;
      emit({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    }
    emit({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
    account(text.length);
  };

  const translator = new Transform({
    objectMode: true,
    transform(line: Line, _encoding, done) { accept(line); done(); },
    flush(done) {
      if (outcome !== undefined || !requireBuiltinDenials()) { done(); return; }
      // Return held calls only when the relay requested the stop before stdout closed.
      if (deadlineReached) complete("tool_use", usage ?? estimate());
      else if (usage === undefined) failRun("no_result");
      else if (deadline !== undefined) failRun("tool_window");
      else complete("end_turn", usage);
      done();
    },
    destroy(cause, done) { clearAlarm(); done(cause); },
  });
  return {
    parser: createLineParser(), translator,
    outcome: () => outcome,
    stats: () => ({ chatId, outputChars, unknownEvents, interactionQueries }),
  };
};
