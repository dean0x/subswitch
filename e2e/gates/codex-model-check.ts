import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { request, type Server, type ServerResponse } from "node:http";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { aggregateFrames, createSseParser, type SseEvent } from "../../src/codex-response.js";
import { DEFAULT_PORT, loadConfig } from "../../src/config.js";
import { toAnthropicErrorBody } from "../../src/errors.js";
import { isPlainObject } from "../../src/plain-object.js";
import { readBoundedBody, respondJson } from "../../src/provider-transport.js";
import { err, ok, type Result } from "../../src/result.js";
import { buildDeps, createProxyServer, listenServer, type ServerDeps } from "../../src/server.js";
import type { ProviderHandler } from "../../src/provider-handler.js";
import {
  CODEX_CHECK_MODEL_IDS, CODEX_RESPONSES_URL, CODEX_USER_AGENT_NAME, ERROR_TEXT_BYTES, MAX_REPLY_BYTES, MAX_STAGE_REQUESTS,
  READ_FIXTURE_PATH, REPLY_FAILURE_CODES, REQUEST_MS, RUN_MS, VERSION_PATTERN,
  classifyError, createLedger, linkToolResult, stagePhrase, toolUseFact,
  type ModelId, type ReplyFailure, type RunFailure, type Slot, type StageResult, type StageVariant, type TurnObservation,
} from "./codex-model-ledger.js";
import {
  answerFit, anthropicStub, askLine, close, confirmLive, createReadFixture, freePort, parseArguments, privateFolder,
  type GateIO, type LiveArguments,
} from "./live-check-shared.js";
import { reply as fakeReply, type ReplyContent, type ReplyTerminal } from "./redirect-live-fake-upstream.js";

const HOST = "127.0.0.1";
const STUB_URL = `http://${HOST}:1`;
const MESSAGES_PATH = "/v1/messages";
const SIGN_IN_FIXTURE = "fabricated.json";
const STATUS_PROMPT = "Reply with OK. Do not use tools.";
const READ_PROMPT = `Call Read once on ${READ_FIXTURE_PATH}. Then reply with only the name field.`;
const READ_ARGS = { file_path: READ_FIXTURE_PATH };
const READ_TOOL = { name: "Read", description: "Read the probe fixture.", input_schema: {
  type: "object", properties: { file_path: { type: "string", enum: [READ_FIXTURE_PATH] } },
  required: ["file_path"], additionalProperties: false,
} };
const LOCAL_REFUSAL = "The Codex model check refused the request.";
const SIGNALS = ["SIGINT", "SIGTERM"] as const;
const EMPTY = Buffer.alloc(0);
const logger = { log: () => {} };
const MAX_SEQUENCE_SENDS = 7;
const EVENT_STREAM = "text/event-stream";
const MAX_RAW_CONTENT_TYPE = 100;
const PRINTABLE_ASCII = /^[\x20-\x7E]*$/;
const versionSchema = z.string().regex(VERSION_PATTERN);
const refusalSchema = z.enum(["auth", "model", "shape", "slot", "provider", "destination", "wire", "redirect"]);
const terminalSchema = z.enum(["completed", "incomplete", "failed", "eof"]);
const nextSchema = z.enum(["row_a", "raised_run", "row_b", "row_c", "stop"]);
const count = (max: number) => z.number().int().min(0).max(max);
const mediaTypeSchema = z.string().regex(/^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/);
const knownMedia = z.enum([EVENT_STREAM, "application/json", "text/plain", "text/html", "application/octet-stream", "application/problem+json"]);
const contentTypeSchema = z.union([knownMedia, z.enum(["other", "missing", "invalid"])]);
// Preserve case and spacing only for known media types and the standard UTF-8 parameter.
const knownMediaItem = (item: string): boolean => {
  const [type, ...params] = item.toLowerCase().split(";");
  if (!knownMedia.safeParse(type?.trim()).success) return false;
  return params.length === 0 || (params.length === 1 && /^charset *= *(?:utf-8|"utf-8")$/.test(params[0]?.trim() ?? ""));
};
const rawMediaSchema = z.string().refine(value => value.length <= MAX_RAW_CONTENT_TYPE && PRINTABLE_ASCII.test(value) &&
  (value === "" || value.split(",").every(knownMediaItem)));
