import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import type { AnthropicForwarder } from "../../src/anthropic-passthrough.js";
import { DEFAULT_PORT, loadConfig, userConfigPath } from "../../src/config.js";
import { toAnthropicErrorBody } from "../../src/errors.js";
import { GEMINI_ERRORS, type GeminiErrorCode } from "../../src/gemini-errors.js";
import { GEMINI_MODELS } from "../../src/gemini-models.js";
import { isPlainObject } from "../../src/plain-object.js";
import { GEMINI_EVENTS } from "../../src/provider-events.js";
import type { ProviderHandler } from "../../src/provider-handler.js";
import { readBoundedBody, respondJson } from "../../src/provider-transport.js";
import { err, ok, type Result } from "../../src/result.js";
import { actionControlPath, publishActionControl } from "../../src/routing/action-control.js";
import { buildDeps, createProxyServer, listenServer, liveGeminiDeps, type ProviderDepsById } from "../../src/server.js";
import { BOOTSTRAP_URL, CAPS, CountsSchema, GENERATE_URL, MAX_MODELS, ModelSchema, PROBE_BYTES, PROBE_MS, REQUEST_MS, SESSION_MS,
  STOP_CODES, cappedFetch, createLedger, type Ledger, type RequestBudget } from "./gemini-live-caps.js";
import { actionsDirectory, askLine, confirmLive, dryConfigEnv, freePort, parseArguments, prepareClientFolder,
  privateFolder, type GateIO, type LiveArguments } from "./live-check-common.js";
import { closeWithCompletion, nativeProcess } from "./native-process.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const COOLDOWN_MS = 75_000;
const MAX_CLAUDE_CALLS = 32;
const MAX_LOOPBACK_CALLS = 128;
const DEFAULT_MODELS = GEMINI_MODELS.filter((id) => id.startsWith("gemini-4-hydrogen-"));
export const LIVE_PHRASE = `start the Gemini live check: ${CAPS.probe.load} loadCodeAssist, 0 onboardUser, ` +
  `${CAPS.probe.generate} probe calls, ${CAPS.probe.output} probe output tokens, no probe tools, 30 s, 1 MiB; ` +
  `${CAPS.session.generate} calls, ${CAPS.session.output} output tokens and ${CAPS.session.thinking} thinking tokens per model; ` +
  `${CAPS.total} Google requests, ${MAX_CLAUDE_CALLS} Claude requests, ${MAX_LOOPBACK_CALLS} loopback calls, ` +
  `60 s per request, 15 min session, ${CAPS.cancel} cancel run, 0 agy runs`;
export const liveGate = (io: GateIO) => confirmLive(LIVE_PHRASE, io);

interface GeminiArguments extends LiveArguments { readonly models: readonly string[] }
const ModelsSchema = z.array(ModelSchema).min(1).max(MAX_MODELS).refine((models) => new Set(models).size === models.length);

function parseGeminiArguments(args: readonly string[]): Result<GeminiArguments, "invalid_input" | "invalid_models"> {
  const index = args.indexOf("--models");
  const list = index === -1 ? DEFAULT_MODELS : args[index + 1]?.split(",", MAX_MODELS + 1);
  const models = ModelsSchema.safeParse(list);
  if (!models.success || (index !== -1 && index !== args.lastIndexOf("--models"))) return err("invalid_models");
  const common = parseArguments(index === -1 ? args : args.filter((_, at) => at !== index && at !== index + 1));
  return common === undefined ? err("invalid_input") : ok({ ...common, models: models.data });
}

interface MainIO extends GateIO {
  out(line: string): void;
  run(args: GeminiArguments): Promise<boolean>;
}
type Out = MainIO["out"];

export async function main(args: readonly string[], io: MainIO): Promise<number> {
  const parsed = parseGeminiArguments(args);
  const refuse = (code: string): number => { io.out(JSON.stringify({ success: false, code })); return 2; };
  if (!parsed.ok) return refuse(parsed.error);
  if (parsed.value.mode === "live") {
    const gate = await liveGate(io);
    if (!gate.ok) return refuse(gate.error);
  }
  return await io.run(parsed.value) ? 0 : 1;
}

