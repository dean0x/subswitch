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
import { DEFAULT_PORT, loadConfig, providerState, userConfigPath } from "../../src/config.js";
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
  OUTPUT_CODES, OutputCount, SESSION_REPLY_BYTES, STOP_CODES, cappedFetch, createLedger, emptyCounts, sessionOnlyTotal, type Ledger,
  type RequestBudget } from "./gemini-live-caps.js";
import { actionsDirectory, askLine, boundClaudeReply, checkToolResults, claudeClientEnv, claudePrintArgs, confirmLive, createReadFixture, dryConfigEnv,
  freePort, parseArguments, prepareClientFolder, privateFolder, type GateIO, type LiveArguments } from "./live-check-shared.js";
import { closeWithCompletion, nativeProcess } from "./native-process.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const COOLDOWN_MS = 75_000;
const MAX_CLAUDE_CALLS = 32;
const MAX_LOOPBACK_CALLS = 128;
const DEFAULT_MODELS = GEMINI_MODELS.filter((id) => id.startsWith("gemini-4-hydrogen-"));
const sessionCapsPhrase = (total: number): string =>
  `${CAPS.session.generate} calls, ${CAPS.session.output} output tokens with thinking per model; ` +
  `${total} Google requests, ${MAX_CLAUDE_CALLS} Claude requests, ${MAX_LOOPBACK_CALLS} loopback calls, ` +
  `${REQUEST_MS / 1000} s per request, ${SESSION_MS / 60_000} min session, 0 cancel runs, 0 agy runs`;
export const LIVE_PHRASE = `start the Gemini live check: ${CAPS.load} loadCodeAssist, 0 onboardUser, ` +
  `${CAPS.probe.generate} stream probe, ${CAPS.probe.output} probe output tokens, no probe tools, ${PROBE_MS / 1000} s, ${PROBE_BYTES / 1024 ** 2} MiB; ` +
  sessionCapsPhrase(CAPS.total);
const sessionOnlyPhrase = (modelCount: number): string =>
  `start the Gemini live check: session only: ${CAPS.load} loadCodeAssist, 0 onboardUser, 0 probe calls; ` +
  `${CAPS.session.generate} calls per model; ${sessionOnlyTotal(modelCount)} Google requests, ` +
  `${MAX_CLAUDE_CALLS} Claude requests, ${MAX_LOOPBACK_CALLS} loopback calls, ` +
  `${SESSION_REPLY_BYTES / 1024 ** 2} MiB and ${REQUEST_MS / 1000} s per reply, ` +
  `${SESSION_MS / 60_000} min session, 0 cancel runs, 0 agy runs`;
export const liveGate = (io: GateIO, phrase = LIVE_PHRASE) => confirmLive(io, phrase);

interface GeminiArguments extends LiveArguments {
  readonly models: readonly string[];
  readonly sessionOnly: boolean;
}
const ModelsSchema = z.array(ModelSchema).min(1).max(MAX_MODELS).refine((models) => new Set(models).size === models.length);

function parseGeminiArguments(args: readonly string[]): Result<GeminiArguments, "invalid_input" | "invalid_models"> {
  const sessionAt = args.indexOf("--session-only");
  const sessionOnly = sessionAt !== -1;
  if (sessionAt !== args.lastIndexOf("--session-only")) return err("invalid_input");
  const rest = args.filter((_, at) => at !== sessionAt);
  const index = rest.indexOf("--models");
  const list = index === -1 ? DEFAULT_MODELS : rest[index + 1]?.split(",", MAX_MODELS + 1);
  const models = ModelsSchema.safeParse(list);
  if (!models.success || index !== rest.lastIndexOf("--models") || (sessionOnly && index === -1)) return err("invalid_models");
  const common = parseArguments(index === -1 ? rest : rest.filter((_, at) => at !== index && at !== index + 1));
  if (common === undefined || (sessionOnly && common.mode !== "live")) return err("invalid_input");
  return ok({ ...common, models: models.data, sessionOnly });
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
    const gate = await liveGate(io, parsed.value.sessionOnly ? sessionOnlyPhrase(parsed.value.models.length) : LIVE_PHRASE);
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
  if (providerState(user.value.config.providers.gemini).kind !== "auto") return err("user_config_has_gemini_block");
  const active = load({ env, homeDir, cwd: REPO_ROOT, allowProjectPort: false });
  return active.ok ? ok({ port: active.value.config.port }) : err("user_config_invalid");
}