const resultSchema = z.strictObject({
  model: z.enum(CODEX_CHECK_MODEL_IDS), sent: count(2),
  status: count(599).nullable(), contentType: contentTypeSchema.nullable(),
  contentTypeRaw: z.union([rawMediaSchema, z.enum(["other", "missing", "unprintable", "over_limit"])]).nullable(),
  streamed: z.boolean(), terminal: terminalSchema.nullable(), toolCall: z.boolean().nullable(),
  answer: z.enum(["exact", "contained", "too_long", "absent"]).nullable(),
  outcome: z.enum(["pass", "confirmed_refusal", "inconclusive", "not_sent"]),
  code: z.enum(["model_unsupported", "client_version", "other_4xx", ...REPLY_FAILURE_CODES,
    "local_refusal", "missing", "gate", "cleanup", "evidence", "http_status", "incomplete_stream", "wrong_tool",
    "unlinked_result", "another_tool", "answer_missing"]).nullable(),
  floorVersion: versionSchema.nullable(), cutoff: z.enum(["bytes", "time"]).nullable(),
});
export const reportSchema = z.strictObject({
  schemaVersion: z.literal(1), mode: z.enum(["live", "dry-run"]), stage: z.union([z.literal(1), z.literal(2)]),
  variant: z.enum(["default", "raised"]), uaVersion: versionSchema,
  predecessor: z.string().regex(/^codex-models-default-[a-zA-Z0-9]{6}$/).nullable(),
  success: z.boolean(), failure: z.enum(["gate", "cleanup", "evidence", "inconclusive", "sign_in_missing", "anthropic_called"]).nullable(),
  results: z.array(resultSchema).max(3), codexRequests: count(MAX_STAGE_REQUESTS), checkRequests: count(MAX_SEQUENCE_SENDS),
  codexAttempts: count(MAX_STAGE_REQUESTS + 1), anthropicCalls: count(MAX_STAGE_REQUESTS + 1),
  refusals: z.array(refusalSchema).max(refusalSchema.options.length), next: nextSchema, cleanupOk: z.boolean(),
});

type Refusal = z.infer<typeof refusalSchema>;
type Ledger = ReturnType<typeof createLedger>;
type StageFile = { readonly folder: string; readonly result: StageResult };
type MainIO = GateIO & { out(line: string): void };
type Next = z.infer<typeof nextSchema>;
type OutcomeEvidence = z.infer<typeof resultSchema>;
type ReadFailure = "cutoff_time" | "cutoff_bytes" | "empty_chunk" | "read_error";
type ByteReply = Result<Buffer, ReadFailure>;

/** Retain at most the byte allowance. Cancel the reader on the first excess byte or deadline. */
async function readBytes(body: NonNullable<Response["body"]>, max: number, signal: AbortSignal): Promise<ByteReply> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const cancel = () => { void reader?.cancel().catch(() => {}); };
  try {
    reader = body.getReader();
    signal.addEventListener("abort", cancel, { once: true });
    const parts: Uint8Array[] = [];
    let bytes = 0;
    for (let i = 0; i <= max; i++) {
      if (signal.aborted) return err("cutoff_time");
      const { done, value } = await reader.read();
      if (signal.aborted) return err("cutoff_time");
      if (done) return ok(Buffer.concat(parts, bytes));
      if (value.byteLength === 0) return err("empty_chunk");
      bytes += value.byteLength;
      if (bytes > max) return err("cutoff_bytes");
      parts.push(value);
    }
    return err("cutoff_bytes");
  } catch {
    return err(signal.aborted ? "cutoff_time" : "read_error");
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader?.releaseLock();
  }
}