/** Inspect the user file even if the selected run-action config bypasses it. */
export function checkUserConfig(env: NodeJS.ProcessEnv, homeDir: string, load = loadConfig):
  Result<{ readonly port: number }, "user_config_invalid" | "user_config_has_gemini_block"> {
  const user = load({ configPath: userConfigPath(env, homeDir), env: {}, globalConfigPath: false, readFile(path) {
    try { return readFileSync(path, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "{}";
      throw error;
    }
  } });
  if (!user.ok) return err("user_config_invalid");
  if (user.value.configuredProviders.has("gemini")) return err("user_config_has_gemini_block");
  const active = load({ env, homeDir, cwd: REPO_ROOT, allowProjectPort: false });
  return active.ok ? ok({ port: active.value.config.port }) : err("user_config_invalid");
}

const FailureSchema = z.enum([...STOP_CODES, "repo_root_required", "evidence_root_invalid", "user_config_invalid",
  "user_config_has_gemini_block", "setup_failed", "listen_failed", "probe_failed", "client_folder_failed", "control_failed",
  "attach_failed", "session_timeout", "action_not_completed", "model_failed", "cleanup_failed", "evidence_failed"]);
type FailureCode = z.infer<typeof FailureSchema>;
const StatusSchema = z.enum(["2xx", "3xx", "4xx", "5xx", "none"]);
type StatusClass = z.infer<typeof StatusSchema>;
const statusClass = (status: number): StatusClass => StatusSchema.safeParse(`${Math.floor(status / 100)}xx`).data ?? "none";
const ProbeName = z.enum(["stream", "json", "cancel"]);
const ProbeSchema = z.strictObject({ name: ProbeName, status: z.enum([...StatusSchema.options, "not_supported"]), ok: z.boolean() });
type Probe = z.infer<typeof ProbeSchema>;
const ModelSchemaRow = z.strictObject({ model: ModelSchema, dispatches: z.number().int().min(0).max(CAPS.session.generate),
  toolRoundTrip: z.boolean(), errorReplies: z.number().int().min(0).max(MAX_LOOPBACK_CALLS),
  statusClasses: z.array(StatusSchema).max(StatusSchema.options.length), pass: z.boolean() });
type ModelRow = z.infer<typeof ModelSchemaRow>;
const EvidenceSchema = z.strictObject({
  success: z.boolean(), failure: FailureSchema.nullable(), caps: CountsSchema, probes: z.array(ProbeSchema).max(ProbeName.options.length),
  models: z.array(ModelSchemaRow).min(1).max(MAX_MODELS), cleanupOk: z.boolean(),
});
type Evidence = z.infer<typeof EvidenceSchema>;
export const checkEvidence = (value: unknown): boolean => EvidenceSchema.safeParse(value).success;
export const modelPassed = (row: Pick<ModelRow, "dispatches" | "toolRoundTrip" | "errorReplies">): boolean =>
  row.dispatches > 0 && row.toolRoundTrip && row.errorReplies === 0;

export function observeGeminiFailure(ledger: Ledger, status: number): void {
  if (status === 429) ledger.refuse("quota");
  if (status === 401) ledger.refuse("sign_in_expired");
}

const makeRows = (models: readonly string[]): ModelRow[] => models.map((model) => ({
  model, dispatches: 0, toolRoundTrip: false, errorReplies: 0, statusClasses: [], pass: false,
}));
const refuseReply = (res: Parameters<ProviderHandler["handleMessages"]>[1]): void =>
  respondJson(res, 400, toAnthropicErrorBody("invalid_request_error", "The live check refused this request."));

const TEST_REPLY = "test-data-reply";
const CANCEL_PROMPT = "Count from 1 to 200, one number on each line.";
const ASK = "Reply with the single word ready.";

/** Test data only. No live provider or Keychain I/O. */
const fakeGeminiDeps = (): ProviderDepsById["gemini"] => {
  const access = `test-data-access-${randomUUID()}`;
  const project = "test-data-project";
  const record = { token: { access_token: access, refresh_token: `test-data-refresh-${randomUUID()}`, expiry: "2099-01-01T00:00:00Z" } };
  return {
    reader: {
      probe: async () => ok({ modifiedAtMs: 0 }),
      readSecret: async () => ok(`go-keyring-base64:${Buffer.from(JSON.stringify(record)).toString("base64")}`),
    },
    fetch: async (input, init) => {
      if (new Headers(init?.headers).get("authorization") !== `Bearer ${access}`) return new Response(null, { status: 401 });
      if (input === BOOTSTRAP_URL) return Response.json({ cloudaicompanionProject: project });
      if (input !== GENERATE_URL || typeof init?.body !== "string") return new Response(null, { status: 404 });
      const raw = init.body;
      const body: unknown = JSON.parse(raw);
      if (!isPlainObject(body) || body["project"] !== project) return new Response(null, { status: 400 });
      const part = raw.includes('"tools":') && !raw.includes('"functionResponse":')
        ? { functionCall: { id: "test-data-call", name: "Read", args: { file_path: "package.json" } }, thoughtSignature: "test-data-signature" }
        : { text: TEST_REPLY };
      const frame = (finish: boolean) => `data: ${JSON.stringify({ response: { candidates: [{
        content: { parts: [part] }, ...(finish ? { finishReason: "STOP" } : {}),
      }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, thoughtsTokenCount: 0, totalTokenCount: 3 } } })}\n\n`;
      const headers = { "content-type": "text/event-stream" };
      if (!raw.includes(CANCEL_PROMPT)) return new Response(frame(true), { headers });
      const signal = init.signal;
      let clean = () => {};
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(frame(false)));
          const timer = setTimeout(() => { clean(); controller.close(); }, 10_000);
          const abort = () => { clean(); controller.close(); };
          clean = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); };
          if (signal?.aborted) abort();
          else signal?.addEventListener("abort", abort, { once: true });
        },
        cancel() { clean(); },
      });
      return new Response(stream, { headers });
    },
  };
};

