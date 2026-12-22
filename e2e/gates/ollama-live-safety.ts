import { execFile, type ChildProcess } from "node:child_process";
import { connect, createServer, Socket } from "node:net";
import { request } from "node:http";
import { stat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { parseOllamaAddress } from "../../src/ollama-address.js";
import { parseOllamaTagsReply, parseOllamaVersionReply, projectOllamaShowEvidence } from "../../src/ollama-discovery.js";
import type { OllamaShowWork } from "../../src/ollama-discovery.js";
import { classifyOllamaUpstreamError, OLLAMA_ERRORS } from "../../src/ollama-errors.js";
import { withOllamaConnection } from "../../src/ollama-http.js";
import type { OllamaConnection, OllamaHttpBudget, OllamaHttpDeps } from "../../src/ollama-http.js";
import { isOllamaCloudName, parseOllamaModelId } from "../../src/ollama-models.js";
import { OLLAMA_LINE_BYTES, OLLAMA_REPLY_BYTES, validateOllamaChunk } from "../../src/ollama-stream.js";
import type { OllamaLaunchPlan } from "../../src/ollama-install.js";
import { err, ok } from "../../src/result.js";
import { blocksOf, objectFromJson, privateFolder, readCapped, readRequestBody } from "./live-check-shared.js";
import type { ChildSpawn } from "./ollama-live-binary.js";

export const MODEL = "gemma4:latest";
export const SCRATCH_PORT = 11500;
export const HOST = "127.0.0.1";
export const CASE_MS = 300_000;
export const RUN_MS = 2_700_000;
export const CALLS = 6;
export const TOKENS = 1024;
export const LONG_TOKENS = 4096;
/**
 * The client sends 4 requests for a compaction, and up to 6 if the model does not complete the summary. The script sends one more.
 * In the worst case, 5 replies have the full length: 1024 s at 20 tokens per second, plus the prompts and two loads of the model.
 */
export const OVERFLOW = { relay: 8, tokens: LONG_TOKENS, ms: 1_500_000 } as const;
export interface CaseLimits { readonly relay?: number; readonly tokens?: number; readonly ms?: number }
export const REQUEST_BYTES = 512 * 1024;
export const MESSAGES = "/v1/messages";
export const COUNT = `${MESSAGES}/count_tokens`;
export const FAILURES = ["address_refused", "path_refused", "case_cap", "anthropic_send", "body_keys", "invalid_chunk",
  "listener_unproven", "busy_port", "binary_refused", "setup_failed", "interrupted", "summary_incomplete", "case_failed"] as const;
type Failure = typeof FAILURES[number];
type Call = "relay" | "chats" | "tools";

export function createLedger(stop: AbortSignal) {
  const fatal = new AbortController();
  const signal = AbortSignal.any([stop, fatal.signal]);
  let failure: Failure | undefined;
  let active: { counts: Record<Call, number>; relay: number; tokens: number; budget: OllamaHttpBudget; toolIds: Set<string> } | undefined;
  const fail = (code: Failure) => { failure ??= code; fatal.abort(); };
  return {
    signal, fail, get failure() { return failure; }, get budget() { return active?.budget; }, get toolIds() { return active?.toolIds; },
    get counts() { return active?.counts; }, get tokens() { return active?.tokens ?? 0; },
    begin({ relay = CALLS, tokens = TOKENS, ms = CASE_MS }: CaseLimits = {}) {
      const budget = { deadline: Date.now() + ms, signal: AbortSignal.any([signal, AbortSignal.timeout(ms)]) };
      const counts = { relay: 0, chats: 0, tools: 0 };
      active = { budget, counts, relay, tokens, toolIds: new Set() };
      return { budget, counts };
    },
    admit(kind: Call, tokens = 0) {
      if (signal.aborted) return false;
      if (active === undefined || active.budget.signal.aborted || Date.now() >= active.budget.deadline ||
          active.counts[kind] >= (kind === "relay" ? active.relay : CALLS) || !Number.isSafeInteger(tokens) || tokens < 0 || tokens > active.tokens) {
        fail("case_cap"); return false;
      }
      active.counts[kind]++;
      return true;
    },
  };
}
export type Ledger = ReturnType<typeof createLedger>;

export function allowedAddress(address: string): boolean {
  const parsed = parseOllamaAddress(address);
  return parsed.ok && parsed.value.host === HOST && parsed.value.port !== 11434;
}

export async function portFree(port: number): Promise<boolean> {
  if (!allowedAddress(`${HOST}:${port}`)) return false;
  return new Promise(resolve => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen({ port, host: HOST, exclusive: true }, () => probe.close(error => resolve(error === undefined)));
  });
}