const objectJson = (text: string): Record<string, unknown> | undefined => {
  try {
    const raw: unknown = JSON.parse(text);
    return isPlainObject(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
};

const parseFrames = async (body: Buffer, createParser = createSseParser): Promise<SseEvent[]> => {
  const parser = createParser(MAX_REPLY_BYTES);
  const frames: SseEvent[] = [];
  parser.on("data", (event: SseEvent) => frames.push(event));
  await new Promise<void>((resolve, reject) => {
    parser.once("error", reject);
    parser.once("end", resolve);
    parser.end(body);
  });
  return frames;
};

const upstreamTerminal = (frames: readonly SseEvent[]): ReplyTerminal => {
  let terminal: ReplyTerminal = "eof";
  for (const frame of frames) {
    const payload = objectJson(frame.data);
    const type = payload?.["type"];
    if (typeof type !== "string" || (frame.event !== undefined && frame.event !== type) || terminal !== "eof") return "failed";
    if (type === "error") return "failed";
    if (type === "response.incomplete") terminal = "incomplete";
    if (type === "response.failed") terminal = "failed";
    if (type === "response.completed") {
      const response = payload?.["response"];
      terminal = isPlainObject(response) && response["status"] === "completed" ? "completed" : "failed";
    }
  }
  return terminal;
};

type TransportFact = Exclude<TurnObservation, { readonly kind: "stream" }> |
  { readonly kind: "upstream_stream"; readonly terminal: ReplyTerminal };
interface WireTurn {
  readonly slot: Slot;
  readonly continuation?: { readonly id: string; readonly value: string };
  status: number | null;
  contentType: OutcomeEvidence["contentType"];
  contentTypeRaw: OutcomeEvidence["contentTypeRaw"];
  fact: TransportFact;
}
interface TransportOptions {
  readonly signal: AbortSignal;
  readonly variant: StageVariant;
  readonly send: typeof fetch;
  readonly pending: () => WireTurn | undefined;
  readonly reserve: () => boolean;
  readonly refuse: (code: Refusal) => void;
  readonly requestMs?: number;
  readonly replyBytes?: number;
  readonly createParser?: typeof createSseParser;
}
const refusedReply = () => new Response(null, { status: 502 });
const failReply = (turn: WireTurn, signal: AbortSignal, kind: ReplyFailure): Response => {
  turn.fact = { kind: signal.aborted ? "cutoff_time" : kind };
  return refusedReply();
};
const userAgent = (variant: StageVariant) => `${CODEX_USER_AGENT_NAME}/${variant.version}`;

function rawContentType(header: string): string {
  if (!PRINTABLE_ASCII.test(header)) return "unprintable";
  if (header.length > MAX_RAW_CONTENT_TYPE) return "over_limit";
  return rawMediaSchema.safeParse(header).success ? header : "other";
}

function normalizeContentType(header: string): z.infer<typeof contentTypeSchema> {
  let first: z.infer<typeof contentTypeSchema> = "invalid";
  let start = 0;
  let quoted = false;
  for (let end = 0; end <= header.length; end++) {
    const char = header[end];
    // A comma inside a quoted parameter does not start a new item.
    if (char === '"') quoted = !quoted;
    if (quoted && char === "\\" && end + 1 < header.length) {
      end++;
      continue;
    }
    if (end < header.length && (char !== "," || quoted)) continue;
    const media = mediaTypeSchema.safeParse(header.slice(start, end).split(";", 1)[0]?.trim().toLowerCase());
    if (media.success) {
      if (media.data === EVENT_STREAM) return EVENT_STREAM;
      if (first === "invalid") first = knownMedia.safeParse(media.data).data ?? "other";
    }
    start = end + 1;
  }
  return first;
}

function validLink(input: unknown, continuation: WireTurn["continuation"]): boolean {
  if (!Array.isArray(input)) return false;
  const items = input.filter(isPlainObject);
  if (items.length !== input.length) return false;
  const calls = items.filter(item => item["type"] === "function_call");
  const outputs = items.filter(item => item["type"] === "function_call_output");
  if (continuation === undefined) return calls.length === 0 && outputs.length === 0;
  return calls.length === 1 && calls[0]?.["name"] === "Read" && calls[0]["call_id"] === continuation.id &&
    linkToolResult(continuation.id, outputs.map(item => typeof item["call_id"] === "string" ? item["call_id"] : "")) &&
    outputs[0]?.["output"] === continuation.value;
}

async function captureReply(response: Response, turn: WireTurn, signal: AbortSignal,
  { variant, replyBytes: max = MAX_REPLY_BYTES, createParser }: Pick<TransportOptions, "variant" | "replyBytes" | "createParser">): Promise<Response> {
  if (!response.ok) {
    const read = await readBoundedBody(response.body, Math.min(max, ERROR_TEXT_BYTES), signal).then(ok, () => err("read_error" as const));
    if (!read.ok) return failReply(turn, signal, read.error);
    const { text, complete, truncated } = read.value;
    turn.fact = signal.aborted ? { kind: "cutoff_time" } : truncated ? { kind: "cutoff_bytes" } : {
      kind: "http_error", status: response.status,
      error: classifyError(Buffer.from(text), complete && !text.includes("�"), turn.slot.model, variant.version),
    };
    return response.status < 200 || response.status === 401 ? refusedReply() : new Response(null, { status: response.status });
  }
  if (turn.contentType !== EVENT_STREAM && turn.contentType !== "missing") {
    void response.body?.cancel().catch(() => {});
    return failReply(turn, signal, "not_event_stream");
  }
  if (response.body === null) return failReply(turn, signal, "no_body");
  const body = await readBytes(response.body, max, signal);
  if (!body.ok) return failReply(turn, signal, body.error);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(body.value);
  } catch {
    return failReply(turn, signal, "decode_error");
  }
  // The SSE parser can flush an unterminated tail. Do not count that tail as a terminal frame.
  const lf = text.lastIndexOf("\n\n");
  const crlf = text.lastIndexOf("\n\r\n");
  const boundary = Math.max(lf < 0 ? 0 : lf + 2, crlf < 0 ? 0 : crlf + 3);
  const frames = await parseFrames(Buffer.from(text.slice(0, boundary)), createParser).then(ok, () => err("sse_parse_error" as const));
  if (!frames.ok) return failReply(turn, signal, frames.error);
  if (signal.aborted) return failReply(turn, signal, "cutoff_time");
  const terminal = upstreamTerminal(frames.value);
  turn.fact = { kind: "upstream_stream", terminal: terminal === "completed" && text.slice(boundary).trim() !== "" ? "failed" : terminal };
  return new Response(new Uint8Array(body.value), { status: response.status, headers: { "content-type": EVENT_STREAM } });
}

export const createTransport = (options: TransportOptions): typeof fetch => async (url, init) => {
  const reject = (code: Refusal) => { options.refuse(code); return refusedReply(); };
  if (url !== CODEX_RESPONSES_URL || init?.method !== "POST") return reject("destination");
  if (options.signal.aborted || init.signal?.aborted) return refusedReply();
  const turn = options.pending();
  if (turn === undefined) return reject("slot");
  try {
    const body = typeof init.body === "string" ? objectJson(init.body) : undefined;
    const headers = new Headers(init.headers);
    if (body?.["model"] !== turn.slot.model || headers.get("user-agent") !== userAgent(options.variant) ||
      headers.get("originator") !== CODEX_USER_AGENT_NAME || !validLink(body["input"], turn.continuation)) return reject("wire");
    if (!options.reserve()) return reject("slot");
    const timeout = AbortSignal.timeout(options.requestMs ?? REQUEST_MS);
    const signal = AbortSignal.any([options.signal, timeout, ...(init.signal ? [init.signal] : [])]);
    let response: Response;
    try {
      response = await options.send(CODEX_RESPONSES_URL, { ...init, redirect: "error", signal });
    } catch {
      return failReply(turn, signal, "transport_failure");
    }
    turn.status = response.status;
    const header = response.headers.get("content-type");
    if (header === null) {
      turn.contentType = "missing";
      turn.contentTypeRaw = "missing";
    } else {
      turn.contentType = normalizeContentType(header);
      turn.contentTypeRaw = rawContentType(header);
    }
    if (response.redirected || (response.status >= 300 && response.status < 400)) {
      void response.body?.cancel().catch(() => {});
      return reject("redirect");
    }
    return await captureReply(response, turn, signal, options);
  } catch {
    return reject("wire");
  }
};

interface LocalReply {
  readonly status: number;
  readonly streamed: boolean;
  readonly body: Result<Buffer, ReadFailure | "transport_failure">;
}
const localRequest = (port: number, credential: string, body: Buffer, signal: AbortSignal): Promise<LocalReply> =>
  new Promise(resolve => {
    const req = request({ host: HOST, port, path: MESSAGES_PATH, method: "POST", signal, agent: false,
      headers: { authorization: credential, "content-type": "application/json", "content-length": body.length },
    }, res => {
      const streamed = res.headers["content-type"]?.split(";", 1)[0]?.trim() === "text/event-stream";
      void readBytes(Readable.toWeb(res) as NonNullable<Response["body"]>, MAX_REPLY_BYTES, signal)
        .then(result => resolve({ status: res.statusCode ?? 0, streamed, body: result }));
    });
    req.on("error", () => resolve({ status: 0, streamed: false, body: err(signal.aborted ? "cutoff_time" : "transport_failure") }));
    req.end(body);
  });

interface DryReply {
  readonly slot: Slot;
  readonly variant: StageVariant;
  readonly redirect: RequestInit["redirect"];
  readonly signal: AbortSignal | null | undefined;
  reply(content?: ReplyContent, terminal?: ReplyTerminal): Response;
}
export interface DryOptions {
  readonly admission?: "credential" | "model" | "body" | "provider" | "claimed" | "extra";
  readonly reply?: (input: DryReply) => Response | Promise<Response>;
  readonly replyBytes?: number;
  readonly requestMs?: number;
  readonly createParser?: typeof createSseParser;
  readonly expiring?: boolean;
}
const isRoundTrip = (model: ModelId) => model === "gpt-6.1-terra" || model === "gpt-6.2-sol";
const modelBody = (slot: Slot, assistant?: readonly Record<string, unknown>[], continuation?: WireTurn["continuation"]) => {
  const tools = isRoundTrip(slot.model);
  const user = { role: "user", content: tools ? READ_PROMPT : STATUS_PROMPT };
  return Buffer.from(JSON.stringify({ model: slot.model, stream: true, max_tokens: 256,
    ...(tools ? { tools: [READ_TOOL] } : {}),
    messages: assistant === undefined || continuation === undefined ? [user] : [user, { role: "assistant", content: assistant },
      { role: "user", content: [{ type: "tool_result", tool_use_id: continuation.id, content: continuation.value }] }],
  }));
};
const fakeSend = (dry: DryOptions, variant: StageVariant, slot: Slot, access: string, answer: string): typeof fetch => async (_url, init) => {
  const headers = new Headers(init?.headers);
  if (headers.get("authorization") !== `Bearer ${access}` || headers.get("chatgpt-account-id") !== "dry-run" ||
    headers.get("user-agent") !== userAgent(variant)) return new Response(null, { status: 500 });
  const wire = typeof init?.body === "string" ? objectJson(init.body) : undefined;
  if (wire?.["model"] !== slot.model || !Array.isArray(wire["input"])) return new Response(null, { status: 500 });
  if (slot.turn === 2 && !validLink(wire["input"], { id: "call_dry_tool", value: `1\t${JSON.stringify({ name: answer })}` })) {
    return new Response(null, { status: 500 });
  }
  const defaultContent = isRoundTrip(slot.model) && slot.turn === 1 ? { call: { name: "Read", args: READ_ARGS } }
    : { text: slot.turn === 2 ? answer : "OK" };
  const reply = (content: ReplyContent = defaultContent, terminal: ReplyTerminal = "completed") => fakeReply(slot.model, content, terminal);
  return dry.reply?.({ slot, variant, reply, redirect: init?.redirect, signal: init?.signal }) ?? reply();
};

interface Pending extends WireTurn {
  readonly body: Buffer;
  claimed: boolean;
  reservation?: Extract<ReturnType<Ledger["reserve"]>, { readonly ok: true }>["value"];
}
interface StageIO {
  readonly ledger: Ledger;
  readonly variant: StageVariant;
  readonly signal: AbortSignal;
  readonly credential: string;
  readonly refusals: Set<Refusal>;
  readonly turns: (Readonly<Pick<WireTurn, "slot" | "status" | "contentType" | "contentTypeRaw">> &
    { readonly observed: TurnObservation })[];
  pending?: Pending;
  attempts: number;
  anthropicCalls: number;
}

function probeServer(deps: ServerDeps, stage: StageIO, duplicate?: () => Promise<LocalReply>): Server {
  deps.forwardAnthropic.close?.();
  const deny = (res: ServerResponse, reason: Refusal) => {
    stage.refusals.add(reason);
    respondJson(res, 400, toAnthropicErrorBody("invalid_request_error", LOCAL_REFUSAL));
    return undefined;
  };
  const blocked: ProviderHandler = { handleMessages: async (_req, res) => deny(res, "provider"),
    handleCountTokens: (_req, res) => deny(res, "provider") };
  const codex = deps.providers.codex;
  return createProxyServer({ ...deps, forwardAnthropic: anthropicStub(() => { stage.anthropicCalls++; }, LOCAL_REFUSAL, LOCAL_REFUSAL),
    providers: { together: blocked, kimi: blocked, gemini: deps.providers.gemini, cursor: blocked, zai: blocked, agy: blocked, ollama: blocked, devin: blocked, codex: {
      ...codex, handleCountTokens: blocked.handleCountTokens,
      async handleMessages(req, res, raw, parsed, model, options) {
        if (req.headers.authorization !== stage.credential) return deny(res, "auth");
        const pending = stage.pending;
        const open = stage.ledger.nextSlot();
        if (pending === undefined || pending.claimed || open === undefined || stage.signal.aborted) return deny(res, "slot");
        if (model !== open.model) return deny(res, "model");
        if (!raw.equals(pending.body)) return deny(res, "shape");
        pending.claimed = true;
        // In this dry case, give the duplicate a chance before the first request reads the file.
        if (duplicate !== undefined && stage.attempts === 0 && !localRefused(await duplicate())) return deny(res, "wire");
        return codex.handleMessages(req, res, raw, parsed, model, options);
      },
    } },
  });
}

const localRefused = (reply: LocalReply): boolean => reply.status === 400 && reply.body.ok &&
  reply.body.value.toString() === toAnthropicErrorBody("invalid_request_error", LOCAL_REFUSAL);
const reserveSend = (stage: StageIO): boolean => {
  const turn = stage.pending;
  if (!turn?.claimed || turn.reservation !== undefined || stage.ledger.sent >= MAX_SEQUENCE_SENDS) return false;
  const reserved = stage.ledger.reserve(turn.slot.model, turn.slot.turn);
  if (!reserved.ok) return false;
  turn.reservation = reserved.value;
  return true;
};

async function translated(reply: LocalReply, turn: Pending, answer: string): Promise<{
  readonly observed: TurnObservation; readonly content?: readonly Record<string, unknown>[]; readonly callId?: string;
}> {
  if (turn.fact.kind !== "upstream_stream") return { observed: turn.fact };
  const { terminal } = turn.fact;
  if (!reply.body.ok) return { observed: { kind: reply.body.error } };
  const frames = reply.status === 200 && reply.streamed ? await parseFrames(reply.body.value) : [];
  const assembled = aggregateFrames(frames.map(frame => `data: ${frame.data}`), "codex");
  const message = assembled.ok && assembled.value.kind === "message" ? assembled.value.message : undefined;
  const content = Array.isArray(message?.["content"]) ? message["content"].filter(isPlainObject) : [];
  const calls = content.filter(block => block["type"] === "tool_use");
  const toolUse = toolUseFact(calls.map(block => ({ name: typeof block["name"] === "string" ? block["name"] : "", input: block["input"] })));
  const stop = message?.["stop_reason"];
  const text = content.map(block => block["type"] === "text" && typeof block["text"] === "string" ? block["text"] : "").join("");
  const id = calls[0]?.["id"];
  const messageStop = message !== undefined && frames.at(-1)?.event === "message_stop";
  return { observed: { kind: "stream", status: turn.status ?? 0, terminal, messageStop, toolUse,
    stopReason: stop === "tool_use" || stop === "end_turn" ? stop : "other", linkedToolResult: turn.continuation !== undefined,
    answer: answerFit(text, answer) }, content, ...(typeof id === "string" && id !== "" ? { callId: id } : {}) };
}

function dryLocal(turn: Pending, stage: StageIO, admission: DryOptions["admission"]): [string, Buffer] {
  const body = turn.body;
  if (admission === "credential") return ["Bearer invalid-local-credential", body];
  if (admission === "model") return [stage.credential, Buffer.from(body.toString().replace(turn.slot.model, "gpt-5.6-sol"))];
  if (admission === "provider") return [stage.credential, Buffer.from(body.toString().replace(turn.slot.model, "together:deepseek-ai/DeepSeek-V4-Pro"))];
  if (admission === "body") return [stage.credential, Buffer.concat([body, Buffer.from(" ")])];
  return [stage.credential, body];
}

async function exercise(port: number, stage: StageIO, fixture: ReturnType<typeof createReadFixture>, answer: string,
  dry?: DryOptions): Promise<boolean> {
  let previous: Awaited<ReturnType<typeof translated>> | undefined;
  let lastBody = EMPTY;
  for (let i = 0; i < MAX_STAGE_REQUESTS; i++) {
    const slot = stage.ledger.nextSlot();
    if (slot === undefined) break;
    if (stage.signal.aborted) return false;
    const id = slot.turn === 2 ? previous?.callId : undefined;
    if (slot.turn === 2 && id === undefined) return false;
    const continuation = id === undefined ? undefined : { id, value: fixture.readOutput };
    const body = modelBody(slot, slot.turn === 2 ? previous?.content : undefined, continuation);
    const turn: Pending = { body, slot, claimed: false, fact: { kind: "missing" }, status: null, contentType: null,
      contentTypeRaw: null, ...(continuation === undefined ? {} : { continuation }) };
    stage.pending = turn;
    const [credential, requestBody] = dryLocal(turn, stage, i === 0 ? dry?.admission : undefined);
    const reply = await localRequest(port, credential, requestBody, stage.signal);
    delete stage.pending;
    if (!turn.claimed || turn.reservation === undefined) {
      if (dry?.admission !== undefined && stage.refusals.size > 0 && !localRefused(reply)) stage.refusals.add("wire");
      return false;
    }
    if (stage.signal.aborted && (turn.fact.kind === "missing" || turn.fact.kind === "transport_failure")) {
      turn.fact = { kind: "cutoff_time" };
    }
    previous = await translated(reply, turn, answer);
    if (!turn.reservation.finish(previous.observed).ok) return false;
    stage.turns.push({ slot, status: turn.status, contentType: turn.contentType, contentTypeRaw: turn.contentTypeRaw,
      observed: previous.observed });
    if (stage.refusals.size > 0 || stage.anthropicCalls > 0) return false;
    lastBody = body;
  }
  if (dry?.admission === "extra") {
    if (!localRefused(await localRequest(port, stage.credential, lastBody, stage.signal))) stage.refusals.add("wire");
    return false;
  }
  return !stage.signal.aborted && stage.ledger.nextSlot() === undefined;
}

const configFile = async (scratch: string, port: number, authFile: string, variant: StageVariant) => {
  const path = join(scratch, "relay.json");
  await writeFile(path, JSON.stringify({ port, anthropic: { baseUrl: STUB_URL }, codexIngress: { enabled: false },
    limits: { maxBufferedBodyBytes: MAX_REPLY_BYTES }, providers: { codex: { authFile,
      baseUrl: CODEX_RESPONSES_URL.slice(0, -"/responses".length), requestTimeoutMs: REQUEST_MS, streamIdleTimeoutMs: REQUEST_MS,
      ...(variant.variant === "raised" ? { userAgent: userAgent(variant) } : {}),
    } },
  }), { mode: 0o600, flag: "wx" });
  return loadConfig({ env: { SUBSWITCH_CONFIG: path }, globalConfigPath: false });
};

async function serveStage(scratch: string, args: LiveArguments, stage: StageIO, env: GateIO["env"], dry?: DryOptions) {
  const port = await freePort();
  if (port === DEFAULT_PORT || stage.signal.aborted) return "gate";
  const access = dry?.expiring ? `fixture.${Buffer.from(JSON.stringify({ exp: 1 })).toString("base64url")}.fixture` : randomUUID();
  const authFile = args.mode === "live" ? join(env["CODEX_HOME"] || join(homedir(), ".codex"), "auth.json")
    : join(scratch, SIGN_IN_FIXTURE);
  if (args.mode === "dry-run") await writeFile(authFile, JSON.stringify({ tokens: {
    access_token: access, account_id: "dry-run", refresh_token: randomUUID(),
  } }), { mode: 0o600, flag: "wx" });
  if ((await lstat(authFile).catch(() => undefined))?.isFile() !== true) return "sign_in_missing";
  const config = await configFile(scratch, port, authFile, stage.variant);
  if (!config.ok || config.value.config.providers.codex.userAgent !== userAgent(stage.variant)) return "gate";
  const fixture = createReadFixture();
  const answer = fixture.packageJson.slice('{"name":"'.length, -2);
  const send: typeof fetch = args.mode === "live" ? fetch : (url, init) => {
    const slot = stage.pending?.slot;
    return slot === undefined ? Promise.resolve(refusedReply()) : fakeSend(dry ?? {}, stage.variant, slot, access, answer)(url, init);
  };
  const transport = createTransport({ signal: stage.signal, variant: stage.variant, send,
    pending: () => stage.pending?.claimed ? stage.pending : undefined, reserve: () => reserveSend(stage),
    refuse: code => stage.refusals.add(code),
    ...(dry?.createParser === undefined ? {} : { createParser: dry.createParser }),
    ...(dry?.replyBytes === undefined ? {} : { replyBytes: Math.min(MAX_REPLY_BYTES, dry.replyBytes) }),
    ...(dry?.requestMs === undefined ? {} : { requestMs: Math.min(REQUEST_MS, dry.requestMs) }),
  });
  const deps = buildDeps(config.value.config, logger, { providerDeps: { codex: { fetch: (url, init) => {
    stage.attempts++;
    return transport(url, init);
  } } } });
  if (!deps.ok) return "gate";
  const proxy = probeServer(deps.value, stage, dry?.admission === "claimed" ? () =>
    localRequest(port, stage.credential, stage.pending?.body ?? EMPTY, stage.signal) : undefined);
  try {
    if (!(await listenServer(proxy, port, HOST)).ok) return "gate";
    const completed = await exercise(port, stage, fixture, answer, dry);
    if (stage.anthropicCalls > 0) return "anthropic_called";
    return completed && stage.refusals.size === 0 ? null : "gate";
  } finally {
    await close(proxy);
  }
}

export async function saveReport(folder: string, report: unknown): Promise<boolean> {
  const checked = reportSchema.safeParse(report);
  const evidence = checked.success ? checked.data : { success: false, failure: "evidence" };
  if (!await privateFolder(folder)) return false;
  const path = resolve(folder, "report.json");
  if (dirname(path) !== folder) return false;
  return writeFile(path, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600, flag: "wx" })
    .then(() => checked.success, () => false);
}

