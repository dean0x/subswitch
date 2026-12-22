import { Buffer } from "node:buffer";
import { Agent, request } from "node:http";
import type { ClientRequest, ClientRequestArgs, IncomingMessage } from "node:http";
import { createConnection } from "node:net";
import type { Socket } from "node:net";
import { Readable } from "node:stream";
import type { Duplex } from "node:stream";
import { abortable } from "./abortable.js";
import { parseOllamaAddress } from "./ollama-address.js";
import type { OllamaAddress } from "./ollama-address.js";
import { OLLAMA_SHOW_REPLY_BYTES, OLLAMA_TAGS_REPLY_BYTES, OLLAMA_VERSION_REPLY_BYTES,
  parseOllamaTagsReply, parseOllamaVersionReply } from "./ollama-discovery.js";
import { isOllamaCloudName, parseOllamaModelId } from "./ollama-models.js";
import type { OllamaExplicitRunner } from "./ollama-models.js";
import { proveOllamaOwner } from "./ollama-owner.js";
import type { OllamaOwnerBudget, OllamaOwnerConnection, ProveOllamaOwner } from "./ollama-owner.js";
import { OLLAMA_LINE_BYTES, validateOllamaChunk } from "./ollama-stream.js";
import type { OllamaStreamFailure } from "./ollama-stream.js";
import { readBoundedBody } from "./provider-transport.js";
import { err, ok, type Result } from "./result.js";
import { boundTcpConnect } from "./tcp-connect.js";

const CONNECT_MS = 1_000;
const MAX_TIMER_MS = 2_147_483_647;
const BODY_BUFFER_BYTES = 64 * 1024;
const LF = 0x0a;

export type OllamaHttpFailure = OllamaStreamFailure
  | { readonly code: "invalid_address" | "request_invalid" | "cancelled" | "timeout" |
      "owner_unverified" | "owner_refused" | "listener_exposed" }
  | { readonly code: "unreachable"; readonly connectCause?: "refused" | "timeout" | "other" };

/** The absolute deadline uses epoch milliseconds. The connect limit is a duration. */
export interface OllamaHttpBudget extends OllamaOwnerBudget {
  readonly connectTimeoutMs?: number;
}

export interface OllamaHttpDeps {
  readonly proveOwner?: ProveOllamaOwner;
  readonly connect?: (port: number, host: string) => Socket;
}

interface ReadReply { readonly status: number; readonly text: string }
type VersionPath = "/api/version";
type ReadPath = VersionPath | "/api/tags" | "/api/show";
type HttpCall = { readonly path: VersionPath | "/api/tags" }
  | { readonly path: "/api/show" | "/api/chat"; readonly body: string };
type HttpResult<T> = Result<T, OllamaHttpFailure>;

const READ_CAP = {
  "/api/version": OLLAMA_VERSION_REPLY_BYTES, "/api/tags": OLLAMA_TAGS_REPLY_BYTES, "/api/show": OLLAMA_SHOW_REPLY_BYTES,
} as const;

interface OllamaChatAdapter {
  readonly fetchImpl: typeof fetch;
  /** The runner catches fetch rejections. Read this code in its error hook. */
  readonly failure: () => OllamaHttpFailure | undefined;
  readonly onFailure: (failure: OllamaStreamFailure) => void;
}

export interface OllamaConnection {
  readonly chatUrl: string;
  readVersion(): Promise<HttpResult<ReadReply>>;
  readTags(): Promise<HttpResult<ReadReply>>;
  readShow(model: string, runner: OllamaExplicitRunner): Promise<HttpResult<ReadReply>>;
  chat(serverVersion: string): OllamaChatAdapter;
}

const badReply = err<OllamaHttpFailure>({ code: "bad_reply" });
const unreachable = err<OllamaHttpFailure>({ code: "unreachable" });
const invalidRequest = err<OllamaHttpFailure>({ code: "request_invalid" });