const WIRE = new Map([["/api/version", "GET"], ["/api/tags", "GET"], ["/api/show", "POST"], ["/api/chat", "POST"]]);
// Check the actual request line, before the first write for each scoped HTTP call.
export function gateSocket(port: number, host: string, ledger: Ledger, next: () => string | undefined,
  dial: NonNullable<OllamaHttpDeps["connect"]> = (p, h) => connect(p, h)): Socket {
  if (!allowedAddress(`${host}:${port}`)) {
    ledger.fail("address_refused");
    return new Socket().destroy(new Error("address_refused"));
  }
  const socket = dial(port, host);
  const write = socket.write.bind(socket);
  socket.write = (data: string | Uint8Array, encoding?: BufferEncoding | ((error?: Error | null) => void),
    cb?: (error?: Error | null) => void) => {
    const path = next();
    if (path !== undefined) {
      const method = WIRE.get(path);
      const prefix = typeof data === "string" ? data.slice(0, 128) : Buffer.from(data.subarray(0, 128)).toString("ascii");
      if (method === undefined || !prefix.startsWith(`${method} ${path} HTTP/1.1\r\n`)) {
        ledger.fail("path_refused"); socket.destroy(new Error("path_refused")); return false;
      }
    }
    return typeof encoding === "function" ? write(data, encoding) : write(data, encoding, cb);
  };
  return socket;
}

export function gatedConnection(endpoint: string, ledger: Ledger, deps: OllamaHttpDeps): typeof withOllamaConnection {
  return async (address, budget, use) => {
    if (!allowedAddress(address) || address !== endpoint) {
      ledger.fail("address_refused"); return err({ code: "invalid_address" });
    }
    let expected: string | undefined;
    const withPath = <T>(path: string, call: () => T): T => { expected = path; return call(); };
    return withOllamaConnection(address, budget, connection => use({
      chatUrl: connection.chatUrl,
      readVersion: () => withPath("/api/version", connection.readVersion),
      readTags: () => withPath("/api/tags", connection.readTags),
      readShow: (model, runner) => withPath("/api/show", () => connection.readShow(model, runner)),
      chat: version => {
        const adapter = connection.chat(version);
        const capped: typeof fetch = (input, init) => {
          const body = objectFromJson(init?.body, REQUEST_BYTES);
          const options = body?.["options"];
          const predict = z.object({ num_predict: z.int().positive() }).safeParse(options);
          if (!predict.success) ledger.fail("case_cap");
          if (!predict.success || !ledger.admit("chats", predict.data.num_predict)) return Promise.resolve(new Response(null, { status: 502 }));
          return withPath("/api/chat", () => adapter.fetchImpl(input, init));
        };
        return { ...adapter, fetchImpl: capped };
      },
    }), { ...deps, connect: (port, host) => gateSocket(port, host, ledger, () => {
      const path = expected; expected = undefined; return path;
    }, deps.connect) });
  };
}

export async function readTags(connection: OllamaConnection, address: string, model?: string) {
  const version = await connection.readVersion();
  const verified = version.ok && version.value.status === 200 ? parseOllamaVersionReply(version.value.text) : undefined;
  if (!verified?.ok) return undefined;
  const tags = await connection.readTags();
  if (!tags.ok || tags.value.status !== 200) return undefined;
  const rows = parseOllamaTagsReply(tags.value.text, address, verified.value, model);
  return rows.ok ? rows.value.rows : undefined;
}

export async function readShow(connection: OllamaConnection, work: OllamaShowWork) {
  if (isOllamaCloudName(work.key.canonicalName)) return undefined;
  const show = await connection.readShow(work.request.model, work.request.runner);
  if (!show.ok) return undefined;
  const checked = projectOllamaShowEvidence(work, show.value.status, show.value.text);
  if (!checked.verdict.routable || checked.showDigestMismatch) return undefined;
  const body = objectFromJson(show.value.text);
  if (body === undefined) return undefined;
  return { ...checked, projector: Object.hasOwn(body, "projector_info"), fixed: checked.verdict.numCtx,
    contextOption: typeof body["parameters"] === "string" && /\bnum_ctx\b/.test(body["parameters"]) };
}

