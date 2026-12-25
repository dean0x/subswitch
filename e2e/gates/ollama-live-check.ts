import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { createServer, request } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { pipeline } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { estimateTokens } from "../../src/codex-request.js";
import { createSseParser, type SseEvent } from "../../src/codex-response.js";
import { loadConfig } from "../../src/config.js";
import { detectOllamaInstall, createOllamaStart, type OllamaLaunchPlan } from "../../src/ollama-install.js";
import type { OllamaHttpBudget } from "../../src/ollama-http.js";
import { createOllamaRuntime } from "../../src/ollama-runtime.js";
import { isPlainObject } from "../../src/plain-object.js";
import { buildDeps, createProxyServer, listenServer, liveOllamaDeps } from "../../src/server.js";
import { err, ok } from "../../src/result.js";
import { doctorTag, doctorOwner } from "../../test/helpers/ollama-doctor.js";
import { ollamaChatChunk, ollamaChatChunkWithOptionalKeys, ollamaShowReply } from "../../test/fixtures/ollama-replies.js";
import { answerAccepted, answerFit, anthropicStub, askLine, blocksOf, checkToolResults, claudeClientEnv, claudePrintArgs,
  close, createReadFixture, dryConfigEnv, freePorts, gatedMain, objectFromJson, prepareClientFolder, privateFolder,
  plainAbsolute, readRequestBody, textOf, type LiveArguments, type MainIO } from "./live-check-shared.js";
import { nativeProcess, type NativeProcessResult } from "./native-process.js";
import { pinnedBinary, pinnedPlan, pinnedSpawn, type ChildSpawn, type PinnedBinary } from "./ollama-live-binary.js";
import { allowedAddress, BodyFacts, CALLS, captureBody, CASE_MS, clientProfile, compactionOf, COUNT, createLedger, directChat, FAILURES, gatedConnection,
  getLocal, HOST, listenerPids, LONG_TOKENS, MESSAGES, MODEL, ollamaErrorCode, OVERFLOW, permittedStore, portFree, readShow, readTags, REQUEST_BYTES,
  RUN_MS, SCRATCH_PORT, startChild, stopOwned, TOKENS, trackChild, type CaseLimits, type Ledger } from "./ollama-live-safety.js";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const SMALL = "claude-haiku-4-5-20251001";
const QUALIFIED = `ollama:${MODEL}`;
const MIN_CONTEXT = 32_768;
const IO_LIMIT = 1024 * 1024;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
export const LIVE_PHRASE = "start the Ollama live check: 6 requests, chats and tools per case, 8 requests for overflow, 1024 tokens or 4096 for tools and overflow, 300 seconds per case or 1500 for overflow, 45 minutes total, zero retries, zero Anthropic sends";
/** Only the live mode has these values. */
interface LiveInputs { readonly modelStore: string; readonly binary: PinnedBinary }
type Args = LiveArguments & { readonly live?: LiveInputs };
interface Ports { readonly port: number; readonly relayPort: number }
type FakeFault = "anthropic" | "unknown_key" | "tool_cap" | "cut_prompt";
/** Only a dry run can use a simulated client. Its requests go through the same caps as the requests of the real client. */
type FakeClient = (start: { readonly argv: readonly string[]; readonly tokens: number; readonly timeoutMs: number;
  send(body: object): Promise<{ readonly status: number }> }) => Promise<NativeProcessResult>;
interface Fakes { readonly fakeFault?: FakeFault; readonly fakeClient?: FakeClient; readonly ports?: Ports }
const Results = z.enum(["passed", "failed", "not_covered", "unproven"]);
const number = z.number().nonnegative();
const Case = z.strictObject({ name: z.enum(["tool", "stream", "client", "cancel", "overflow", "second_model", "reload", "reuse", "reports", "stop"]),
  result: Results, ms: number, relay: number, chats: number, tools: number,
  coldMs: number.optional(), warmMs: number.optional(), tokensPerSecond: number.optional(), cancelMs: number.optional(),
  fixedContext: number.optional(), vramBytes: number.optional(), relayContext: number.optional(), automaticContext: number.optional(),
  promptTokens: number.optional(), toolTokensEstimate: number.optional(), byteTokenEstimate: number.optional(),
  projector: z.boolean().optional(), runner: z.enum(["llamacpp", "ggml", "mlx"]).optional(),
  runnerKind: z.enum(["llama-shift", "llama-no-shift", "mlx", "go"]).optional(), reloadLog: z.boolean().optional(), cancelLog: z.boolean().optional(),
  direct: Results.optional(), relayOverflow: Results.optional(), compaction: Results.optional(), status: number.optional(),
  relayCode: z.enum(["prompt_too_long", "model_too_large", "bad_reply", "server_error", "timeout", "request_refused", "other"]).optional() });
const Start = z.strictObject({ pid: z.int().positive(), startedMs: z.int().positive() });
export const Evidence = z.strictObject({ mode: z.enum(["live", "dry-run"]), success: z.boolean(), failure: z.enum(FAILURES).optional(),
  anthropic: number, ms: number, cases: z.array(Case).max(10), bodies: z.array(BodyFacts).max(CALLS),
  starts: z.array(Start).max(2), appUnchanged: z.boolean().optional() });