const FailureSchema = z.enum([...STOP_CODES, ...OUTPUT_CODES, "repo_root_required", "evidence_root_invalid", "user_config_invalid",
  "user_config_has_gemini_block", "setup_failed", "listen_failed", "probe_failed", "client_folder_failed", "control_failed",
  "attach_failed", "session_timeout", "action_not_completed", "model_failed", "cleanup_failed", "evidence_failed"]);
type FailureCode = z.infer<typeof FailureSchema>;
const StatusSchema = z.enum(["2xx", "3xx", "4xx", "5xx", "none"]);
type StatusClass = z.infer<typeof StatusSchema>;
const statusClass = (status: number): StatusClass => StatusSchema.safeParse(`${Math.floor(status / 100)}xx`).data ?? "none";
const ProbeSchema = z.strictObject({ name: z.literal("stream"), status: StatusSchema, ok: z.boolean() });
type Probe = z.infer<typeof ProbeSchema>;
const OutcomeSchema = z.enum(["passed", "attempted_failed", "check_failed"]);
const ModelSchemaRow = z.strictObject({ model: ModelSchema, dispatches: z.number().int().min(0).max(CAPS.session.generate),
  outputTokens: OutputCount, toolRoundTrip: z.boolean(), errorReplies: z.number().int().min(0).max(MAX_LOOPBACK_CALLS),
  statusClasses: z.array(StatusSchema).max(StatusSchema.options.length), pass: z.boolean(), outcome: OutcomeSchema });
type ModelRow = z.infer<typeof ModelSchemaRow>;
const EvidenceSchema = z.strictObject({
  success: z.boolean(), failure: FailureSchema.nullable(), caps: CountsSchema, probes: z.array(ProbeSchema).max(1),
  models: z.array(ModelSchemaRow).min(1).max(MAX_MODELS), cleanupOk: z.boolean(),
  group: z.strictObject({ outcome: OutcomeSchema, bootstrapDispatches: z.number().int().min(0).max(CAPS.load),
    session: z.enum(["not_started", "incomplete", "complete"]) }),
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
  model, dispatches: 0, outputTokens: 0, toolRoundTrip: false, errorReplies: 0, statusClasses: [], pass: false, outcome: "check_failed",
}));
const refuseReply = (res: Parameters<ProviderHandler["handleMessages"]>[1]): void =>
  respondJson(res, 400, toAnthropicErrorBody("invalid_request_error", "The live check refused this request."));

const TEST_REPLY = "test-data-reply";
const ASK = "Reply with the single word ready.";

/** Test data only. No live provider or Keychain I/O. */
type WrapDryFetch = (fallback: typeof fetch) => typeof fetch;

