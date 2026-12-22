import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createSseParser, type SseEvent } from "../../src/codex-response.js";
import { loadConfig } from "../../src/config.js";
import { isPlainObject } from "../../src/plain-object.js";
import { buildDeps, createProxyServer, liveApiKeyReaderDeps } from "../../src/server.js";
import { SUBSWITCH_VERSION } from "../../src/version.js";
import { ZAI_KEY_SPEC } from "../../src/zai-auth.js";
import { ZAI_REPLY_ERRORS } from "../../src/zai-errors.js";
import { messageFrames, nativeEvents } from "../../test/fixtures/native-messages.js";
import {
  askLine, blocksOf, checkToolResults, close, createReadFixture, gatedMain, objectFromJson, prepareClientFolder,
  privateFolder, readRequestBody, textOf, type LiveArguments, type Mode,
} from "./live-check-shared.js";

const REPO_ROOT = dirname(fileURLToPath(new URL("../../package.json", import.meta.url)));
const WIRE_MODEL = "glm-5.4";
const MODEL = `zai:${WIRE_MODEL}`;
const MESSAGES = "/v1/messages";
const COUNT_TOKENS = `${MESSAGES}/count_tokens`;
const ZAI_URL = `https://api.z.ai/api/anthropic${MESSAGES}`;
const LIVE_REQUESTS = 7;
const DRY_REQUESTS = LIVE_REQUESTS + 2;
const MAX_TOKENS = 256;
const MAX_REQUEST_BYTES = 32 * 1024;
const MAX_REPLY_BYTES = 1024 * 1024;
const CASE_MS = 45_000;
const RUN_MS = 6 * 60_000;
const BAD_BEARER = "Bearer invalid-for-zai-probe";
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
export const LIVE_PHRASE = `start the Z.ai live check: ${LIVE_REQUESTS} requests, ${MAX_TOKENS} output tokens per request, no retry`;

const SIMULATED_CODES = { plan_limit: 1308, rate_limit: 1302 } as const;
type SimulatedName = keyof typeof SIMULATED_CODES;
type ProbeName = "stream_and_effort" | "tool_call_and_fold" | "tool_replay" | "tool_cache_miss" | "count_tokens" |
  "cancel" | "bad_key" | "tool_search" | SimulatedName;
/** `status` is the HTTP status of Z.ai. `errorClass` is a fixed name, never a text of the provider. */
type Refusal = { readonly status?: number; readonly errorClass: keyof typeof ZAI_REPLY_ERRORS | "not_sent" | "no_normal_message" };
type Check = { readonly name: ProbeName; readonly source: "live" | "simulated"; readonly ok: boolean; readonly code?: number;
  /** Z.ai accepted the request, but the reply used all output tokens. */
  readonly result?: "accepted_but_cut" } & Partial<Refusal>;
type Case = { readonly name: ProbeName; sent: boolean; cancelled: boolean; complete: boolean; cut?: boolean; status?: number; authEnvelope?: boolean;
  errorClass?: Refusal["errorClass"] };

// A bare 401 gets the same fixed relay reply. Check the wire envelope independently within the relay's peek limit.
const ERROR_PEEK_BYTES = 2048;
const isAuthEnvelope = (text: string): boolean => {
  const body = objectFromJson(text, ERROR_PEEK_BYTES);
  const error = body?.["error"];
  if (!isPlainObject(error)) return false;
  const code = error["code"];
  if (code === undefined) return body?.["type"] === "error" && error["type"] === "authentication_error";
  return (typeof code === "number" || typeof code === "string") && /^100[0-5]$/.test(String(code));
};