function modelEvidence(stage: StageIO, result: StageResult): OutcomeEvidence[] {
  const rows: OutcomeEvidence[] = [];
  for (const [model, outcome] of Object.entries(result.outcomes)) {
    const turns = stage.turns.filter(turn => turn.slot.model === model);
    const last = turns.at(-1);
    const stream = last?.observed.kind === "stream" ? last.observed : undefined;
    const first = turns[0]?.observed;
    rows.push({ model: model as ModelId, sent: result.slots.filter(slot => slot.model === model).length,
      status: last?.status ?? null, contentType: last?.contentType ?? null, contentTypeRaw: last?.contentTypeRaw ?? null,
      streamed: stream !== undefined,
      terminal: stream?.terminal ?? null,
      toolCall: isRoundTrip(model as ModelId) && first?.kind === "stream" ? first.toolUse === "fixture_read" : null,
      answer: last?.slot.turn === 2 ? stream?.answer ?? null : null,
      outcome: outcome.outcome, code: outcome.outcome === "inconclusive" ? outcome.code
        : outcome.outcome === "confirmed_refusal" ? outcome.error.code : null,
      floorVersion: outcome.outcome === "confirmed_refusal" && outcome.error.code === "client_version" ? outcome.error.floorVersion : null,
      cutoff: last?.observed.kind === "cutoff_bytes" ? "bytes" : last?.observed.kind === "cutoff_time" ? "time" : null,
    });
  }
  return rows;
}