const fakeGeminiDeps = (wrap?: WrapDryFetch): ProviderDepsById["gemini"] => {
  const access = `test-data-access-${randomUUID()}`;
  const project = "test-data-project";
  const record = { token: { access_token: access, refresh_token: `test-data-refresh-${randomUUID()}`, expiry: "2099-01-01T00:00:00Z" } };
  const fakeFetch: typeof fetch = async (input, init) => {
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${access}`) return new Response(null, { status: 401 });
    if (input === BOOTSTRAP_URL) return Response.json({ cloudaicompanionProject: project });
    if (input !== GENERATE_URL || typeof init?.body !== "string") return new Response(null, { status: 404 });
    const raw = init.body;
    const body = parseObject(raw);
    if (body?.["project"] !== project) return new Response(null, { status: 400 });
    const part = raw.includes('"tools":') && !raw.includes('"functionResponse":')
      ? { functionCall: { id: "test-data-call", name: "Read", args: { file_path: "package.json" } }, thoughtSignature: "test-data-signature" }
      : { text: TEST_REPLY };
    const frame = `data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [part] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, thoughtsTokenCount: 1, totalTokenCount: 4 } } })}\n\n`;
    return new Response(frame, { headers: { "content-type": "text/event-stream" } });
  };
  return {
    reader: {
      probe: async () => ok({ modifiedAtMs: 0 }),
      readSecret: async () => ok(`go-keyring-base64:${Buffer.from(JSON.stringify(record)).toString("base64")}`),
    },
    fetch: wrap?.(fakeFetch) ?? fakeFetch,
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

async function openSite(mode: Site["mode"], scratch: string, wrapDryFetch?: WrapDryFetch): Promise<Result<Site, FailureCode>> {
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
  return ok({ home, port, configPath, mode, env, gemini: fakeGeminiDeps(wrapDryFetch) });
}

const refusalHandler: ProviderHandler = {
  async handleMessages(_req, res) { refuseReply(res); return undefined; },
  handleCountTokens(_req, res) { refuseReply(res); },
};
const CLAUDE_PATHS = new Set(["/v1/messages", "/v1/messages/count_tokens"]);

export function cappedClaude(inner: AnthropicForwarder, mode: Site["mode"], ledger: Ledger, session: () => boolean,
  timeoutMs = REQUEST_MS): AnthropicForwarder {
  let calls = 0;
  const forward: AnthropicForwarder = (req, res, body) => {
    const path = (req.url ?? "").split("?")[0] ?? "";
    if (mode !== "live" || !session() || req.method !== "POST" || !CLAUDE_PATHS.has(path) ||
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
    boundClaudeReply(res, ledger.signal, ledger.refuse, SESSION_REPLY_BYTES, timeoutMs);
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
type Scope = RequestBudget & { geminiError: boolean; unauthorized: boolean };
function openProxy(site: Site, ledger: Ledger, rows: ModelRow[], readOutput: string) {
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
      gemini: { reader: site.gemini.reader, fetch: cappedFetch(ledger, () => budget.getStore(), site.gemini.fetch) },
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
    async handleMessages(req, res, raw, parsed, model, options) {
      const body = isPlainObject(parsed) ? parsed : {};
      const requested = OutputCount.safeParse(body["max_tokens"]);
      const row = rows.find((item) => item.model === model);
      if (!requested.success || requested.data === 0 || row === undefined || (phase === "probe" && row !== rows[0])) {
        ledger.refuse("broken_cap");
        refuseReply(res);
        return;
      }
      const inSession = phase === "session";
      const results = checkToolResults(body, inSession ? readOutput : undefined);
      if (!results.ok) {
        ledger.refuse(results.error);
        refuseReply(res);
        return;
      }
      const scope: Scope = { phase, model, tools: body["tools"] !== undefined || body["tool_choice"] !== undefined,
        deadline: Math.min(end, performance.now() + REQUEST_MS), geminiError: false, unauthorized: false,
        onGenerate() {
          if (inSession) {
            row.dispatches++;
            row.toolRoundTrip ||= results.value;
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
      return budget.run(scope, () => handler.handleMessages(req, res, raw, parsed, model, options));
    },
  };
  const proxy = createProxyServer({ ...deps.value, providers: {
    codex: refusalHandler, together: refusalHandler, kimi: refusalHandler, gemini, cursor: refusalHandler, zai: refusalHandler,
  }, forwardAnthropic: cappedClaude(deps.value.forwardAnthropic, site.mode, ledger, () => phase === "session") });
  return { proxy, capability: routing.actions.capability,
    startSession() { phase = "session"; end = performance.now() + SESSION_MS; } };
}

const ACTION_CREATE = "/__subswitch/actions";
const ACTION_END = /^\/__subswitch\/actions\/[a-f0-9-]{36}\/(complete|cancel)$/;
const ACTION_INGRESS = /^\/__subswitch\/action\/[a-f0-9-]{36}\/ingress\/v1\/messages(?:\/count_tokens)?$/;
type ActionEnd = "complete" | "cancel";

export function watchInbound(server: Server, ledger: Ledger) {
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

async function runProbe(port: number, model: string, signal: AbortSignal): Promise<Probe> {
  let status: StatusClass = "none";
  let passed = false;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST", redirect: "error", signal,
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model, max_tokens: CAPS.probe.output, stream: true,
        messages: [{ role: "user", content: ASK }] }),
    });
    status = statusClass(response.status);
    if (!response.ok) void response.body?.cancel().catch(() => undefined);
    else {
      const reply = await readBoundedBody(response.body, PROBE_BYTES, signal);
      passed = reply.complete && reply.text.includes("event: message_stop\n") && !reply.text.includes("event: error\n");
    }
  } catch { /* The fixed status and verdict are the only evidence. */ }
  return { name: "stream", status, ok: passed };
}

const RUN_ACTION = [process.execPath, "--import", import.meta.resolve("tsx"), join(REPO_ROOT, "src/cli.ts"),
  "run-action", "--client", "claude-code", "--"] as const;
const CLIENT_ENV = claudeClientEnv(CAPS.session.output);
const shellWord = (word: string): string => /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
const liveCommand = (folder: string, configPath: string, models: readonly string[]): string => {
  const agents = Object.fromEntries(models.map((model, index) => [`gemini_${index + 1}`, {
    description: "Read one file and report one value.", model, tools: ["Read"],
    prompt: "Use Read once on package.json. Reply with the value of its name field only. Use no other tool.",
  }]));
  const command = [...RUN_ACTION, "claude",
    ...claudePrintArgs({ tools: "Agent,Read", allowedTools: "Agent,Read(./package.json)", model: "sonnet" }), "--agents", JSON.stringify(agents),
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
  const fixture = createReadFixture();
  const folder = await prepareClientFolder(scratch, REPO_ROOT, fixture.packageJson);
  if (!folder.ok) return folder.error;
  const setup = openProxy(site, ledger, report.models, fixture.readOutput);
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
    if (!ledger.sessionOnly) {
      const probeSignal = AbortSignal.any([ledger.signal, AbortSignal.timeout(PROBE_MS)]);
      const probe = await runProbe(site.port, first, probeSignal);
      report.probes = [probe];
      if (!probe.ok || ledger.used.probe.load !== CAPS.load) return "probe_failed";
      if (site.mode === "live") await sleep(COOLDOWN_MS, undefined, { signal: ledger.signal });
    }
    if (ledger.signal.aborted) return "interrupted";
    unpublish = await publishActionControl(site.port, setup.capability, directory).catch(() => undefined);
    if (unpublish === undefined) return "control_failed";
    setup.startSession();
    report.group.session = "incomplete";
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
    report.group.session = "complete";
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
export async function runCheck(args: GeminiArguments, out: Out, wrapDryFetch?: WrapDryFetch): Promise<boolean> {
  const ledger = createLedger(emptyCounts(), args.sessionOnly ? args.models.length : undefined);
  const report: Evidence = { success: false, failure: null, caps: ledger.used, probes: [], models: makeRows(args.models), cleanupOk: true,
    group: { outcome: "check_failed", bootstrapDispatches: 0, session: "not_started" } };
  let evidence: string | undefined;
  let scratch: string | undefined;
  const interrupt = () => { ledger.refuse("interrupted"); };
  for (const signal of SIGNALS) process.on(signal, interrupt);
  try {
    if (await realpath(process.cwd()) !== await realpath(REPO_ROOT)) report.failure = "repo_root_required";
    else if (!await privateFolder(args.evidenceRoot)) report.failure = "evidence_root_invalid";
    else {
      evidence = join(args.evidenceRoot, `gemini-${args.mode}-${new Date().toISOString().replaceAll(/[:.]/g, "-")}`);
      await mkdir(evidence, { mode: 0o700 }).catch((error: unknown) => { evidence = undefined; throw error; });
      scratch = await mkdtemp(join(await realpath(tmpdir()), `subswitch-gemini-${args.mode}-`));
      const site = await openSite(args.mode, scratch, wrapDryFetch);
      report.failure = site.ok ? await exercise(site.value, scratch, out, report, ledger) : site.error;
    }
  } catch { report.failure ??= "setup_failed"; }
  finally {
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true }).catch(() => { report.cleanupOk = false; });
    for (const signal of SIGNALS) process.off(signal, interrupt);
  }
  report.failure = ledger.failure ?? ledger.outputFailure ?? report.failure ?? (report.cleanupOk ? null : "cleanup_failed");
  report.caps = ledger.used;
  report.success = report.failure === null;
  const failedOutcome = report.caps.total > 0 ? "attempted_failed" : "check_failed";
  report.group.outcome = report.success ? "passed" : failedOutcome;
  report.group.bootstrapDispatches = report.caps.probe.load + (report.caps.sessionLoad ?? 0);
  for (const row of report.models) {
    row.outputTokens = report.caps.session[row.model]?.output ?? 0;
    row.pass = modelPassed(row);
    row.outcome = row.pass ? "passed" : failedOutcome;
  }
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