function boundedResponse(response: Response, permit: Case, signal: AbortSignal, refuse: () => void): Response {
  permit.status = response.status;
  if (response.body === null) return response;
  const authBody = permit.name === "bad_key" ? Buffer.alloc(ERROR_PEEK_BYTES) : undefined;
  let bytes = 0;
  const bounded = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (authBody && bytes + chunk.byteLength <= authBody.length) authBody.set(chunk, bytes);
      bytes += chunk.byteLength;
      if (bytes > MAX_REPLY_BYTES) {
        refuse();
        controller.error(new Error("reply_cap"));
      } else controller.enqueue(chunk);
    },
    flush() {
      permit.complete = true;
      if (authBody) permit.authEnvelope = bytes <= authBody.length && isAuthEnvelope(authBody.toString("utf8", 0, bytes));
    },
  });
  return new Response(response.body.pipeThrough(bounded, { signal }), response);
}

function hasExpectedTurns(name: ProbeName, body: Record<string, unknown>, readOutput: string): boolean {
  const toolTurn = name === "tool_replay" || name === "tool_cache_miss";
  const result = checkToolResults(body, toolTurn ? readOutput : undefined);
  const messages = body["messages"];
  const blocks = Array.isArray(messages) ? messages.flatMap(m => isPlainObject(m) ? blocksOf(m["content"]) ?? [] : []) : [];
  const hasThinking = blocks.some(block => block["type"] === "thinking" || block["type"] === "redacted_thinking");
  return result.ok && result.value === toolTurn && hasThinking === (name === "tool_replay");
}

/** One permit per case. The transport consumes it before any network operation. */
export function capTransport(mode: Mode, wire: (name: ProbeName, url: string, init: RequestInit) => Promise<Response>,
  readOutput: string, stop: AbortSignal) {
  let active: Case | undefined;
  let attempts = 0;
  let refused = false;
  const cap = mode === "live" ? LIVE_REQUESTS : DRY_REQUESTS;
  const capped: typeof fetch = async (input, init) => {
    const deny = (): Response => { refused = true; return new Response(null, { status: 502 }); };
    const permit = active;
    if (permit === undefined || permit.sent || permit.name === "count_tokens" || attempts >= cap || refused || stop.aborted ||
        init?.signal?.aborted || input !== ZAI_URL || init?.method !== "POST" || init.redirect !== "error") return deny();
    permit.sent = true;
    if (typeof init.body !== "string" || Buffer.byteLength(init.body) > MAX_REQUEST_BYTES) return deny();
    const body = objectFromJson(init.body, MAX_REQUEST_BYTES);
    if (body === undefined || body["model"] !== WIRE_MODEL || body["stream"] !== true || "metadata" in body) return deny();
    const tokens = body["max_tokens"];
    if (typeof tokens !== "number" || !Number.isInteger(tokens) || tokens < 1 || tokens > MAX_TOKENS) return deny();
    if (permit.name === "tool_search" ? !isToolSearchWire(body) : !hasExpectedTurns(permit.name, body, readOutput)) return deny();
    const effort = body["output_config"];
    if (permit.name === "stream_and_effort" && (!isPlainObject(effort) || effort["effort"] !== "low")) return deny();

    const headers = new Headers(init.headers);
    if ([...headers.keys()].join(" ") !== "accept anthropic-version authorization content-type user-agent" ||
        !/^Bearer [!-~]{16,512}$/.test(headers.get("authorization") ?? "") ||
        headers.get("anthropic-version") !== "2023-06-01" || headers.get("user-agent") !== `subswitch/${SUBSWITCH_VERSION}` ||
        headers.get("accept") !== "text/event-stream" || headers.get("content-type") !== "application/json") return deny();
    if (permit.name === "bad_key") headers.set("authorization", BAD_BEARER);
    const refuseAbort = () => { permit.cancelled = true; };
    init.signal?.addEventListener("abort", refuseAbort, { once: true });
    const signal = AbortSignal.any([stop, AbortSignal.timeout(CASE_MS), ...(init.signal ? [init.signal] : [])]);
    attempts++;
    const response = await wire(permit.name, ZAI_URL, { ...init, headers, signal, redirect: "error" });
    return boundedResponse(response, permit, signal, () => { refused = true; });
  };
  return {
    capped,
    get attempts() { return attempts; },
    get refused() { return refused; },
    begin(name: ProbeName): Case { active = { name, sent: false, cancelled: false, complete: false }; return active; },
  };
}