interface Site {
  readonly home: string;
  readonly port: number;
  readonly env: NodeJS.ProcessEnv;
  readonly configPath: string;
  readonly mode: LiveArguments["mode"];
  readonly gemini: ProviderDepsById["gemini"];
}

async function openSite(mode: Site["mode"], scratch: string): Promise<Result<Site, FailureCode>> {
  const home = mode === "live" ? homedir() : join(scratch, "home");
  if (mode === "live") {
    const config = checkUserConfig(process.env, home);
    if (!config.ok) return config;
    // A missed attach can not fall back to an uncapped Claude or Gemini connection.
    const configPath = join(scratch, "client-config.json");
    const port = config.value.port;
    await writeFile(configPath, JSON.stringify({ port, anthropic: { baseUrl: `http://127.0.0.1:${port}` } }), { mode: 0o600, flag: "wx" });
    return ok({ home, port, configPath, mode, env: process.env, gemini: liveGeminiDeps() });
  }
  const temp = join(scratch, "tmp");
  await mkdir(home, { mode: 0o700 });
  await mkdir(temp, { mode: 0o700 });
  const port = await freePort();
  if (port === DEFAULT_PORT) return err("setup_failed");
  const env = await dryConfigEnv(scratch, home, temp, port);
  const configPath = env["SUBSWITCH_CONFIG"];
  if (configPath === undefined) return err("setup_failed");
  return ok({ home, port, configPath, mode, env, gemini: fakeGeminiDeps() });
}

const refusalHandler: ProviderHandler = {
  async handleMessages(_req, res) { refuseReply(res); },
  handleCountTokens(_req, res) { refuseReply(res); },
};
const CLAUDE_PATHS = new Set(["/v1/messages", "/v1/messages/count_tokens"]);

function cappedClaude(inner: AnthropicForwarder, site: Site, ledger: Ledger, session: () => boolean): AnthropicForwarder {
  let calls = 0;
  const forward: AnthropicForwarder = (req, res, body) => {
    const path = (req.url ?? "").split("?")[0] ?? "";
    if (site.mode !== "live" || !session() || req.method !== "POST" || !CLAUDE_PATHS.has(path) ||
      body?.kind !== "complete" || body.bytes.length > PROBE_BYTES || ledger.failure !== undefined || calls >= MAX_CLAUDE_CALLS) {
      ledger.refuse("cost_cap");
      refuseReply(res);
      return;
    }
    if (path === "/v1/messages") {
      const parsed = parseObject(body.bytes.toString("utf8"));
      if (!validOutput.safeParse(parsed?.["max_tokens"]).success) {
        ledger.refuse("cost_cap");
        refuseReply(res);
        return;
      }
    }
    calls++;
    const timer = setTimeout(() => res.destroy(), REQUEST_MS);
    const abort = () => res.destroy();
    ledger.signal.addEventListener("abort", abort, { once: true });
    res.once("close", () => { clearTimeout(timer); ledger.signal.removeEventListener("abort", abort); });
    res.once("finish", () => { if (res.statusCode === 429) ledger.refuse("quota"); });
    inner(req, res, body);
  };
  return Object.assign(forward, { close: () => inner.close?.() });
}