async function runStage(args: LiveArguments, io: MainIO, ledger: Ledger, variant: StageVariant, stop: AbortSignal,
  predecessor?: StageFile, dry?: DryOptions): Promise<StageFile | undefined> {
  if (stop.aborted || !versionSchema.safeParse(variant.version).success || !await privateFolder(args.evidenceRoot)) {
    io.out("The check needs a private evidence folder and a valid version.");
    return undefined;
  }
  const folder = await mkdtemp(join(args.evidenceRoot, `codex-models-${variant.variant}-`));
  const timer = new AbortController();
  const deadline = setTimeout(() => timer.abort(), RUN_MS);
  const stage: StageIO = { ledger, variant, signal: AbortSignal.any([stop, timer.signal]), credential: `Bearer ${randomUUID()}`,
    refusals: new Set(), turns: [], attempts: 0, anthropicCalls: 0 };
  let scratch: string | undefined;
  let issue: Awaited<ReturnType<typeof serveStage>> | "cleanup" = "gate";
  let cleanupOk = true;
  try {
    scratch = await mkdtemp(join(await realpath(tmpdir()), "subswitch-codex-models-"));
    issue = await serveStage(scratch, args, stage, io.env, dry);
  } catch {
    issue = "gate";
  } finally {
    if (scratch !== undefined) cleanupOk = await rm(scratch, { recursive: true, force: true }).then(() => true, () => false);
    clearTimeout(deadline);
  }
  if (!cleanupOk) issue = "cleanup";
  if (issue === null && stage.signal.aborted) issue = "gate";
  const invalid: RunFailure | undefined = issue === null ? undefined : issue === "cleanup" ? "cleanup" : "gate";
  const result = ledger.finishStage(invalid);
  const next: Next = predecessor === undefined ? ledger.nextAction(result).action : ledger.selectRow(predecessor.result, result);
  const report = { schemaVersion: 1, mode: args.mode, stage: predecessor === undefined ? 1 : 2, variant: variant.variant,
    uaVersion: variant.version, predecessor: predecessor === undefined ? null : basename(predecessor.folder),
    success: next !== "stop", failure: issue ?? (next === "stop" ? "inconclusive" : null), results: modelEvidence(stage, result),
    codexRequests: result.sent, checkRequests: ledger.sent, codexAttempts: stage.attempts, anthropicCalls: stage.anthropicCalls,
    refusals: [...stage.refusals], next, cleanupOk,
  };
  if (!await saveReport(folder, report)) {
    io.out("The check could not save valid evidence.");
    return undefined;
  }
  io.out(`${variant.variant}: ${next}`);
  io.out(`Evidence: ${join(folder, "report.json")}`);
  return { result, folder };
}