type Report = z.infer<typeof Evidence>;
type Facts = Omit<z.infer<typeof Case>, "name" | "ms" | "relay" | "chats" | "tools">;
const verdict = (pass: boolean): Facts["result"] => pass ? "passed" : "failed";
const elapsed = (start: number) => Math.round(performance.now() - start);
const user = (content: string) => ({ role: "user", content });
const ASK = "Reply with one short word.";
const SMALL_CONTEXT = 512;
/**
 * Ollama never drops the only message. So each turn is short, and only the total is larger than the context.
 * Ollama raises the context of a vision model to at least 2048. So the total is about 4000 words.
 */
const LONG_HISTORY = Array.from({ length: 81 }, (_, turn) => ({ role: turn % 2 === 0 ? "user" : "assistant", content: " word".repeat(50) }));
const message = (content = ASK, model = QUALIFIED) => ({ model, max_tokens: 64, messages: [user(content)] });
const asList = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const object = (value: unknown) => isPlainObject(value) ? value : {};
const json = (raw: Buffer | undefined) => objectFromJson(raw?.toString());
const routingFailure = (res: ServerResponse) => res.writeHead(502).end();

function post(address: number | string, path: string, bytes: Buffer, signal: AbortSignal, auth: string): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    if (typeof address === "number" && !allowedAddress(`${HOST}:${address}`)) { reject(new Error("address_refused")); return; }
    const req = request({ ...(typeof address === "number" ? { host: HOST, port: address } : { socketPath: address }), path,
      method: "POST", signal, agent: false, headers: { "content-type": "application/json", authorization: `Bearer ${auth}`,
        "content-length": bytes.length } }, resolve);
    req.once("error", reject); req.end(bytes);
  });
}

async function gateReply(upstream: IncomingMessage, res: ServerResponse, ledger: Ledger) {
  const admit = (block: unknown) => {
    const row = object(block);
    if (row["type"] !== "tool_use") return true;
    const id = row["id"];
    if (typeof id !== "string" || ledger.toolIds?.has(id)) { ledger.fail("case_failed"); return false; }
    if (!ledger.admit("tools")) return false;
    ledger.toolIds?.add(id);
    return true;
  };
  const status = upstream.statusCode ?? 502;
  if (upstream.headers["content-type"]?.startsWith("text/event-stream")) {
    res.writeHead(status, { "content-type": "text/event-stream" });
    pipeline(upstream, createSseParser(IO_LIMIT, false, "discard"), async function* (events: AsyncIterable<SseEvent>) {
      let size = 0;
      for await (const { event, data } of events) {
        size += Buffer.byteLength(data) + (event?.length ?? 0) + 16;
        if (size > IO_LIMIT) { ledger.fail("case_cap"); return; }
        if (!admit(objectFromJson(data)?.["content_block"])) return;
        yield `${event === undefined ? "" : `event: ${event}\n`}${data.split("\n").map(line => `data: ${line}\n`).join("")}\n`;
      }
    }, res, () => { /* The pipeline closes both ends on error. */ });
    return;
  }
  const bytes = await readRequestBody(upstream, IO_LIMIT);
  if (bytes === undefined || !(blocksOf(json(bytes)?.["content"]) ?? []).every(admit)) {
    if (bytes === undefined) ledger.fail("case_cap");
    routingFailure(res); return;
  }
  res.writeHead(status, upstream.headers).end(bytes);
}

function startAdmission(socket: string, ledger: Ledger, auth: string, fixture: string, report: Report) {
  let capture = false;
  let estimate = 0;
  let toolEstimate = 0;
  let readResult = false;
  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    const path = req.url?.split("?", 1)[0];
    if (req.method !== "POST" || req.headers.authorization !== `Bearer ${auth}` || (path !== MESSAGES && path !== COUNT)) {
      routingFailure(res); return;
    }
    const retry = req.headers["x-stainless-retry-count"];
    if (retry !== undefined && retry !== "0") { ledger.fail("case_cap"); routingFailure(res); return; }
    const budget = ledger.budget;
    if (!budget || !ledger.admit("relay")) { routingFailure(res); return; }
    const timer = setTimeout(() => req.destroy(), Math.max(1, budget.deadline - Date.now()));
    const bytes = await readRequestBody(req, REQUEST_BYTES).finally(() => clearTimeout(timer));
    const body = json(bytes);
    if (bytes === undefined || body === undefined) { ledger.fail("case_cap"); routingFailure(res); return; }
    const tokens = path === COUNT ? 0 : body["max_tokens"];
    if (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens < 0 || tokens > ledger.tokens) {
      ledger.fail("case_cap"); routingFailure(res); return;
    }
    if (capture) {
      const scan = captureBody(body, bytes);
      if (report.bodies.length < CALLS) report.bodies.push(scan.facts);
      estimate = Math.max(estimate, estimateTokens(bytes));
      toolEstimate = Math.max(toolEstimate, estimateTokens(Buffer.from(JSON.stringify(body["tools"] ?? []))));
      if (!scan.ok) { ledger.fail("body_keys"); routingFailure(res); return; }
    }
    const checked = checkToolResults(body, fixture);
    if (!checked.ok) { ledger.fail("case_failed"); routingFailure(res); return; }
    readResult ||= checked.value;
    for (const row of asList(body["messages"])) for (const block of blocksOf(object(row)["content"]) ?? []) {
      const id = block["tool_use_id"];
      if (block["type"] === "tool_result" && (typeof id !== "string" || !ledger.toolIds?.has(id))) {
        ledger.fail("case_failed"); routingFailure(res); return;
      }
    }
    const upstream = await post(socket, path, bytes, budget.signal, auth);
    res.once("close", () => upstream.destroy());
    upstream.once("error", () => res.destroy());
    if (res.destroyed) { upstream.destroy(); return; }
    await gateReply(upstream, res, ledger);
  };
  const server = createServer((req, res) => { void handler(req, res).catch(() => routingFailure(res)); });
  return { server, capture: (enabled: boolean) => { capture = enabled; }, facts: () => ({ estimate, toolEstimate, readResult }) };
}