const validOutput = z.number().int().min(1).max(CAPS.session.output);
const parseObject = (text: string): Record<string, unknown> | undefined => {
  try { const value: unknown = JSON.parse(text); return isPlainObject(value) ? value : undefined; }
  catch { return undefined; }
};
const holdsToolResult = (body: Record<string, unknown>): boolean => Array.isArray(body["messages"]) && body["messages"].some((message) =>
  isPlainObject(message) && Array.isArray(message["content"]) && message["content"].some((part) => isPlainObject(part) && part["type"] === "tool_result"));

type Scope = RequestBudget & { geminiError: boolean; unauthorized: boolean };
function openProxy(site: Site, ledger: Ledger, rows: ModelRow[], onProbeCancel: () => void) {
  const config = loadConfig({ configPath: site.configPath, env: {}, readFile: () => JSON.stringify({
    port: site.port,
    providers: { gemini: { requestTimeoutMs: REQUEST_MS, streamIdleTimeoutMs: REQUEST_MS } },
    codexIngress: { enabled: false },
    limits: { maxBufferedBodyBytes: PROBE_BYTES },
  }) });
  if (!config.ok || !config.value.config.providers.gemini.optedIn) return undefined;
  const budget = new AsyncLocalStorage<Scope>();
  const refuseNetwork: typeof fetch = async () => { ledger.refuse("broken_cap"); throw new Error("broken_cap"); };
  const deps = buildDeps(config.value.config, { log(_level, event, fields) {
    const code = fields?.errorCode;
    if (code === undefined || !Object.hasOwn(GEMINI_ERRORS, code) || event === GEMINI_EVENTS.upstream401Refreshing) return;
    const scope = budget.getStore();
    if (scope === undefined) return;
    scope.geminiError = true;
    if (code === "sign_in_again") ledger.refuse("sign_in_expired");
    if (GEMINI_ERRORS[code as GeminiErrorCode].status === 429) ledger.refuse("quota");
  } }, {
    fetchImpl: refuseNetwork,
    providerDeps: {
      gemini: { reader: site.gemini.reader, fetch: cappedFetch(ledger, () => budget.getStore(), site.gemini.fetch,
        { verifyWireCaps: site.mode === "live" }) },
      together: { env: {}, platform: "linux", exec: async () => { throw new Error("unexpected_reader"); }, setTimer: () => () => {} },
    },
  });
  if (!deps.ok) return undefined;
  const routing = deps.value.sharedRouting;
  if (routing === undefined) { deps.value.forwardAnthropic.close?.(); return undefined; }
  const handler = deps.value.providers.gemini;
  let phase: RequestBudget["phase"] = "probe";
  let end = performance.now() + PROBE_MS;
  const gemini: ProviderHandler = {
    ...handler,
    async handleMessages(req, res, raw, parsed, model) {
      const body = isPlainObject(parsed) ? parsed : {};
      const cap = validOutput.safeParse(body["max_tokens"]);
      const row = rows.find((item) => item.model === model);
      if (!cap.success || row === undefined || (phase === "probe" && row !== rows[0])) {
        ledger.refuse("broken_cap");
        refuseReply(res);
        return;
      }
      const inSession = phase === "session";
      // Split the per-model allowance so two tool turns do not need the same tokens twice.
      const output = inSession ? Math.min(cap.data, Math.floor(CAPS.session.output / CAPS.session.generate)) : cap.data;
      const scope: Scope = { phase, model, output, tools: body["tools"] !== undefined || body["tool_choice"] !== undefined,
        thinking: inSession ? Math.floor(CAPS.session.thinking / CAPS.session.generate) : 0,
        deadline: Math.min(end, performance.now() + REQUEST_MS), geminiError: false, unauthorized: false,
        onGenerate(signal) {
          if (inSession) {
            row.dispatches++;
            row.toolRoundTrip ||= holdsToolResult(body);
          } else if (raw.includes(CANCEL_PROMPT)) {
            signal?.addEventListener("abort", onProbeCancel, { once: true });
          }
        },
        onUnauthorized() { scope.unauthorized = true; },
      };
      res.once("close", () => {
        const status = res.headersSent ? statusClass(res.statusCode) : "none";
        const failed = scope.geminiError || status !== "2xx" || !res.writableFinished;
        if (res.statusCode === 401 || (scope.unauthorized && failed)) observeGeminiFailure(ledger, 401);
        if (!inSession) return;
        if (!row.statusClasses.includes(status)) row.statusClasses.push(status);
        if (failed) row.errorReplies++;
      });
      await budget.run(scope, () => handler.handleMessages(req, res, raw, { ...body, max_tokens: output }, model));
    },
  };
  const proxy = createProxyServer({ ...deps.value, providers: {
    codex: refusalHandler, together: refusalHandler, kimi: refusalHandler, gemini,
  }, forwardAnthropic: cappedClaude(deps.value.forwardAnthropic, site, ledger, () => phase === "session") });
  return { proxy, capability: routing.actions.capability,
    startSession() { phase = "session"; end = performance.now() + SESSION_MS; } };
}