async function directStreamValid(response: Response, version: string): Promise<boolean> {
  const reader = response.body?.getReader();
  if (reader === undefined) return false;
  let total = 0;
  let tail = Buffer.alloc(0);
  let ended = false;
  const accept = (line: Uint8Array) => {
    if (ended) return false;
    const row = validateOllamaChunk(line, version);
    if (row.ok) ended = row.value.end !== undefined;
    return row.ok;
  };
  try {
    for (let i = 0; i < 65_536; i++) {
      const read = await reader.read();
      if (read.done) return (tail.length === 0 || accept(tail)) && ended;
      total += read.value.length;
      if (total > OLLAMA_REPLY_BYTES) return false;
      const bytes = Buffer.concat([tail, read.value]);
      let start = 0;
      for (let line = 0; line < bytes.length; line++) {
        if (bytes[line] !== 10) continue;
        if (!accept(bytes.subarray(start, line))) return false;
        start = line + 1;
      }
      tail = Buffer.from(bytes.subarray(start));
      if (tail.length > OLLAMA_LINE_BYTES) return false;
    }
    return false;
  } catch { return false; }
  finally { await reader.cancel().catch(() => undefined); }
}

type Direct = { readonly result: "not_covered" } | { readonly result: "failed"; readonly code: string } |
  { readonly result: "passed"; readonly firstMs: number; readonly contextOption: boolean };
export async function directChat(wire: typeof withOllamaConnection, address: string, budget: OllamaHttpBudget,
  model: string, digest: string | undefined, options: { options: { num_predict: number; num_ctx?: number }; messages?: unknown; keep_alive?: number }): Promise<Direct> {
  const parsed = parseOllamaModelId(model);
  const skipped = { result: "not_covered" } as const;
  if (!parsed.ok || isOllamaCloudName(parsed.value) || digest === undefined) return skipped;
  const reply = await wire<Direct, never>(address, budget, async connection => {
    const [row, extra] = await readTags(connection, address, model) ?? [];
    if (row?.kind !== "show" || extra !== undefined || row.key.canonicalName !== model || row.key.digest !== digest) return ok(skipped);
    const proof = await readShow(connection, row);
    if (proof === undefined) return ok(skipped);
    const adapter = connection.chat(row.key.serverVersion);
    const start = performance.now();
    const response = await adapter.fetchImpl(connection.chatUrl, { method: "POST", redirect: "error", signal: budget.signal,
      body: JSON.stringify({ model, runner: row.request.runner, stream: true, truncate: false, shift: false,
        messages: [{ role: "user", content: "Reply with one word." }], ...options }) }).catch(() => undefined);
    if (response === undefined) return ok({ result: "failed", code: adapter.failure()?.code ?? "bad_reply" } as const);
    const firstMs = Math.round(performance.now() - start);
    if (!response.ok) {
      const text = await readCapped(response, 2048).catch(() => "");
      return ok({ result: "failed", code: classifyOllamaUpstreamError(response.status, text, row.key.serverVersion, proof.evidence.runnerKind) });
    }
    const valid = await directStreamValid(response, row.key.serverVersion);
    return ok(valid ? { result: "passed", firstMs, contextOption: proof.contextOption } : { result: "failed", code: "invalid_chunk" });
  });
  return reply.ok ? reply.value : skipped;
}

const Fields = {
  top: "model messages max_tokens stream temperature top_p top_k stop_sequences system tools tool_choice metadata cache_control thinking output_config context_management",
  blocks: "text image tool_use tool_result tool_reference thinking redacted_thinking", toolTypes: "custom", tool: "type name description input_schema cache_control defer_loading strict",
  choice: "type name disable_parallel_tool_use", thinking: "type budget_tokens display",
};
const KeyName = z.string().regex(/^[a-zA-Z_][a-zA-Z_0-9-]{0,63}$|^\?$/);
const Keys = z.array(KeyName).max(128);
export const BodyFacts = z.strictObject({ top: Keys, blocks: Keys, toolTypes: Keys, tool: Keys, choice: Keys, thinking: Keys,
  nestedUnknown: Keys, firstModel: z.boolean(), strict: z.boolean(), contextManagement: z.boolean(), disableParallel: z.boolean() });