const confirm = async (io: GateIO, variant: StageVariant) => {
  const phrase = stagePhrase(variant);
  return confirmLive({ ...io, ask: async prompt => (await io.ask(prompt)) === phrase ? phrase : undefined }, phrase);
};

export async function runRaisedStage<T>(ledger: Ledger, first: StageResult | undefined, io: GateIO | undefined,
  run: (variant: StageVariant) => Promise<T>): Promise<T | undefined> {
  const opened = ledger.openStage2(first);
  if (!opened.ok || !versionSchema.safeParse(opened.value.version).success) return undefined;
  if (io !== undefined && !(await confirm(io, opened.value)).ok) return undefined;
  return run(opened.value);
}

const runtimeIO: MainIO = { env: process.env, get stdinIsTTY() { return process.stdin.isTTY === true; },
  get stdoutIsTTY() { return process.stdout.isTTY === true; }, ask: askLine, out: line => process.stdout.write(`${line}\n`) };

export async function main(argv: readonly string[], io: MainIO = runtimeIO, dry?: DryOptions): Promise<number> {
  const args = parseArguments(argv);
  const refuse = (code: string) => { io.out(JSON.stringify({ success: false, code })); return 2; };
  if (args === undefined) return refuse("invalid_input");
  const defaults = loadConfig({ env: {}, globalConfigPath: false, readFile: () => "{}" });
  const version = defaults.ok ? defaults.value.config.providers.codex.userAgent.slice(CODEX_USER_AGENT_NAME.length + 1) : "";
  if (!versionSchema.safeParse(version).success) return refuse("invalid_default_version");
  const variant: StageVariant = { variant: "default", version };
  if (args.mode === "live") {
    const gate = await confirm(io, variant);
    if (!gate.ok) return refuse(gate.error);
  }
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  for (const signal of SIGNALS) process.on(signal, interrupt);
  try {
    const ledger = createLedger(version);
    const dryOnly = args.mode === "dry-run" ? dry : undefined;
    const first = await runStage(args, io, ledger, variant, stop.signal, undefined, dryOnly);
    if (first === undefined || stop.signal.aborted) return 1;
    const action = ledger.nextAction(first.result).action;
    if (action !== "raised_run") return action === "row_a" ? 0 : 1;
    const second = await runRaisedStage(ledger, first.result, args.mode === "live" ? io : undefined,
      raised => runStage(args, io, ledger, raised, stop.signal, first, dryOnly));
    if (second === undefined || stop.signal.aborted) { io.out("The raised stage did not finish."); return 1; }
    return ledger.selectRow(first.result, second.result) === "stop" ? 1 : 0;
  } catch {
    io.out("The Codex model check could not finish.");
    return 1;
  } finally {
    for (const signal of SIGNALS) process.off(signal, interrupt);
  }
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await main(process.argv.slice(2));
}