const ACTION_CREATE = "/__subswitch/actions";
const ACTION_END = /^\/__subswitch\/actions\/[a-f0-9-]{36}\/(complete|cancel)$/;
const ACTION_INGRESS = /^\/__subswitch\/action\/[a-f0-9-]{36}\/ingress\/v1\/messages(?:\/count_tokens)?$/;
type ActionEnd = "complete" | "cancel";

function watchInbound(server: Server, ledger: Ledger) {
  let phase: RequestBudget["phase"] = "probe";
  let calls = 0;
  let creating = false;
  let onEnd: (end: ActionEnd) => void = () => {};
  const [handler, ...others] = server.listeners("request");
  if (handler === undefined) return undefined;
  server.removeAllListeners("request");
  server.on("request", (req, res) => {
    const path = (req.url ?? "").split("?")[0] ?? "";
    const end = ACTION_END.exec(path)?.[1];
    const create = path === ACTION_CREATE;
    const allowed = phase === "probe" ? path === "/v1/messages" : (create && !creating) || end !== undefined || ACTION_INGRESS.test(path);
    if (!allowed || req.method !== "POST" || ledger.failure !== undefined) { refuseReply(res); req.resume(); return; }
    if (calls >= MAX_LOOPBACK_CALLS) { ledger.refuse("cost_cap"); refuseReply(res); req.resume(); return; }
    calls++;
    if (create) {
      creating = true;
      res.once("close", () => { creating = res.statusCode === 201; });
    }
    if (end === "complete" || end === "cancel") res.once("finish", () => { if (res.statusCode === 200) onEnd(end); });
    handler.call(server, req, res);
  });
  for (const listener of others) server.on("request", listener as Parameters<Server["on"]>[1]);
  return {
    wait(signal: AbortSignal): Promise<ActionEnd | undefined> {
      phase = "session";
      return new Promise((resolve) => {
        const finish = (end?: ActionEnd) => {
          signal.removeEventListener("abort", abort);
          onEnd = () => {};
          resolve(end);
        };
        const abort = () => finish();
        if (signal.aborted) { finish(); return; }
        signal.addEventListener("abort", abort, { once: true });
        onEnd = finish;
      });
    },
  };
}