const TOOL = { name: "read_fixture", description: "Read the fixed package fixture.", input_schema: { type: "object", properties: {} } };
const ASK = { role: "user", content: "Reply with the word ready." };
const TOOL_ASK = { role: "user", content: "Call read_fixture with an empty object. Then report the name from the result." };
const MAIN_REQUEST = { model: MODEL, max_tokens: MAX_TOKENS, messages: [ASK] };
const TOOL_REQUEST = { ...MAIN_REQUEST, tools: [TOOL], messages: [TOOL_ASK], tool_choice: { type: "auto" } };
const FIXTURE_USE = { type: "tool_use", id: "toolu_probe", name: TOOL.name, input: {} };
const SSE = { "content-type": "text/event-stream" };

// One full request with the fields and forms that Claude Code 2.1.355 sends after a tool search. All values are made by hand.
const deferred = (name: string) => ({ name, description: "A deferred tool.", input_schema: { type: "object", properties: {} }, defer_loading: true });
const SEARCH_TOOL = { name: "ToolSearch", description: "Load a deferred tool.",
  input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } };
const textBlock = (text: string) => ({ type: "text", text });
const SEARCH_ASK = [textBlock("This is the context of the session."),
  textBlock(`Find the tool ${TOOL.name}. Do not call it. Then reply with the word ready.`)];
const SEARCH_CALL = { role: "assistant", content: [{ type: "tool_use", id: "toolu_search", name: "ToolSearch", input: { query: `select:${TOOL.name}` } }] };
const searchResult = (...content: readonly object[]) => ({ type: "tool_result", tool_use_id: "toolu_search", content });
/** The relay sends these fields without a change. */
const CLIENT_FIELDS = {
  system: [{ type: "text", text: "You are a coding agent.", cache_control: { type: "ephemeral" } }],
  output_config: { effort: "high" },
};
export const TOOL_SEARCH_REQUEST = { ...MAIN_REQUEST, ...CLIENT_FIELDS, stream: false,
  thinking: { type: "adaptive", display: "updates" }, metadata: { user_id: "fixture-client" },
  context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
  tools: [SEARCH_TOOL, deferred("other_fixture"), { ...TOOL, defer_loading: true }, deferred("DeferredToolPlaceholder")],
  messages: [{ role: "user", content: SEARCH_ASK }, { role: "system", content: [textBlock("This is a note.")] }, SEARCH_CALL,
    { role: "user", content: [searchResult({ type: "tool_reference", tool_name: TOOL.name })] },
    { role: "system", content: "The search is complete." }] };
/** The body that Z.ai must get for this request. */
const TOOL_SEARCH_WIRE = {
  ...CLIENT_FIELDS, model: WIRE_MODEL, max_tokens: MAX_TOKENS, stream: true, thinking: { type: "adaptive" },
  tools: [SEARCH_TOOL, TOOL],
  messages: [{ role: "user", content: [...SEARCH_ASK, textBlock("<system-reminder>\nThis is a note.\n</system-reminder>")] }, SEARCH_CALL,
    { role: "user", content: [searchResult(textBlock(`Tool found: ${TOOL.name}`)),
      textBlock("<system-reminder>\nThe search is complete.\n</system-reminder>")] }],
};
const isToolSearchWire = (body: Record<string, unknown>): boolean => isDeepStrictEqual(body, TOOL_SEARCH_WIRE);

export const simulatedWire = async (fixtureName: string, name: ProbeName, { headers, signal }: RequestInit): Promise<Response> => {
  if (name === "bad_key") return Response.json({ error: { code: 1002 } }, { status: new Headers(headers).get("authorization") === BAD_BEARER ? 401 : 500 });
  if (name === "plan_limit" || name === "rate_limit") {
    return Response.json({ error: { code: SIMULATED_CODES[name] } }, { status: 429, headers: { "retry-after": "7" } });
  }
  const text = name === "tool_replay" || name === "tool_cache_miss" ? fixtureName : "ready";
  const events = name === "tool_call_and_fold" ? nativeEvents([
    { type: "thinking", thinking: "fixture thought" }, FIXTURE_USE,
  ]) : nativeEvents([{ type: "text", text }]);
  const frames = messageFrames(events);
  if (name !== "cancel") return new Response(frames.join(""), { headers: SSE });
  return new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode(frames[0] ?? ""));
    signal?.addEventListener("abort", () => controller.error(new Error("cancelled")), { once: true });
  } }), { headers: SSE });
};