function addressText(host: string, port: number, family: string): string {
  return `${family === "IPv6" ? `[${host}]` : host}:${port}`;
}

function socketEndpoints(socket: Socket, address: OllamaAddress): HttpResult<OllamaOwnerConnection> {
  const { localAddress, localPort, localFamily, remoteAddress, remotePort, remoteFamily } = socket;
  const unverified = err<OllamaHttpFailure>({ code: "owner_unverified" });
  if (localAddress === undefined || localPort === undefined || localFamily === undefined ||
    remoteAddress !== address.host || remotePort !== address.port || remoteFamily === undefined) return unverified;
  const client = parseOllamaAddress(addressText(localAddress, localPort, localFamily));
  const server = parseOllamaAddress(addressText(remoteAddress, remotePort, remoteFamily));
  if (!client.ok || !server.ok || client.value.family !== address.family || server.value.family !== address.family) return unverified;
  return ok({ client: client.value, server: server.value });
}

class SingleSocketAgent extends Agent {
  socket: Socket | undefined;

  constructor(private readonly dial: () => Socket) {
    super({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
  }

  override createConnection(_options: ClientRequestArgs, callback?: (error: Error | null, stream: Duplex) => void): Socket | undefined {
    if (this.socket === undefined) {
      this.socket = this.dial();
      return this.socket;
    }
    // Node ignores the stream argument when the callback has an error.
    callback?.(new Error("Ollama connection is not reusable"), this.socket);
    return undefined;
  }
}

function responseBody(message: IncomingMessage): ReadableStream<Uint8Array> {
  return Readable.toWeb(message, { strategy: { highWaterMark: BODY_BUFFER_BYTES, size: (chunk: Uint8Array) => chunk.byteLength } });
}

function stopped(budget: OllamaOwnerBudget): OllamaHttpFailure | undefined {
  if (budget.signal.aborted) return { code: "cancelled" };
  if (Date.now() >= budget.deadline) return { code: "timeout" };
  return undefined;
}

function connectionScope(budget: OllamaHttpBudget, agent: SingleSocketAgent) {
  const controller = new AbortController();
  const { signal } = controller;
  let timedOut = false;
  function close(): void {
    if (signal.aborted) return;
    clearTimeout(timer);
    budget.signal.removeEventListener("abort", close);
    controller.abort();
    agent.destroy();
    // Also cover socket creation before Node puts it in the agent's pool.
    agent.socket?.destroy();
  }
  const timer = setTimeout(() => { timedOut = true; close(); }, budget.deadline - Date.now()).unref();
  if (budget.signal.aborted) close();
  else budget.signal.addEventListener("abort", close, { once: true });
  const failure = (): OllamaHttpFailure | undefined => stopped(budget) ?? (timedOut ? { code: "timeout" } : undefined);
  return { signal, close, failure };
}

type ConnectionScope = ReturnType<typeof connectionScope>;

function connectFailure(cause: unknown): OllamaHttpFailure {
  const code = cause instanceof Error && "code" in cause ? cause.code : undefined;
  if (code === "ETIMEDOUT") return { code: "unreachable", connectCause: "timeout" };
  return { code: "unreachable", connectCause: code === "ECONNREFUSED" ? "refused" : "other" };
}

interface Transport {
  readonly address: OllamaAddress;
  readonly budget: OllamaHttpBudget;
  readonly agent: SingleSocketAgent;
  readonly scope: ConnectionScope;
  readonly prove: ProveOllamaOwner;
}

async function proveSocket(transport: Transport, socket: Socket): Promise<HttpResult<void>> {
  const { address, budget, scope, prove } = transport;
  const endpoints = socketEndpoints(socket, address);
  if (!endpoints.ok) return endpoints;
  try {
    const proven = await abortable(prove(endpoints.value, { deadline: budget.deadline, signal: scope.signal }), scope.signal);
    return proven.ok ? ok(undefined) : err({ code: proven.error });
  } catch {
    return err(scope.failure() ?? { code: "owner_unverified" });
  }
}

function waitForConnect(outgoing: ClientRequest, budget: OllamaHttpBudget, connected: (socket: Socket) => void) {
  boundTcpConnect(outgoing, Math.max(1, Math.min(budget.connectTimeoutMs ?? CONNECT_MS, budget.deadline - Date.now())));
  outgoing.once("socket", (socket: Socket) => {
    if (socket.connecting) socket.once("connect", () => connected(socket));
    else if (!socket.destroyed) connected(socket);
  });
}

function send(transport: Transport, call: HttpCall): Promise<HttpResult<IncomingMessage>> {
  const { address, budget, agent, scope } = transport;
  const before = scope.failure();
  if (before !== undefined) return Promise.resolve(err(before));
  if (scope.signal.aborted) return Promise.resolve(unreachable);
  return new Promise((resolve) => {
    let connecting = agent.socket === undefined;
    let sent = false;
    const fail = (failure: OllamaHttpFailure) => {
      resolve(err(scope.failure() ?? failure));
      scope.close();
    };
    const onError = (cause: unknown) => fail(connecting ? connectFailure(cause) : { code: "unreachable" });
    const body = "body" in call ? call.body : undefined;
    let outgoing: ClientRequest;
    try {
      outgoing = request({
        agent, hostname: address.host, port: address.port, family: address.family, path: call.path,
        method: body === undefined ? "GET" : "POST", signal: scope.signal,
        ...(body === undefined ? {} : { headers: {
          "content-type": "application/json", "content-length": Buffer.byteLength(body),
        } }),
      }, (incoming) => {
        const status = incoming.statusCode ?? 0;
        if (!sent || status < 200 || status >= 600 || (status >= 300 && status < 400)) fail({ code: "bad_reply" });
        else resolve(ok(incoming));
      });
    } catch (cause) { onError(cause); return; }
    outgoing.once("error", onError);
    outgoing.once("upgrade", (_response, socket) => { socket.destroy(); fail({ code: "bad_reply" }); });
    const write = () => {
      const expired = scope.failure();
      if (expired !== undefined) return fail(expired);
      if (scope.signal.aborted || agent.socket?.destroyed !== false) return fail({ code: "unreachable" });
      sent = true;
      try { outgoing.end(body); } catch (cause) { onError(cause); }
    };
    if (!connecting) return write();
    // Do not flush headers until proof passes. The runner can also abort a chat-only connection.
    outgoing.once("timeout", () => fail({ code: "unreachable", connectCause: "timeout" }));
    waitForConnect(outgoing, budget, (socket) => {
      connecting = false;
      void proveSocket(transport, socket).then((proof) => proof.ok ? write() : fail(proof.error));
    });
  });
}

interface FirstLine { readonly reader: ReadableStreamDefaultReader<Uint8Array>; readonly prefix: Uint8Array }

async function readFirstLine(body: ReadableStream<Uint8Array>, version: string): Promise<HttpResult<FirstLine>> {
  const reader = body.getReader();
  let prefix: Buffer | undefined;
  let used = 0;
  // Each nonempty read contributes at least one byte, up to the line cap plus LF.
  for (let reads = 0; reads <= OLLAMA_LINE_BYTES; reads++) {
    const { done, value = Buffer.alloc(0) } = await reader.read();
    const lf = value.indexOf(LF);
    const end = lf < 0 ? value.byteLength : lf;
    if (used + end > OLLAMA_LINE_BYTES) return badReply;
    if (lf >= 0 || done) {
      // As in the stream parser, EOF can terminate the last line without LF.
      const bytes = prefix === undefined ? value : Buffer.concat([prefix.subarray(0, used), value]);
      const checked = validateOllamaChunk(bytes.subarray(0, used + end), version);
      return checked.ok ? ok({ reader, prefix: bytes }) : checked;
    }
    const needed = used + end;
    if (prefix === undefined || prefix.length < needed) {
      const next = Buffer.alloc(Math.min(OLLAMA_LINE_BYTES, Math.max(1024, (prefix?.length ?? 0) * 2, needed)));
      prefix?.copy(next, 0, 0, used);
      prefix = next;
    }
    prefix.set(value, used);
    used = needed;
  }
  return badReply;
}

function replayFirstLine({ reader, prefix }: FirstLine, scope: ConnectionScope) {
  let first: Uint8Array | undefined = prefix;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const finish = () => {
    controller?.close();
    controller = undefined;
    first = undefined;
  };
  const body = new ReadableStream<Uint8Array>({
    start(output) { controller = output; },
    async pull(output) {
      if (first !== undefined) {
        output.enqueue(first);
        first = undefined;
        return;
      }
      try {
        const { done, value } = await reader.read();
        if (controller === undefined) return;
        if (done) finish();
        else output.enqueue(value);
      } catch (cause) {
        if (controller !== undefined) controller.error(cause);
        controller = undefined;
      }
    },
    cancel() { controller = undefined; first = undefined; scope.close(); },
  }, { highWaterMark: 0 });
  return { body, finish };
}

function chatHeaders({ headers }: IncomingMessage): Headers {
  const out = new Headers();
  const type = headers["content-type"];
  if (typeof type === "string") out.set("content-type", type);
  const retry = headers["retry-after"];
  if (typeof retry === "string" && /^[0-9]{1,6}$/.test(retry)) out.set("retry-after", retry);
  return out;
}

async function sendChat(
  transport: Transport, body: string, version: string, onBody: (finish: () => void) => void,
): Promise<HttpResult<Response>> {
  const { scope } = transport;
  try {
    const reply = await send(transport, { path: "/api/chat", body });
    if (!reply.ok) return reply;
    const status = reply.value.statusCode ?? 0;
    const headers = chatHeaders(reply.value);
    const contentType = headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (status !== 200 && status < 400) return badReply;
    const stream = responseBody(reply.value);
    if (status !== 200 || contentType === "application/json") return ok(new Response(stream, { status, headers }));
    const firstLine = await abortable(readFirstLine(stream, version), scope.signal);
    const expired = scope.failure();
    if (expired !== undefined) return err(expired);
    if (!firstLine.ok) return firstLine;
    const output = replayFirstLine(firstLine.value, scope);
    onBody(output.finish);
    return ok(new Response(output.body, { status, headers }));
  } catch {
    return err(scope.failure() ?? { code: "unreachable" });
  }
}

function chatAdapter(transport: Transport, chatUrl: string, version: string, claim: () => boolean): OllamaChatAdapter {
  const { scope } = transport;
  let failure: OllamaHttpFailure | undefined;
  let finishBody: (() => void) | undefined;
  function onFailure(cause: OllamaStreamFailure): void {
    failure ??= cause;
    finishBody?.();
    scope.close();
  }
  async function fetchChat(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
    const url = input instanceof URL ? input.href : input;
    if (url !== chatUrl || init?.method !== "POST" || typeof init.body !== "string" ||
      (init.redirect !== undefined && init.redirect !== "error") || !claim()) {
      failure ??= { code: "request_invalid" };
      return Promise.reject(new Error(failure.code));
    }
    const cancel = () => { failure ??= { code: "cancelled" }; scope.close(); };
    const signal = init.signal;
    if (signal?.aborted) cancel();
    else signal?.addEventListener("abort", cancel, { once: true, signal: scope.signal });
    const result = await sendChat(transport, init.body, version, (finish) => { finishBody = finish; });
    if (result.ok) return result.value;
    failure ??= result.error;
    scope.close();
    return Promise.reject(new Error(failure.code));
  }
  return { fetchImpl: fetchChat, failure: () => failure, onFailure };
}

function createOllamaConnection(address: OllamaAddress, budget: OllamaHttpBudget, deps: OllamaHttpDeps) {
  const agent = new SingleSocketAgent(() => (deps.connect ?? createConnection)(address.port, address.host));
  const scope = connectionScope(budget, agent);
  const transport: Transport = { address, budget, agent, scope, prove: deps.proveOwner ?? proveOllamaOwner };
  const chatUrl = `http://${addressText(address.host, address.port, address.family === 6 ? "IPv6" : "IPv4")}/api/chat`;
  let active = false;
  let chatSent = false;

  async function read(call: HttpCall & { readonly path: ReadPath }): Promise<HttpResult<ReadReply>> {
    if (active || chatSent) return invalidRequest;
    active = true;
    try {
      const reply = await send(transport, call);
      if (!reply.ok) return reply;
      const status = reply.value.statusCode ?? 0;
      const payload = await abortable(readBoundedBody(responseBody(reply.value), READ_CAP[call.path], scope.signal), scope.signal);
      const expired = scope.failure();
      if (expired !== undefined) return err(expired);
      if (payload.truncated || !payload.complete) { scope.close(); return badReply; }
      return ok({ status, text: status === 200 ? payload.text : "" });
    } catch {
      scope.close();
      return err(scope.failure() ?? { code: "unreachable" });
    } finally {
      active = false;
    }
  }

  function claimChat(): boolean {
    if (active || chatSent) return false;
    chatSent = true;
    return true;
  }
  const connection: OllamaConnection = {
    chatUrl, chat: (version) => chatAdapter(transport, chatUrl, version, claimChat),
    readVersion: () => read({ path: "/api/version" }),
    readTags: () => read({ path: "/api/tags" }),
    readShow(model, runner) {
      const parsed = parseOllamaModelId(model);
      if (!parsed.ok || parsed.value !== model || (runner !== "llamacpp" && runner !== "ggml" && runner !== "mlx")) {
        return Promise.resolve(invalidRequest);
      }
      if (isOllamaCloudName(parsed.value)) return Promise.resolve(err({ code: "cloud_refused" }));
      return read({ path: "/api/show", body: JSON.stringify({ model, runner }) });
    },
  };
  return { connection, close: scope.close };
}

/** Keep the callback open until it has used or discarded the last response body. */
export async function withOllamaConnection<T, E>(
  address: string, budget: OllamaHttpBudget, use: (connection: OllamaConnection) => Promise<Result<T, E>>, deps: OllamaHttpDeps = {},
): Promise<Result<T, E | OllamaHttpFailure>> {
  const parsed = parseOllamaAddress(address);
  if (!parsed.ok) return err({ code: parsed.error });
  const expired = stopped(budget);
  if (expired !== undefined) return err(expired);
  const connectMs = budget.connectTimeoutMs ?? CONNECT_MS;
  if (!Number.isSafeInteger(budget.deadline) || budget.deadline - Date.now() > MAX_TIMER_MS ||
    !Number.isSafeInteger(connectMs) || connectMs < 1 || connectMs > MAX_TIMER_MS) return invalidRequest;
  const { connection, close } = createOllamaConnection(parsed.value, budget, deps);
  try {
    return await use(connection);
  } finally {
    close();
  }
}

/** Doctor only reads version and tags, on one proved socket. It never starts Ollama. */
export function probeOllama(address: string, budget: OllamaHttpBudget, deps?: OllamaHttpDeps) {
  return withOllamaConnection(address, budget, async (connection) => {
    const version = await connection.readVersion();
    if (!version.ok) return version;
    if (version.value.status !== 200) return err<OllamaHttpFailure>({ code: "bad_reply" });
    const parsed = parseOllamaVersionReply(version.value.text);
    if (!parsed.ok) return parsed.error === "too_old" ? err<OllamaHttpFailure | { readonly code: "too_old" }>({ code: "too_old" }) : badReply;
    const tags = await connection.readTags();
    if (!tags.ok) return tags;
    if (tags.value.status !== 200) return badReply;
    const discovered = parseOllamaTagsReply(tags.value.text, address, parsed.value);
    return discovered.ok ? ok({ version: parsed.value, ...discovered.value }) : badReply;
  }, deps);
}