const PROBE_OUTPUT = Math.floor(CAPS.probe.output / CAPS.probe.generate);
async function runProbes(port: number, model: string, ledger: Ledger, signal: AbortSignal, cancelled: () => boolean): Promise<Probe[]> {
  const results: Probe[] = [];
  for (const name of ProbeName.options) {
    if (ledger.failure !== undefined) break;
    const client = new AbortController();
    let status: StatusClass = "none";
    let passed = false;
    try {
      if (name === "cancel" && !ledger.reserveCancel().ok) break;
      const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
        method: "POST", redirect: "error", signal: AbortSignal.any([signal, client.signal]),
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model, max_tokens: PROBE_OUTPUT, stream: name !== "json",
          messages: [{ role: "user", content: name === "cancel" ? CANCEL_PROMPT : ASK }] }),
      });
      status = statusClass(response.status);
      if (!response.ok) void response.body?.cancel().catch(() => undefined);
      else if (name === "cancel") {
        const first = await response.body?.getReader().read();
        client.abort();
        for (let attempt = 0; attempt < 100 && !cancelled() && !signal.aborted; attempt++) await sleep(50);
        passed = first?.done === false && cancelled();
      } else {
        const reply = await readBoundedBody(response.body, PROBE_BYTES, signal);
        const json = name === "json" ? parseObject(reply.text) : undefined;
        passed = reply.complete && (name === "json"
          ? json?.["model"] === model && json["type"] === "message"
          : reply.text.includes("event: message_stop\n") && !reply.text.includes("event: error\n"));
      }
    } catch { /* The fixed status and verdict are the only evidence. */ }
    finally { if (name === "cancel") client.abort(); }
    results.push({ name, status, ok: passed });
    if (!passed) break;
  }
  return results;
}

const RUN_ACTION = [process.execPath, "--import", import.meta.resolve("tsx"), join(REPO_ROOT, "src/cli.ts"),
  "run-action", "--client", "claude-code", "--"] as const;