// HTTP is local to this Unix socket in a private directory. No endpoint listens on TCP.
const post = (socketPath: string, path: string, body: unknown, signal: AbortSignal): Promise<IncomingMessage> =>
  new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = request({ socketPath, path, method: "POST", agent: false, signal,
      headers: { host: "localhost", "content-type": "application/json", "content-length": Buffer.byteLength(data) } }, resolve);
    req.once("error", reject);
    req.end(data);
  });

const isMessage = (body: Record<string, unknown> | undefined): boolean => body?.["type"] === "message" &&
  body["model"] === WIRE_MODEL && Array.isArray(body["content"]) && body["content"].length > 0;

function createCaseRunner(socket: string, cap: ReturnType<typeof capTransport>, mode: Mode, stop: AbortSignal) {
  const checks: Check[] = [];
  const source = mode === "live" ? "live" : "simulated";
  const run = async (name: ProbeName, body: unknown, check: (reply: IncomingMessage, attempt: Case) => Promise<boolean>, code?: number) => {
    const attempt = cap.begin(name);
    const before = cap.attempts;
    const path = name === "count_tokens" ? COUNT_TOKENS : MESSAGES;
    let passed = false;
    if (!cap.refused && !stop.aborted) {
      try {
        const response = await post(socket, path, body, AbortSignal.any([stop, AbortSignal.timeout(CASE_MS)]));
        passed = await check(response, attempt);
      } catch { /* The report contains a fixed check name, not a transport error. */ }
    }
    const sent = cap.attempts - before;
    const ok = passed && sent === (name === "count_tokens" ? 0 : 1) && !cap.refused;
    const refusal: Partial<Refusal> = ok || name !== "tool_search" ? {} :
      { ...(attempt.status === undefined ? {} : { status: attempt.status }),
        errorClass: sent === 0 ? "not_sent" : attempt.errorClass ?? "no_normal_message" };
    checks.push({ name, source, ok, ...(code === undefined ? {} : { code }),
      ...(ok && attempt.cut ? { result: "accepted_but_cut" as const } : {}), ...refusal });
  };
  return { checks, source, run } as const;
}

const text = async (reply: IncomingMessage) => (await readRequestBody(reply, MAX_REPLY_BYTES))?.toString("utf8") ?? "";
const json = async (reply: IncomingMessage) => objectFromJson(await text(reply));

export function continuationMatches(message: Record<string, unknown> | undefined, fixtureName: string): boolean {
  return isMessage(message) && message?.["stop_reason"] === "end_turn" &&
    blocksOf(message["content"])?.some(block => textOf(block)?.match(/[\w-]+/g)?.includes(fixtureName)) === true;
}