const obj = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
const values = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const clean = (keys: readonly string[]) => [...new Set(keys)].slice(0, 128).map(key => KeyName.safeParse(key).success ? key : "?");
const type = (row: unknown) => Object.getOwnPropertyDescriptor(obj(row), "type")?.value as unknown;
const property = (row: unknown, key: string): unknown => Object.getOwnPropertyDescriptor(obj(row), key)?.value;

export function captureBody(body: Record<string, unknown>, raw: Buffer) {
  const messages = values(body["messages"]);
  const tools = values(body["tools"]);
  const messageBlocks = messages.flatMap(row => blocksOf(property(row, "content")) ?? []);
  const system = blocksOf(body["system"]) ?? [];
  const allBlocks = [...system, ...messageBlocks, ...messageBlocks.flatMap(row =>
    row["type"] === "tool_result" ? blocksOf(row["content"]) ?? [] : [])];
  const keys = { top: Object.keys(body), blocks: allBlocks.map(row => String(type(row))),
    toolTypes: tools.flatMap(row => type(row) === undefined ? [] : [String(type(row))]), tool: tools.flatMap(row => Object.keys(obj(row))),
    choice: Object.keys(obj(body["tool_choice"])), thinking: Object.keys(obj(body["thinking"])) };
  const missing = (kind: keyof typeof Fields) => keys[kind].filter(key => !Fields[kind].split(" ").includes(key));
  const nested = Object.keys(obj(body["output_config"])).filter(key => key !== "effort");
  const firstModel = /^\s*\{\s*"model"\s*:/.test(raw.subarray(0, 8192).toString());
  const facts = { top: clean(keys.top), blocks: clean(keys.blocks.map(key => missing("blocks").includes(key) ? "?" : key)),
    toolTypes: clean(keys.toolTypes.map(key => key === "custom" ? key : "?")), tool: clean(keys.tool), choice: clean(keys.choice),
    thinking: clean(keys.thinking), nestedUnknown: clean([...missing("tool"), ...missing("choice"), ...missing("thinking"), ...nested]),
    firstModel, strict: keys.tool.includes("strict"), contextManagement: keys.top.includes("context_management"),
    disableParallel: keys.choice.includes("disable_parallel_tool_use") };
  return { facts, ok: firstModel && Object.keys(Fields).every(kind => missing(kind as keyof typeof Fields).length === 0) && nested.length === 0 };
}

const Ps = z.object({ models: z.array(z.object({ name: z.string(), digest: z.string(), context_length: z.int().positive(),
  size_vram: z.int().nonnegative(), details: z.object({ runner: z.enum(["llamacpp", "ggml", "mlx"]).optional() }).optional() })).max(256) });
export async function getLocal(port: number, path: "/api/ps", signal: AbortSignal) {
  if (!allowedAddress(`${HOST}:${port}`) || signal.aborted) return undefined;
  const text = await new Promise<Buffer | undefined>(resolve => {
    const req = request({ host: HOST, port, path, signal, agent: false }, res => {
      if (res.statusCode !== 200) { res.destroy(); resolve(undefined); return; }
      void readRequestBody(res, 64 * 1024).then(resolve);
    });
    req.once("error", () => resolve(undefined)); req.end();
  });
  const parsed = Ps.safeParse(objectFromJson(text?.toString()));
  return parsed.success ? parsed.data.models : undefined;
}

const CutText = z.string().regex(/exceeded the \d{1,9} output token maximum/);
const Compacted = z.object({ type: z.literal("system"), subtype: z.literal("status"), compact_result: z.string() });
const SummaryCut = Compacted.extend({ compact_result: z.literal("failed"), compact_error: CutText });
const CutResult = z.object({ type: z.literal("result"), result: CutText });
/**
 * Read the events of the client. "passed" shows only that the client compacts, not that the session continues.
 * "unproven" needs a summary that did not end within the token limit as the last compaction and as the cause in the last result.
 */
export function compactionOf(stdout: string): "passed" | "failed" | "unproven" {
  const events = stdout.split("\n").map(line => objectFromJson(line));
  if (events.some(event => event?.["type"] === "system" && event["subtype"] === "compact_boundary")) return "passed";
  const cut = SummaryCut.safeParse(events.findLast(event => Compacted.safeParse(event).success)).success &&
    CutResult.safeParse(events.findLast(event => event?.["type"] === "result")).success;
  return cut ? "unproven" : "failed";
}

export const ollamaErrorCode = (raw: string) => {
  const message = property(objectFromJson(raw)?.["error"], "message");
  return Object.entries(OLLAMA_ERRORS).find(([, value]) => typeof message === "string" && message.startsWith(value.text))?.[0];
};

export async function permittedStore(path: string): Promise<boolean> {
  if (!await privateFolder(path)) return false;
  const manifest = join(path, "manifests", "registry.ollama.ai", "library", "gemma4", "latest");
  try {
    return await realpath(manifest) === manifest && (await stat(manifest)).isFile() && await privateFolder(join(path, "blobs"));
  } catch { return false; }
}

/** The client can open only the relay port, and it can not read the sign-in files of the user. The profile accepts no numeric host. */
export function clientProfile(relayPort: number, userHome: string): string {
  const privatePaths = [".claude", ".claude.json", "Library/Keychains"].map(path => `(subpath ${JSON.stringify(join(userHome, path))})`).join(" ");
  return `(version 1) (allow default) (deny network*) (allow network-outbound (remote ip "localhost:${relayPort}"))
    (deny file-read* ${privatePaths} (subpath "/Library/Keychains"))
    (deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.SecurityServer"))`;
}

const runFile = promisify(execFile);
export async function listenerPids(port: number): Promise<readonly number[] | undefined> {
  // This inspection never opens a listener or a connection.
  const parse = (stdout: string) => stdout.trim().split("\n").filter(Boolean);
  try {
    const { stdout, stderr } = await runFile("/usr/sbin/lsof", ["-nP", "-a", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"],
      { env: {}, timeout: 2000, maxBuffer: 8192 });
    const rows = parse(stdout);
    // `lsof` adds one line for each file descriptor of a process.
    if (stderr !== "" || !rows.every(row => /^(?:p[1-9][0-9]{0,8}|f[0-9]{1,9})$/.test(row))) return undefined;
    return [...new Set(rows.filter(row => row.startsWith("p")).map(row => Number(row.slice(1))))].sort();
  } catch (cause) {
    return z.object({ code: z.literal(1), stdout: z.literal(""), stderr: z.literal("") }).safeParse(cause).success ? [] : undefined;
  }
}

interface OwnedStart { readonly pid: number; readonly startedMs: number; stop(): Promise<boolean> }
export async function stopOwned(child: OwnedStart | undefined, listeners: readonly number[] | undefined): Promise<boolean> {
  if (listeners === undefined || listeners.some(pid => pid !== child?.pid) || (child !== undefined && child.startedMs <= 0)) return false;
  return child === undefined || await child.stop();
}

export function startChild(plan: OllamaLaunchPlan, home: string, store: string, spawn: ChildSpawn) {
  if (plan.launcher !== "server") return undefined;
  const child = spawn(plan.command, [...plan.args], { cwd: home, env: { HOME: home, LANG: "C", OLLAMA_MODELS: store,
    OLLAMA_HOST: `${HOST}:${SCRATCH_PORT}`, OLLAMA_NUM_PARALLEL: "1", OLLAMA_DEBUG: "1" },
    shell: false, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  const collect = (chunk: Buffer) => { log = (log + chunk.toString()).slice(-128 * 1024); };
  child.stdout?.on("data", collect); child.stderr?.on("data", collect);
  return { ...trackChild(child), log: () => log };
}

/** Hold the start evidence of a child that this script or the relay started. */
export function trackChild(child: ChildProcess) {
  const exited = new Promise<true>(resolve => child.once("close", () => resolve(true)));
  const seen = new Promise<{ pid: number; startedMs: number } | undefined>(resolve => {
    child.once("error", () => resolve(undefined));
    child.once("spawn", () => resolve(child.pid === undefined ? undefined : { pid: child.pid, startedMs: Date.now() }));
  });
  const stop = async () => {
    const alive = () => child.exitCode === null && child.signalCode === null;
    // The relay releases its child. Hold the event loop until the exit is known.
    if (alive()) child.ref();
    if (alive()) child.kill("SIGTERM");
    if (await Promise.race([exited, sleep(2500, false, { ref: false })])) return true;
    if (alive()) child.kill("SIGKILL");
    const done = await Promise.race([exited, sleep(1000, false, { ref: false })]);
    if (!done) { child.stdout?.destroy(); child.stderr?.destroy(); child.unref(); }
    return done;
  };
  return { seen, stop };
}