async function relayPost(port: number, auth: string, budget: OllamaHttpBudget, body: unknown, cancel = false) {
  const start = performance.now();
  const cancelSend = new AbortController();
  // Claude Code sends this query.
  const reply = await post(port, `${MESSAGES}?beta=true`, Buffer.from(JSON.stringify(body)), AbortSignal.any([budget.signal, cancelSend.signal]), auth);
  let first: number | undefined;
  const status = reply.statusCode ?? 0;
  const bytes = await new Promise<Buffer | undefined>(resolve => {
    reply.once("data", () => {
      first = performance.now();
      if (cancel && status === 200) cancelSend.abort();
    });
    void readRequestBody(reply, IO_LIMIT).then(resolve);
  });
  const streamMs = first === undefined ? 0 : performance.now() - first;
  const firstMs = first === undefined ? undefined : Math.round(first - start);
  const text = bytes?.toString() ?? "";
  const events = text.split("\n").flatMap(line => line.startsWith("data: ") ? [objectFromJson(line.slice(6))] : []);
  const usage = object(events.findLast(event => event?.["type"] === "message_delta")?.["usage"]);
  const output = usage["output_tokens"];
  const tokensPerSecond = typeof output === "number" && output > 0 && streamMs > 0 ? Math.round(1000 * output / streamMs) : undefined;
  const complete = events.some(event => event?.["type"] === "message_stop") && !events.some(event => event?.["type"] === "error") &&
    object(events.find(event => event?.["type"] === "message_start")?.["message"])["model"] === MODEL;
  const code = ollamaErrorCode(text);
  const relayCode = Case.shape.relayCode.safeParse(code ?? "other");
  return { status, firstMs, complete, tokensPerSecond, text, body: objectFromJson(text), relayCode: relayCode.data ?? "other" } as const;
}