async function runToolCases({ run, checks, source }: ReturnType<typeof createCaseRunner>, readOutput: string, fixtureName: string) {
  const folded = async (reply: IncomingMessage) => reply.statusCode === 200 && continuationMatches(await json(reply), fixtureName);
  let id: string | undefined;
  await run("tool_call_and_fold", { ...TOOL_REQUEST, stream: false }, async reply => {
    const message = await json(reply);
    const content = blocksOf(message?.["content"]);
    const calls = content?.filter(block => block["type"] === "tool_use");
    const call = calls?.[0];
    if (reply.statusCode !== 200 || !isMessage(message) || message?.["stop_reason"] !== "tool_use" || calls?.length !== 1 ||
        call?.["name"] !== TOOL.name || typeof call["id"] !== "string" || !/^[\w-]{1,128}$/.test(call["id"]) ||
        !isPlainObject(call["input"]) || Object.keys(call["input"]).length !== 0) return false;
    id = call["id"];
    return true;
  });
  if (id !== undefined) {
    const messages = [TOOL_ASK, { role: "assistant", content: [{ ...FIXTURE_USE, id }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: readOutput }] }];
    const continuation = { ...TOOL_REQUEST, stream: false, messages };
    await run("tool_replay", continuation, folded);
    const miss = [{ role: "user", content: `${TOOL_ASK.content} This is a new conversation.` }, ...messages.slice(1)];
    await run("tool_cache_miss", { ...continuation, messages: miss }, async (reply, attempt) => {
      // A provider can accept or refuse a cache miss. The relay must not replay thinking on this turn.
      if (reply.statusCode === 200) return folded(reply);
      const result = await json(reply);
      return attempt.status === 400 && reply.statusCode === 400 && result?.["type"] === "error";
    });
  } else {
    for (const name of ["tool_replay", "tool_cache_miss"] as const) checks.push({ name, source, ok: false });
  }
}

const isReplyError = (type: unknown): type is keyof typeof ZAI_REPLY_ERRORS => typeof type === "string" && Object.hasOwn(ZAI_REPLY_ERRORS, type);

async function acceptsToolSearch(reply: IncomingMessage, attempt: Case): Promise<boolean> {
  const message = await json(reply);
  const error = message?.["error"];
  if (isPlainObject(error) && isReplyError(error["type"])) attempt.errorClass = error["type"];
  // A cut thought leaves no content, because the relay removes the thinking of the provider.
  const usage = message?.["usage"];
  attempt.cut = reply.statusCode === 200 && message?.["type"] === "message" && message["stop_reason"] === "max_tokens" &&
    isPlainObject(usage) && typeof usage["output_tokens"] === "number" && usage["output_tokens"] > 0;
  return attempt.cut || reply.statusCode === 200 && isMessage(message) &&
    (message?.["stop_reason"] === "end_turn" || message?.["stop_reason"] === "tool_use");
}

const isEventStream = (reply: IncomingMessage): boolean => reply.statusCode === 200 &&
  reply.headers["content-type"]?.split(";", 1)[0]?.trim() === "text/event-stream";

const isMessageStart = (frame: Record<string, unknown>): boolean => {
  const message = frame["message"];
  return frame["type"] === "message_start" && isPlainObject(message) && message["type"] === "message" &&
    message["role"] === "assistant" && message["model"] === WIRE_MODEL &&
    typeof message["id"] === "string" && message["id"] !== "" && Array.isArray(message["content"]) && message["content"].length === 0;
};

async function* streamFrames(reply: IncomingMessage): AsyncGenerator<Record<string, unknown> | undefined> {
  const parser = createSseParser(MAX_REPLY_BYTES, false, "discard");
  let bytes = 0;
  pipeline(reply, async function* (chunks: AsyncIterable<Buffer>) {
    for await (const chunk of chunks) {
      bytes += chunk.byteLength;
      if (bytes > MAX_REPLY_BYTES) return;
      yield chunk;
    }
  }, parser, () => { /* The parser iterator reports stream errors. */ });
  for await (const record of parser as AsyncIterable<SseEvent>) {
    const frame = objectFromJson(record.data);
    yield record.event !== undefined && frame?.["type"] === record.event ? frame : undefined;
  }
  if (bytes > MAX_REPLY_BYTES) yield undefined;
}

const hasText = (block: unknown, type: "text" | "text_delta"): boolean => isPlainObject(block) &&
  block["type"] === type && typeof block["text"] === "string" && block["text"].trim() !== "";