const CLIENT_ENV = { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(CAPS.session.output), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
const shellWord = (word: string): string => /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
const liveCommand = (folder: string, configPath: string, models: readonly string[]): string => {
  const agents = Object.fromEntries(models.map((model, index) => [`gemini_${index + 1}`, {
    description: "Read one file and report one value.", model, tools: ["Read"],
    prompt: "Use Read once on package.json. Reply with the value of its name field only. Use no other tool.",
  }]));
  const command = [...RUN_ACTION, "claude", "--print", "--setting-sources", "", "--settings", '{"disableAllHooks":true}',
    "--disable-slash-commands", "--strict-mcp-config", "--no-session-persistence", "--tools", "Agent,Read",
    "--allowedTools", "Agent,Read(./package.json)", "--permission-mode", "dontAsk", "--model", "sonnet", "--effort", "low",
    "--output-format", "json", "--agents", JSON.stringify(agents),
    `Delegate once to each of these agents in order: ${Object.keys(agents).join(", ")}. List their answers. Do not read the file yourself.`];
  const env = { ...CLIENT_ENV, SUBSWITCH_CONFIG: configPath };
  return `(cd ${shellWord(folder)} && ${[...Object.entries(env).map(([name, value]) => `${name}=${shellWord(value)}`),
    ...command.map(shellWord)].join(" ")})`;
};

async function attachDry(site: Site, folder: string, models: readonly string[], signal: AbortSignal): Promise<boolean> {
  const result = await nativeProcess(process.execPath, [...RUN_ACTION.slice(1), process.execPath, "--import", RUN_ACTION[2],
    join(REPO_ROOT, "e2e/gates/gemini-live-fake-client.ts"), String(site.port), TEST_REPLY, ...models],
  { cwd: folder, env: site.env, timeoutMs: REQUEST_MS, signal, maxBytes: PROBE_BYTES });
  return result.failure === undefined && result.code === 0;
}

async function exercise(site: Site, scratch: string, out: Out, report: Evidence, ledger: Ledger): Promise<FailureCode | null> {
  // Detect cancellation on the product's signal, not on the caller's fetch alone.
  let cancelled = false;
  const setup = openProxy(site, ledger, report.models, () => { cancelled = true; });
  if (setup === undefined) return "setup_failed";
  const { proxy } = setup;
  const directory = actionsDirectory(site.home);
  let unpublish: (() => Promise<void>) | undefined;
  const finish = new AbortController();
  try {
    const inbound = watchInbound(proxy, ledger);
    const first = report.models[0]?.model;
    if (inbound === undefined || first === undefined) return "setup_failed";
    if (!(await listenServer(proxy, site.port, "127.0.0.1")).ok) return "listen_failed";
    const probeSignal = AbortSignal.any([ledger.signal, AbortSignal.timeout(PROBE_MS)]);
    report.probes = await runProbes(site.port, first, ledger, probeSignal, () => cancelled);
    if (report.probes.length !== ProbeName.options.length || report.probes.some((probe) => !probe.ok) || ledger.used.probe.load !== 1)
      return "probe_failed";
    if (site.mode === "live") await sleep(COOLDOWN_MS, undefined, { signal: ledger.signal });
    if (ledger.signal.aborted) return "interrupted";
    const folder = await prepareClientFolder(scratch, REPO_ROOT);
    if (!folder.ok) return folder.error;
    unpublish = await publishActionControl(site.port, setup.capability, directory).catch(() => undefined);
    if (unpublish === undefined) return "control_failed";
    setup.startSession();
    const session = AbortSignal.any([ledger.signal, finish.signal, AbortSignal.timeout(SESSION_MS)]);
    const end = inbound.wait(session);
    out(`Client folder: ${folder.value}`);
    const models = report.models.map((row) => row.model);
    if (site.mode === "live") {
      out(`  live:    ${liveCommand(folder.value, site.configPath, models)}`);
      out(`Run the live command in a second Terminal now. The check waits up to ${SESSION_MS / 60_000} min.`);
    } else if (!await attachDry(site, folder.value, models, session)) return "attach_failed";
    const outcome = await end;
    if (outcome === undefined) return "session_timeout";
    if (outcome !== "complete") return "action_not_completed";
    return report.models.every(modelPassed) ? null : "model_failed";
  } finally {
    finish.abort();
    if (unpublish !== undefined) {
      await unpublish().catch(() => { report.cleanupOk = false; });
      const removed = await lstat(actionControlPath(site.port, directory)).then(() => false,
        (error: NodeJS.ErrnoException) => error.code === "ENOENT");
      report.cleanupOk &&= removed;
    }
    proxy.closeAllConnections();
    await closeWithCompletion((done) => proxy.close(done), "node_server").catch(() => { report.cleanupOk = false; });
  }
}

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
export async function runCheck(args: GeminiArguments, out: Out): Promise<boolean> {
  const report: Evidence = { success: false, failure: null, caps: createLedger().used, probes: [], models: makeRows(args.models), cleanupOk: true };
  let evidence: string | undefined;
  let scratch: string | undefined;
  const ledger = createLedger();
  const interrupt = () => { ledger.refuse("interrupted"); };
  for (const signal of SIGNALS) process.on(signal, interrupt);
  try {
    if (await realpath(process.cwd()) !== await realpath(REPO_ROOT)) report.failure = "repo_root_required";
    else if (!await privateFolder(args.evidenceRoot)) report.failure = "evidence_root_invalid";
    else {
      evidence = join(args.evidenceRoot, `gemini-${args.mode}-${new Date().toISOString().replaceAll(/[:.]/g, "-")}`);
      await mkdir(evidence, { mode: 0o700 }).catch((error: unknown) => { evidence = undefined; throw error; });
      scratch = await mkdtemp(join(await realpath(tmpdir()), `subswitch-gemini-${args.mode}-`));
      const site = await openSite(args.mode, scratch);
      report.failure = site.ok ? await exercise(site.value, scratch, out, report, ledger) : site.error;
    }
  } catch { report.failure ??= "setup_failed"; }
  finally {
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true }).catch(() => { report.cleanupOk = false; });
    for (const signal of SIGNALS) process.off(signal, interrupt);
  }
  report.failure = ledger.failure ?? report.failure ?? (report.cleanupOk ? null : "cleanup_failed");
  report.caps = ledger.used;
  for (const row of report.models) row.pass = modelPassed(row);
  report.success = report.failure === null;
  if (evidence !== undefined) {
    const written = checkEvidence(report) && await writeFile(join(evidence, "report.json"), `${JSON.stringify(report, null, 2)}\n`,
      { mode: 0o600, flag: "wx" }).then(() => true, () => false);
    if (!written) { report.success = false; report.failure = "evidence_failed"; }
  }
  out(JSON.stringify({ success: report.success, failure: report.failure, evidence: evidence ?? null }));
  return report.success;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = (line: string) => process.stdout.write(`${line}\n`);
  process.exitCode = await main(process.argv.slice(2), {
    env: process.env, stdinIsTTY: process.stdin.isTTY === true, stdoutIsTTY: process.stdout.isTTY === true,
    ask: askLine, out, run: (args) => runCheck(args, out),
  });
}