function fakeOllama(fixtureName: string, fault?: FakeFault) {
  const second = "test-small:latest";
  let loaded: { name: string; context_length: number } | undefined;
  let reloads = 0;
  const server = createServer((req, res) => {
    const respond = async () => {
      const body = json(await readRequestBody(req, REQUEST_BYTES));
      const model = typeof body?.["model"] === "string" ? body["model"] : MODEL;
      const reply = (value: unknown, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      switch (req.url) {
        case "/api/version": return reply({ version: "0.40.25" });
        case "/api/tags": return reply({ models: [doctorTag(MODEL), doctorTag(second), doctorTag("test:cloudy")] });
        case "/api/show": return reply({ ...ollamaShowReply, model_info: { ...ollamaShowReply.model_info, "llama.context_length": 131_072 } });
        case "/api/ps": return reply({ models: loaded ? [{ ...loaded, size_vram: 1024, digest: doctorTag().digest, details: { runner: "llamacpp" } }] : [] });
        case "/api/chat": {
          const context = Number(object(body?.["options"])["num_ctx"] ?? 4096);
          const history = asList(body?.["messages"]).map(object);
          // The simulated server counts words as tokens. It refuses only a history that is too long in total.
          const sizes = history.map(row => String(row["content"]).split(/\s+/).filter(Boolean).length);
          const tooLong = sizes.every(size => size < context) && sizes.reduce((sum, size) => sum + size, 0) > context;
          // With the fault, the server cuts the history and replies with status 200.
          if (context === SMALL_CONTEXT && tooLong && fault !== "cut_prompt") return reply({ error: "the prompt is longer than the context length currently available to the model; shorten the prompt, adjust the context length in settings, or use a model with a longer context length" }, 400);
          if (loaded?.name === model && loaded.context_length !== context) reloads++;
          loaded = body?.["keep_alive"] === 0 ? undefined : { name: model, context_length: context };
          const result = history.some(row => row["role"] === "tool");
          const spec = object(object(asList(body?.["tools"])[0])["function"]);
          const name = spec["name"];
          const tool = typeof name === "string" && !result;
          res.writeHead(200, { "content-type": "application/x-ndjson" });
          const chunk = { ...ollamaChatChunk, model, message: { role: "assistant", content: tool ? "" : result ? fixtureName : "dry probe reply",
            ...(tool ? { tool_calls: Array.from({ length: fault === "tool_cap" && name === "Read" ? 7 : 1 }, (_, index) => ({
              function: { index, name, arguments: name === "Read" ? { file_path: "./package.json" } : {} },
            })) } : {}) } };
          res.write(`${JSON.stringify(chunk)}\n`);
          const { eval_count, prompt_eval_count } = ollamaChatChunkWithOptionalKeys;
          res.end(`${JSON.stringify({ ...ollamaChatChunk, model, done: true, done_reason: "stop", eval_count, prompt_eval_count })}\n`);
          return;
        }
        default: return reply({}, 404);
      }
    };
    void respond().catch(() => routingFailure(res));
  });
  return { server, log: () => `OLLAMA_CONTEXT_LENGTH:0 default_num_ctx=4096 ${"reloading model\n".repeat(Math.min(2, reloads))}` };
}

const reloadCount = (log: string) => log.match(/\bmsg="reloading model"|\breloading model\n/g)?.length ?? 0;
const textFit = (body: Record<string, unknown> | undefined, name: string) => body?.["model"] === MODEL &&
  (blocksOf(body["content"]) ?? []).some(block => answerAccepted(answerFit(textOf(block) ?? "", name)));
const toolUsed = (body: Record<string, unknown> | undefined, name: string) => (blocksOf(body?.["content"]) ?? [])
  .find(block => block["type"] === "tool_use" && block["name"] === name && typeof block["id"] === "string");
const loadRow = (rows: Awaited<ReturnType<typeof getLocal>>, name: string, digest: string) => rows?.find(row => row.name === name && row.digest === digest);

async function exercise(args: Args, scratch: string, report: Report, ledger: Ledger,
  { fakeFault: fault, fakeClient, ports: fixedPorts }: Fakes) {
  const dry = args.mode === "dry-run";
  const free = fixedPorts ?? await freePorts("port", "relayPort");
  const port = dry ? free.port : SCRATCH_PORT;
  const { relayPort } = free;
  if (port === relayPort || relayPort === SCRATCH_PORT || (dry && port === SCRATCH_PORT) ||
      !await portFree(port) || !await portFree(relayPort)) { ledger.fail("busy_port"); return; }
  const address = `${HOST}:${port}`;
  const { modelStore: store, binary } = args.live ?? {};
  if (!dry && (process.platform !== "darwin" || store === undefined || binary === undefined || !await permittedStore(store))) { ledger.fail("setup_failed"); return; }
  const home = join(scratch, "home");
  const clientHome = join(scratch, "client-home");
  const clientConfig = join(clientHome, "config");
  await mkdir(home, { mode: 0o700 }); await mkdir(clientConfig, { recursive: true, mode: 0o700 });
  const fixture = createReadFixture();
  const fixtureName = objectFromJson(fixture.packageJson)?.["name"];
  const folder = await prepareClientFolder(scratch, REPO, fixture.packageJson);
  if (!folder.ok || typeof fixtureName !== "string") { ledger.fail("setup_failed"); return; }
  const env = await dryConfigEnv(scratch, home, scratch);
  delete env["TMPDIR"];
  const real = liveOllamaDeps({ env, home });
  // The relay looks for an installed app before its start. Its launcher then gets the exact binary.
  if (!dry && !detectOllamaInstall(address, real.binaryFs).ok) { ledger.fail("setup_failed"); return; }
  const before = dry ? undefined : await listenerPids(11434);
  if (!dry && before === undefined) { ledger.fail("listener_unproven"); return; }
  type Tracked = ReturnType<typeof trackChild> & { readonly log?: () => string };
  let child: z.infer<typeof Start> & Tracked | undefined;
  const fake = dry ? fakeOllama(fixtureName, fault) : undefined;
  const log = () => fake?.log() ?? child?.log?.() ?? "";
  type Spawn = typeof real.spawn;
  type Launch = (plan: OllamaLaunchPlan, context: Parameters<Spawn>[1], spawnPinned: ChildSpawn, store: string) => Promise<Tracked | undefined>;
  const guarded = (launch: Launch): Spawn => async (_plan, context) => {
    if (dry || store === undefined || binary === undefined || child !== undefined || context.signal.aborted || ledger.signal.aborted || !context.allowed() ||
        context.address.host !== HOST || context.address.port !== port || report.starts.length >= 2 || !await permittedStore(store) ||
        !await portFree(port) || context.signal.aborted || ledger.signal.aborted || !context.allowed()) return err("start_failed");
    const spawnPinned = pinnedSpawn(binary, real.binaryFs, () => ledger.fail("binary_refused"));
    const launched = await launch(pinnedPlan(binary), context, spawnPinned, store).catch(() => undefined);
    const started = await launched?.seen;
    if (launched === undefined || started === undefined) return err("start_failed");
    child = { ...launched, ...started };
    report.starts.push(started);
    return ok(undefined);
  };
  const spawn = guarded(async (plan, _context, spawnPinned, models) => startChild(plan, home, models, spawnPinned));
  // The relay uses its own launcher. This script gives it the exact binary and records the child.
  const relaySpawn = guarded(async (plan, context, spawnPinned, models) => {
    let tracked: Tracked | undefined;
    const product = liveOllamaDeps({ env: { ...env, OLLAMA_MODELS: models }, home, childSpawn: (file, argv, options) => {
      const started = spawnPinned(file, argv, options);
      tracked = trackChild(started);
      return started;
    } });
    await product.spawn(plan, context);
    return tracked;
  });
  const proveOwner: typeof real.proveOwner = dry ? doctorOwner : async (connection, budget) => {
    const proof = await real.proveOwner(connection, budget);
    if (proof.ok && child?.pid === proof.value.pid) return proof;
    ledger.fail("listener_unproven");
    return err("owner_unverified");
  };
  const wire = gatedConnection(address, ledger, { proveOwner });
  const ps = async (signal: AbortSignal) => {
    if (!dry && (await listenerPids(port))?.join() !== String(child?.pid)) { ledger.fail("listener_unproven"); return undefined; }
    return getLocal(port, "/api/ps", signal);
  };
  const releaseChild = async () => {
    const saved = child;
    const listeners = await listenerPids(port);
    const owned = await stopOwned(saved, listeners);
    if (!owned) { await saved?.stop(); return false; }
    child = undefined;
    return portFree(port);
  };
  const config = loadConfig({ env: {}, homeDir: home, cwd: scratch, globalConfigPath: false, configPath: join(scratch, "relay.json"),
    readFile: () => JSON.stringify({ port: relayPort, providers: { ollama: { enabled: true, address, requestTimeoutMs: OVERFLOW.ms },
      zai: { enabled: false }, cursor: { enabled: false }, kimi: { enabled: false } },
      modelRedirects: { [SMALL]: { target: QUALIFIED, enabled: true } } }) });
  if (!config.ok) { ledger.fail("setup_failed"); return; }
  const auth = randomUUID();
  const built = buildDeps(config.value.config, { log() {} }, { liveKeyEnv: {}, fetchImpl: async () => new Response(null, { status: 502 }),
    providerDeps: { ollama: endpoint => createOllamaRuntime(endpoint, { ...real, withConnection: wire, proveOwner, spawn: relaySpawn }) } });
  if (!built.ok) { ledger.fail("setup_failed"); return; }
  const deps = built.value;
  deps.forwardAnthropic.close?.();
  const relay = createProxyServer({ ...deps, forwardAnthropic: anthropicStub(() => { report.anthropic++; ledger.fail("anthropic_send"); }, "", "") });
  const socket = join(scratch, "relay.sock");
  const admission = startAdmission(socket, ledger, auth, fixture.readOutput, report);
  const through = (budget: OllamaHttpBudget, body: unknown, cancel = false) => relayPost(relayPort, auth, budget, body, cancel);
  const run = async (name: z.infer<typeof Case>["name"], task: (budget: OllamaHttpBudget) => Promise<Facts>, limits: CaseLimits = {}) => {
    if (ledger.signal.aborted) return;
    const start = performance.now();
    const { budget, counts } = ledger.begin(limits);
    const facts = await task(budget).catch((): Facts => ({ result: "failed" }));
    if (budget.signal.aborted && !ledger.signal.aborted) ledger.fail("case_cap");
    report.cases.push({ name, ms: elapsed(start), ...counts, ...facts, result: ledger.signal.aborted ? "failed" : facts.result });
  };
  try {
    const { budget } = ledger.begin();
    if (fake) {
      if (!(await listenServer(fake.server, port, HOST)).ok) { ledger.fail("busy_port"); return; }
    } else if (binary === undefined) { ledger.fail("setup_failed"); return; } else {
      const start = createOllamaStart(real, () => ok(pinnedPlan(binary)), spawn, context => wire(address, context, async conn => {
        const version = await conn.readVersion();
        return version.ok && version.value.status === 200 ? ok(version.value.text) : version.ok ? err({ code: "bad_reply" as const }) : version;
      }));
      const ready = await start({ ...budget, epoch: 0, address: { host: HOST, family: 4, port }, allowed: () => !ledger.signal.aborted });
      if (!ready.ok) { ledger.fail("setup_failed"); return; }
    }
    const tagged = await wire(address, budget, async conn => {
      const rows = await readTags(conn, address);
      if (!rows) return ok(undefined);
      const primary = rows.find(row => row.kind === "show" && row.key.canonicalName === MODEL);
      if (primary?.kind !== "show") return ok(undefined);
      const checked = await readShow(conn, primary);
      return ok(checked === undefined ? undefined : { primary, checked, rows });
    });
    if (!tagged.ok || !tagged.value) { ledger.fail("setup_failed"); return; }
    const { primary, checked, rows } = tagged.value;
    const listen = await new Promise<boolean>(resolve => { relay.once("error", () => resolve(false)); relay.listen(socket, () => resolve(true)); });
    if (!listen || !(await listenServer(admission.server, relayPort, HOST)).ok) { ledger.fail("busy_port"); return; }
    deps.recordBoundPort?.(relayPort);
    deps.activateOllama();
    const direct = async (b: OllamaHttpBudget, row: typeof primary, options: Parameters<typeof directChat>[5]) => {
      const result = await directChat(wire, address, b, row.key.canonicalName, row.key.digest, options);
      if (result.result === "failed" && (result.code === "invalid_chunk" || result.code === "cloud_refused" || result.code === "bad_reply")) ledger.fail("invalid_chunk");
      return result;
    };
    const load = async (b: OllamaHttpBudget) => loadRow(await ps(b.signal), MODEL, primary.key.digest);
    const classify = (reply: Awaited<ReturnType<typeof through>>) => ({ status: reply.status, relayCode: reply.relayCode });
    await run("stream", async b => {
      const cold = await through(b, { ...message(), stream: true });
      const current = await load(b);
      const warm = cold.complete ? await through(b, { ...message(), stream: true }) : undefined;
      return { result: verdict(cold.complete && warm?.complete === true && current?.context_length === checked.fixed), ...classify(cold),
        coldMs: cold.firstMs, warmMs: warm?.firstMs, tokensPerSecond: warm?.tokensPerSecond, fixedContext: current?.context_length,
        vramBytes: current?.size_vram, projector: checked.projector, runner: current?.details?.runner, runnerKind: checked.evidence.runnerKind };
    });
    await run("reload", async b => {
      if (checked.evidence.runnerKind === "mlx") return { result: "unproven" };
      const unload = await direct(b, primary, { options: { num_predict: 1, num_ctx: checked.fixed }, keep_alive: 0 });
      if (unload.result !== "passed") return { result: unload.result };
      let empty = false;
      for (let poll = 0; poll < 20 && !b.signal.aborted; poll++) {
        const rows = await ps(b.signal);
        if (rows === undefined) break;
        if (rows.length === 0) { empty = true; break; }
        await sleep(100, undefined, { signal: b.signal });
      }
      if (!empty) return { result: "unproven" };
      const automatic = await direct(b, primary, { options: { num_predict: 1 } });
      if (automatic.result !== "passed") return { result: automatic.result };
      const initial = await load(b);
      const beforeLog = reloadCount(log());
      const handoff = await through(b, { ...message(), stream: true });
      const after = await load(b);
      const marker = /\bdefault_num_ctx[=:][" ]*([1-9][0-9]{0,5})\b/.exec(log())?.[1];
      const proven = !automatic.contextOption && marker !== undefined && Number(marker) === initial?.context_length;
      const reloadLog = reloadCount(log()) > beforeLog;
      return { result: proven ? verdict(handoff.complete && after?.context_length === checked.fixed && reloadLog) : "unproven",
        automaticContext: initial?.context_length, relayContext: after?.context_length, coldMs: automatic.firstMs, warmMs: handoff.firstMs, reloadLog };
    });
    await run("reuse", async b => {
      const beforeLoad = await load(b);
      const beforeLog = reloadCount(log());
      const reply = await through(b, { ...message(), stream: true });
      const after = await load(b);
      const reloadLog = reloadCount(log()) > beforeLog;
      return { result: reply.complete && beforeLoad?.context_length === checked.fixed && after?.context_length === checked.fixed && !reloadLog ? "passed" : "unproven", reloadLog };
    });
    await run("tool", async b => {
      const body = { ...message("Call read_fixture with an empty object. Then report the name from the result."),
        tools: [{ name: "read_fixture", input_schema: { type: "object", properties: {} } }] };
      const first = await through(b, body);
      const call = toolUsed(first.body, "read_fixture");
      if (call === undefined || first.body?.["model"] !== MODEL || first.body?.["stop_reason"] !== "tool_use") return { result: "failed" };
      const history = [...body.messages, { role: "assistant", content: [call] }, { role: "user", content: [
        { type: "tool_result", tool_use_id: call["id"], content: fixture.readOutput },
      ] }];
      const next = await through(b, { ...body, messages: history });
      const last = await through(b, { ...body, messages: [...history, { role: "assistant", content: next.body?.["content"] }, user("Repeat the name.")] });
      return { result: verdict(textFit(next.body, fixtureName) && textFit(last.body, fixtureName)) };
    }, { tokens: LONG_TOKENS });
    const client = async (b: OllamaHttpBudget, argv: readonly string[], tokens: number, timeoutMs: number) => {
      if (dry) return fakeClient?.({ argv, tokens, timeoutMs, send: body => through(b, { model: SMALL, ...body }) });
      return nativeProcess("/usr/bin/sandbox-exec", ["-p", clientProfile(relayPort, homedir()), "/usr/bin/env", "claude", ...argv], { cwd: folder.value,
        env: { PATH: env["PATH"], HOME: clientHome, CLAUDE_CONFIG_DIR: clientConfig, ...claudeClientEnv(tokens),
          ANTHROPIC_BASE_URL: `http://${HOST}:${relayPort}`, ANTHROPIC_AUTH_TOKEN: auth, ANTHROPIC_DEFAULT_HAIKU_MODEL: SMALL,
          CLAUDE_CODE_MAX_RETRIES: "0" },
        signal: b.signal, timeoutMs, maxBytes: IO_LIMIT });
    };
    const readClient = (b: OllamaHttpBudget) => client(b, [...claudePrintArgs({ tools: "Read", allowedTools: "Read(./package.json)", model: SMALL }),
      "--session-id", randomUUID(), "--max-turns", "3", "--", "Use Read on ./package.json. Return the name from the file."], LONG_TOKENS, CASE_MS);
    /** One prompt alone never compacts. So the client continues a short session with a prompt that the relay refuses. */
    const compactClient = async (b: OllamaHttpBudget, tooLong: string) => {
      const session = randomUUID();
      // The session files stay in the scratch home.
      const args = claudePrintArgs({ tools: "", allowedTools: "", model: SMALL }).filter(arg => arg !== "--no-session-persistence");
      args.splice(args.length - 1, 1, "stream-json", "--verbose", "--max-turns", "4");
      const first = await client(b, [...args, "--session-id", session, "--", ASK], OVERFLOW.tokens, OVERFLOW.ms);
      return first?.code !== 0 || first.failure ? first : client(b, [...args, "--resume", session, "--", tooLong], OVERFLOW.tokens, OVERFLOW.ms);
    };
    await run("client", async b => {
      admission.capture(true);
      try {
        const beforeChats = ledger.counts?.chats ?? 0;
        if (dry) {
          const model = fault === "anthropic" ? "claude-opus-4-6" : SMALL;
          const input = message("dry probe input", model);
          // Claude Code 2.1.355 can send each of these forms.
          const sent = { ...input, messages: [...input.messages, { role: "system", content: "dry probe note" }],
            thinking: { type: "enabled", budget_tokens: 1024, display: "updates" },
            tools: [{ type: "custom", name: "Read", input_schema: { type: "object" } },
              { name: "DeferredToolPlaceholder", input_schema: { type: "object" }, defer_loading: true }],
            ...(fault === "unknown_key" ? { new_field: true } : {}) };
          const first = await through(b, sent);
          const call = toolUsed(first.body, "Read");
          if (!call) return { result: "failed" };
          const second = await through(b, { ...sent, messages: [...sent.messages, { role: "assistant", content: [call] },
            { role: "user", content: [{ type: "tool_result", tool_use_id: call["id"], content: fixture.readOutput }] }] });
          const prompt = object(second.body?.["usage"])["input_tokens"];
          return { result: verdict((ledger.counts?.chats ?? 0) > beforeChats && textFit(second.body, fixtureName) && typeof prompt === "number"),
            promptTokens: typeof prompt === "number" ? prompt : undefined, toolTokensEstimate: admission.facts().toolEstimate,
            byteTokenEstimate: admission.facts().estimate };
        }
        const child = await readClient(b);
        const body = objectFromJson(child?.stdout);
        const usage = Object.values(object(body?.["modelUsage"])).map(value => object(value)["inputTokens"]);
        const promptTokens = usage.length > 0 && usage.every(v => typeof v === "number") ? usage.reduce<number>((sum, v) => sum + Number(v), 0) : undefined;
        const result = body?.["result"];
        const { estimate, toolEstimate, readResult } = admission.facts();
        return { result: verdict((ledger.counts?.chats ?? 0) > beforeChats && child?.code === 0 && !child.failure && readResult && typeof result === "string" &&
          answerAccepted(answerFit(result, fixtureName)) && promptTokens !== undefined && promptTokens + LONG_TOKENS <= MIN_CONTEXT &&
          estimate + LONG_TOKENS <= MIN_CONTEXT), promptTokens, toolTokensEstimate: toolEstimate, byteTokenEstimate: estimate };
      } finally { admission.capture(false); }
    }, { tokens: LONG_TOKENS });
    await run("cancel", async b => {
      if (dry) return { result: "unproven" };
      const beforeLog = log();
      const first = await through(b, { ...message("Count from 1 to 1000, one number per line."), max_tokens: TOKENS, stream: true }, true);
      const next = await through(b, { ...message(), stream: true });
      const cancelLog = /context canceled|client disconnected|request cancel/i.test(log().slice(beforeLog.length));
      return { result: verdict(first.status === 200 && first.firstMs !== undefined && !first.complete && next.complete &&
        next.firstMs !== undefined && next.firstMs <= 30_000 && cancelLog), cancelMs: next.firstMs, cancelLog };
    });
    const overflow = async (b: OllamaHttpBudget, row: typeof primary, fixed: number, compact: boolean): Promise<Facts> => {
      const native = await direct(b, row, { options: { num_predict: 16, num_ctx: SMALL_CONTEXT }, messages: LONG_HISTORY });
      if (native.result === "not_covered") return { result: "not_covered", direct: "not_covered" };
      const tooLong = "word".repeat(fixed + 4);
      const incoming = await through(b, message(tooLong, `ollama:${row.key.canonicalName}`));
      const checkedRelay = incoming.status === 400 && incoming.relayCode === "prompt_too_long";
      const child = compact ? await compactClient(b, tooLong) : undefined;
      const compaction = child ? compactionOf(child.stdout) : "not_covered";
      const directResult = verdict(native.result === "failed" && native.code === "prompt_too_long");
      const failed = !checkedRelay || compaction === "failed" || directResult === "failed";
      const settled = compaction === "unproven" ? "unproven" : "passed";
      return { ...classify(incoming), result: failed ? "failed" : settled,
        direct: directResult, relayOverflow: verdict(checkedRelay), compaction };
    };
    await run("overflow", b => overflow(b, primary, checked.fixed, true), OVERFLOW);
    await run("second_model", async b => {
      for (const row of rows) {
        if (b.signal.aborted || row.kind !== "show" || row.key.canonicalName === MODEL) continue;
        const candidate = await wire(address, b, async conn => ok(await readShow(conn, row)));
        if (candidate.ok && candidate.value?.evidence.hasTools && !candidate.value.projector) return overflow(b, row, candidate.value.fixed, false);
      }
      return { result: "not_covered" };
    });
    await run("reports", async b => {
      if (dry) return { result: "unproven" };
      if (!await releaseChild()) { ledger.fail("listener_unproven"); return { result: "failed" }; }
      await writeFile(env["SUBSWITCH_CONFIG"] ?? "", JSON.stringify({ providers: { ollama: { enabled: true, address } } }), { mode: 0o600 });
      for (const argv of [["doctor", "--json"], ["models", "--json", "--schema-version", "4"]]) {
        if (b.signal.aborted) return { result: "failed" };
        const reply = await nativeProcess(process.execPath, ["--import", import.meta.resolve("tsx"), join(REPO, "src/cli.ts"), ...argv],
          { cwd: scratch, env, signal: b.signal, timeoutMs: 20_000, maxBytes: IO_LIMIT });
        if (reply.failure || !objectFromJson(reply.stdout) || !await portFree(port)) return { result: "failed" };
      }
      return { result: "passed" };
    });
    await run("stop", async b => {
      if (dry) return { result: "unproven" };
      if (child !== undefined || !await portFree(port)) return { result: "failed" };
      const reply = await through(b, { ...message(), stream: true });
      return { result: verdict(report.starts.length === 2 && reply.complete && (await listenerPids(port))?.join() === String(report.starts[1]?.pid)) };
    });
    const required = dry ? ["tool", "stream", "client", "overflow", "reload", "second_model", "reuse"] :
      ["tool", "stream", "client", "cancel", "overflow", "reload", "reports", "stop"];
    const unmet = report.cases.filter(row => row.result === "failed" || (required.includes(row.name) && row.result !== "passed"));
    const summaryOnly = unmet.every(row => row.result === "unproven" && row.compaction === "unproven");
    if (unmet.length > 0) ledger.fail(summaryOnly ? "summary_incomplete" : "case_failed");
  } finally {
    if (admission.server.listening) await close(admission.server);
    if (relay.listening) await close(relay);
    await deps.shutdownProviders();
    if (fake?.server.listening) await close(fake.server);
    if (!dry) {
      if (!await releaseChild()) ledger.fail("listener_unproven");
      const after = await listenerPids(11434);
      report.appUnchanged = after !== undefined && before?.join() === after.join();
      if (!report.appUnchanged) ledger.fail("listener_unproven");
    }
  }
}

export async function runCheck(args: Args, options: Fakes & { out?: (line: string) => void } = {}): Promise<Report | undefined> {
  const out = options.out ?? (() => {});
  const refuse = (code: string) => { out(JSON.stringify({ success: false, code })); return undefined; };
  if (!await privateFolder(args.evidenceRoot)) return refuse("evidence_root_invalid");
  const interrupt = new AbortController();
  const signalled = () => interrupt.abort();
  for (const signal of SIGNALS) process.on(signal, signalled);
  const ledger = createLedger(AbortSignal.any([interrupt.signal, AbortSignal.timeout(RUN_MS)]));
  const report: Report = { mode: args.mode, success: false, anthropic: 0, cases: [], bodies: [], starts: [], ms: 0 };
  const start = performance.now();
  try {
    const scratch = await mkdtemp(join(await realpath(tmpdir()), "ollama-"));
    await exercise(args, scratch, report, ledger, options).finally(() => rm(scratch, { recursive: true, force: true }));
  } catch { ledger.fail("setup_failed"); }
  finally { for (const signal of SIGNALS) process.off(signal, signalled); }
  if (!ledger.failure && ledger.signal.aborted) ledger.fail("interrupted");
  report.ms = elapsed(start);
  report.failure = ledger.failure;
  report.success = ledger.failure === undefined;
  const validated = Evidence.safeParse(report);
  if (!validated.success) return refuse("evidence_invalid");
  try {
    const folder = join(args.evidenceRoot, `ollama-${args.mode}-${randomUUID()}`);
    await mkdir(folder, { mode: 0o700 });
    await writeFile(join(folder, "report.json"), `${JSON.stringify(validated.data, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    out(JSON.stringify({ success: report.success, evidence: folder }));
    return validated.data;
  } catch { return refuse("evidence_write_failed"); }
}

const LIVE_OPTIONS = ["--model-store", "--ollama-binary", "--ollama-sha256"] as const;

export const main = (args: readonly string[], io: Omit<MainIO, "run"> & { run(args: Args): Promise<boolean> }): Promise<number> => {
  const at = LIVE_OPTIONS.map(name => args.indexOf(name));
  const [modelStore, path, sha256] = at.map(index => index < 0 ? undefined : args[index + 1]);
  const flags = args.filter((_, i) => !at.some(index => index >= 0 && (i === index || i === index + 1)));
  const live = flags.includes("--live");
  const binary = pinnedBinary(path, sha256);
  const inputs = modelStore !== undefined && plainAbsolute(modelStore) && binary !== undefined ? { modelStore, binary } : undefined;
  if (live ? inputs === undefined : at.some(index => index >= 0)) return gatedMain([], io, LIVE_PHRASE);
  const normalized = !live && !flags.includes("--dry-run") ? ["--dry-run", ...flags] : flags;
  return gatedMain(normalized, { ...io, run: parsed => io.run({ ...parsed, ...(inputs === undefined ? {} : { live: inputs }) }) }, LIVE_PHRASE);
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = (line: string) => process.stdout.write(`${line}\n`);
  process.exitCode = await main(process.argv.slice(2), { env: process.env, stdinIsTTY: process.stdin.isTTY === true,
    stdoutIsTTY: process.stdout.isTTY === true, ask: askLine, out, run: async parsed => (await runCheck(parsed, { out }))?.success === true });
}