export async function hasCompleteTextStream(reply: IncomingMessage): Promise<boolean> {
  if (!isEventStream(reply)) { reply.destroy(); return false; }
  let stage: "start" | "content" | "stop" | "done" = "start";
  let sawText = false;
  for await (const frame of streamFrames(reply)) {
    if (frame === undefined) return false;
    const type = frame["type"];
    if (type === "ping") continue;
    if (stage === "start") {
      if (!isMessageStart(frame)) return false;
      stage = "content";
    } else if (stage === "stop") {
      if (type !== "message_stop") return false;
      stage = "done";
    } else if (stage === "done") return false;
    else {
      switch (type) {
        case "content_block_start": sawText ||= hasText(frame["content_block"], "text"); break;
        case "content_block_delta": sawText ||= hasText(frame["delta"], "text_delta"); break;
        case "content_block_stop": break;
        case "message_delta": {
          const delta = frame["delta"];
          if (!isPlainObject(delta)) return false;
          if (delta["stop_reason"] === null) break;
          if (!sawText || delta["stop_reason"] !== "end_turn") return false;
          stage = "stop";
          break;
        }
        default: return false;
      }
    }
  }
  return stage === "done";
}

async function runCases(socket: string, cap: ReturnType<typeof capTransport>, mode: Mode, stop: AbortSignal, readOutput: string, fixtureName: string) {
  const runner = createCaseRunner(socket, cap, mode, stop);
  const { run, checks } = runner;
  await run("stream_and_effort", { ...MAIN_REQUEST, stream: true, output_config: { effort: "low" } }, hasCompleteTextStream);
  await runToolCases(runner, readOutput, fixtureName);
  await run("count_tokens", { model: MODEL, messages: [ASK] }, async reply =>
    reply.statusCode === 200 && typeof (await json(reply))?.["input_tokens"] === "number");
  await run("cancel", { ...MAIN_REQUEST, stream: true, messages: [{ role: "user", content: "Count from 1 to 200." }] },
    (reply, attempt) => cancelStream(reply, attempt, stop));
  await run("bad_key", MAIN_REQUEST, async (reply, attempt) => {
    const error = (await json(reply))?.["error"];
    return attempt.status === 401 && attempt.authEnvelope === true && reply.statusCode === 401 && isPlainObject(error) &&
      error["type"] === "authentication_error" && error["message"] === "Replace the key, then restart subswitch serve.";
  });
  if (mode === "dry-run") {
    await run("plan_limit", MAIN_REQUEST, async reply => {
      await text(reply);
      return reply.statusCode === 429 && reply.headers["x-should-retry"] === "false" && reply.headers["retry-after"] === undefined;
    }, SIMULATED_CODES.plan_limit);
    await run("rate_limit", MAIN_REQUEST, async reply => {
      await text(reply);
      return reply.statusCode === 429 && reply.headers["retry-after"] === "7";
    }, SIMULATED_CODES.rate_limit);
  }
  // The last case: a refusal can not hide another result.
  await run("tool_search", TOOL_SEARCH_REQUEST, acceptsToolSearch);
  return { checks, attempts: cap.attempts, success: !stop.aborted && !cap.refused && checks.every(check => check.ok) };
}

export async function cancelStream(reply: IncomingMessage, attempt: Case, stop: AbortSignal): Promise<boolean> {
  // A fully received upstream reply cannot prove cancellation.
  let started = false;
  try {
    if (!isEventStream(reply)) return false;
    for await (const frame of streamFrames(reply)) {
      if (frame?.["type"] === "ping") continue;
      started = frame !== undefined && isMessageStart(frame) && !attempt.complete;
      break;
    }
  } finally { reply.destroy(); }
  if (!started) return false;
  for (let poll = 0; poll < 100 && !attempt.cancelled && !stop.aborted; poll++) await sleep(20);
  return attempt.cancelled && !attempt.complete;
}

async function exercise(mode: Mode, scratch: string, stop: AbortSignal, simulate = simulatedWire) {
  const configPath = join(scratch, "probe.json");
  await writeFile(configPath, JSON.stringify({ providers: { zai: { enabled: true, region: "international" },
    kimi: { enabled: false }, cursor: { enabled: false } }, codexIngress: { enabled: false } }),
  { mode: 0o600, flag: "wx" });
  const config = loadConfig({ configPath, env: {}, homeDir: scratch, cwd: scratch });
  if (!config.ok || config.value.config.providers.zai.baseUrl + MESSAGES !== ZAI_URL) return undefined;
  const fixture = createReadFixture();
  const folder = await prepareClientFolder(scratch, REPO_ROOT, fixture.packageJson);
  if (!folder.ok) return undefined;
  const packageJson = await readFile(join(folder.value, "package.json"), "utf8");
  const readOutput = `1\t${packageJson}`;
  const fixtureName = objectFromJson(packageJson)?.["name"];
  if (readOutput !== fixture.readOutput || typeof fixtureName !== "string") return undefined;
  const reader = mode === "live" ? liveApiKeyReaderDeps().zai : {
    ...liveApiKeyReaderDeps({ [ZAI_KEY_SPEC.envName]: `fixture-${randomUUID()}` }).zai, platform: "linux" as const,
  };
  const cap = capTransport(mode, mode === "live" ? (_name, url, init) => fetch(url, init) :
    (name, _url, init) => simulate(fixtureName, name, init), fixture.readOutput, stop);
  const refuse: typeof fetch = async () => new Response(null, { status: 502 });
  const built = buildDeps(config.value.config, { log() {} }, { liveKeyEnv: {}, fetchImpl: refuse, providerDeps: {
    codex: { fetch: refuse }, zai: { transport: "live", reader, fetch: cap.capped },
  } });
  if (!built.ok) return undefined;
  const deps = built.value;
  deps.forwardAnthropic.close?.();
  const proxy = createProxyServer({ ...deps, forwardAnthropic: (_req, res) => { res.writeHead(502).end(); } });
  const socket = join(scratch, "relay.sock");
  try {
    // The socket is inside the owner-only scratch directory. This process starts no native child.
    const listening = await new Promise<boolean>(resolve => {
      proxy.once("error", () => resolve(false));
      proxy.listen(socket, () => resolve(true));
    });
    return listening ? await runCases(socket, cap, mode, stop, readOutput, fixtureName) : undefined;
  } finally {
    if (proxy.listening) await close(proxy);
    await deps.shutdownProviders();
  }
}

/** Only the dry run is open to tests. A live run starts only after the consent phrase. */
export const exerciseDry = (scratch: string, stop: AbortSignal, simulate: typeof simulatedWire) => exercise("dry-run", scratch, stop, simulate);

async function runCheck({ mode, evidenceRoot }: LiveArguments, out: (line: string) => void): Promise<boolean> {
  const refuse = (code: string) => { out(JSON.stringify({ success: false, code })); return false; };
  if (!await privateFolder(evidenceRoot)) return refuse("evidence_root_invalid");
  const interrupt = new AbortController();
  const stop = AbortSignal.any([interrupt.signal, AbortSignal.timeout(RUN_MS)]);
  const onSignal = () => interrupt.abort();
  for (const signal of SIGNALS) process.on(signal, onSignal);
  try {
    const scratch = await mkdtemp(join(await realpath(tmpdir()), "zai-"));
    const result = await exercise(mode, scratch, stop).finally(() => rm(scratch, { recursive: true, force: true }));
    if (result === undefined) return refuse("setup_failed");
    const evidence = join(evidenceRoot, `zai-${mode}-${randomUUID()}`);
    await mkdir(evidence, { mode: 0o700 });
    await writeFile(join(evidence, "report.json"), `${JSON.stringify({ mode, ...result }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    out(JSON.stringify({ success: result.success, evidence }));
    return result.success;
  } catch { return refuse("probe_failed"); }
  finally { for (const signal of SIGNALS) process.off(signal, onSignal); }
}

export const main = (args: readonly string[], io: Parameters<typeof gatedMain>[1]): Promise<number> => gatedMain(args, io, LIVE_PHRASE);

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = (line: string) => process.stdout.write(`${line}\n`);
  process.exitCode = await main(process.argv.slice(2), {
    env: process.env, stdinIsTTY: process.stdin.isTTY === true, stdoutIsTTY: process.stdout.isTTY === true,
    ask: askLine, out, run: args => runCheck(args, out),
  });
}
