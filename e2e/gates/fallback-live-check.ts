import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { DEFAULT_PORT, loadConfig } from "../../src/config.js";
import { conversationKey, fallbackView } from "../../src/fallback-plan.js";
import { noopLogger, type Logger } from "../../src/logger.js";
import { respondJson } from "../../src/provider-transport.js";
import { createRawHttpForwarder, filterRawHeaders } from "../../src/raw-http-passthrough.js";
import { buildDeps, createProxyServer, listenServer } from "../../src/server.js";
import { probeHeaders } from "./credentials.js";
import { captureLimit } from "./fallback-limit-capture.js";
import { limitInjector, upstreamBudget, UPSTREAM_CAP, type SyntheticStatus } from "./fallback-limit-injector.js";
import { AGENT_NAME, clientArgs, clientEnv, namedAgents, NAMED_SOURCE, HAIKU } from "./fallback-client.js";
import { anthropicStub, askLine, close, confirmLive, freePort, objectFromJson, ownText, parseArguments, prepareClientFolder,
  privateFolder, readRequestBody, turnsOf, userTextWithinLimit, type GateIO, type LiveArguments } from "./live-check-shared.js";
import { nativeProcess } from "./native-process.js";

const FILE = fileURLToPath(import.meta.url);
const REPO = dirname(dirname(dirname(FILE)));
const HOST = "127.0.0.1";
const SOURCE = "claude-opus-5-5";
const TARGET = "gpt-6.2-sol";
const FALLBACK = `codex:${TARGET}`;
const CODEX_BASE = "https://chatgpt.com/backend-api/codex";
const CODEX_ROUTE = `codex:messages:${TARGET}`;
const ANTHROPIC_BASE = "https://api.anthropic.com";
const MAX_BODY = 128 * 1024;
const CHILD_MS = 90_000;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const PRIVATE_HEADER = "x-fallback-probe";
const PRIVATE_HEADERS = new Set([PRIVATE_HEADER]);
const PROBE_AUTH_HEADERS = new Set([PRIVATE_HEADER, "authorization"]);
const loopback = (port: number) => `http://${HOST}:${port}`;

type Output = (line: string) => void;
const CASES = ["limit", "named", "triggers"] as const;
const Case = z.enum([...CASES, "all"]);
type CaseName = typeof CASES[number];
type FallbackArguments = LiveArguments & { readonly case: z.infer<typeof Case> };
const caseList = (name: FallbackArguments["case"]): readonly CaseName[] => name === "all" ? CASES : [name];

function parseFallbackArguments(args: readonly string[]): FallbackArguments | undefined {
  if (args.length > 5) return undefined;
  const at = args.indexOf("--case");
  const choice = Case.safeParse(at < 0 ? "limit" : args[at + 1]);
  if (!choice.success) return undefined;
  const shared = at < 0 ? args : args.filter((_, index) => index !== at && index !== at + 1);
  const parsed = parseArguments(args.length === 1 && args[0] === "--live"
    ? [...args, "--evidence-root", join(REPO, "e2e/gates")] : shared);
  return parsed === undefined ? undefined : { ...parsed, case: choice.data };
}

interface IO extends GateIO { out: Output; run(args: FallbackArguments): Promise<boolean> }
export async function main(args: readonly string[], io: IO): Promise<number> {
  const parsed = parseFallbackArguments(args);
  if (parsed === undefined) {
    io.out("Use --live or --dry-run --evidence-root <absolute directory> [--case limit|named|triggers|all].");
    return 2;
  }
  if (parsed.mode === "live") {
    const cap = caseList(parsed.case).length * UPSTREAM_CAP;
    const gate = await confirmLive(io, `start the fallback live check: ${parsed.case}, ${cap} upstream requests, no retries or refresh`);
    if (!gate.ok) { io.out(`Live check refused: ${gate.error}.`); return 2; }
  }
  return await io.run(parsed) ? 0 : 1;
}

interface ClientFolder {
  readonly path: string;
  readonly packagePath: string;
  readonly firstLine: string;
  readonly prompts: readonly [string, string, string];
}
const Block = z.looseObject({ type: z.string(), text: z.string().optional() });
const Content = z.union([z.string(), z.array(Block).max(32)]);
const Request = z.object({ model: z.string(), max_tokens: z.number().int().min(1).max(1024),
  messages: z.array(z.object({ role: z.enum(["user", "assistant", "system"]), content: Content })).min(1).max(16) });
const ReadInput = z.strictObject({ file_path: z.string(), offset: z.literal(1).optional(), limit: z.literal(1) });
const asBlocks = (value: z.infer<typeof Content>): readonly z.infer<typeof Block>[] =>
  typeof value === "string" ? [{ type: "text", text: value }] : value;

function readResult(value: unknown, firstLine: string): boolean {
  const parsed = Content.safeParse(value);
  if (!parsed.success) return false;
  const [part, extra] = asBlocks(parsed.data);
  if (extra !== undefined || part?.type !== "text" || part.text === undefined || part.text.length > 256) return false;
  const line = part.text.replace(/\r?\n$/, "");
  return [firstLine, `1\t${firstLine}`, `     1\t${firstLine}`, `1→${firstLine}`, `     1→${firstLine}`].includes(line);
}

/** Admit only the probe transcript. No other tool or user content can leave the loopback front end. */
function probeKey(value: unknown, step: number, folder: ClientFolder, plan: CasePlan): string | undefined {
  const parsed = Request.safeParse(value);
  if (!parsed.success || parsed.data.model !== plan.source) return undefined;
  const messages = turnsOf(parsed.data.messages);
  if (messages === undefined || !userTextWithinLimit(messages)) return undefined;
  const prompts: string[] = [];
  let call: string | undefined;
  let result = false;
  for (const message of messages) {
    for (const part of asBlocks(message.content)) {
      if (message.role === "assistant" && part.type === "tool_use") {
        const input = ReadInput.safeParse(part["input"]);
        if (call !== undefined || prompts.length !== 1 || part["name"] !== "Read" || typeof part["id"] !== "string" ||
            !input.success || input.data.file_path !== folder.packagePath) return undefined;
        call = part["id"];
      } else if (message.role === "user" && part.type === "tool_result") {
        if (result || call === undefined || call !== part["tool_use_id"] || prompts.length !== 1 ||
            (part["is_error"] ?? false) !== false || !readResult(part["content"], folder.firstLine)) return undefined;
        result = true;
      } else if (message.role === "user") {
        const text = part.type === "text" && part.text !== undefined ? ownText(part.text) : undefined;
        if (text === undefined) return undefined;
        if (text !== "") prompts.push(text);
      } else if (part.type !== "text" && !(message.role === "assistant" &&
        (part.type === "thinking" || part.type === "redacted_thinking"))) return undefined;
    }
  }
  const freshTextTurn = plan.name === "triggers" && step === 2;
  if (result !== (step > 0 && !freshTextTurn) || (call !== undefined) !== result || messages.at(-1)?.role !== "user" ||
      prompts.length !== (freshTextTurn ? 1 : Math.max(1, step)) ||
      prompts.some((text, i) => text !== folder.prompts[freshTextTurn ? 1 : i])) return undefined;
  return conversationKey(fallbackView(value), plan.source);
}

type Reason = NonNullable<NonNullable<Parameters<Logger["log"]>[2]>["fallbackReason"]>;
type Leg = Parameters<ReturnType<typeof upstreamBudget>>[0];
interface Step { readonly leg: Leg; readonly attempt: number; readonly reasons?: readonly Reason[] }
interface CasePlan {
  readonly name: CaseName;
  readonly source: string;
  readonly claudeModel?: string;
  readonly steps: readonly Step[];
  readonly status: SyntheticStatus | readonly (SyntheticStatus | undefined)[];
}
const limitSteps = [
  { leg: "codex", attempt: 2, reasons: ["limit"] }, { leg: "codex", attempt: 1 },
  { leg: "anthropic", attempt: 1, reasons: ["probe", "returned"] }, { leg: "anthropic", attempt: 1 },
] as const satisfies readonly Step[];
const plans: Readonly<Record<CaseName, CasePlan>> = {
  limit: { name: "limit", source: SOURCE, steps: limitSteps, status: 429 },
  named: { name: "named", source: NAMED_SOURCE, claudeModel: HAIKU, steps: limitSteps, status: 429 },
  triggers: { name: "triggers", source: SOURCE, status: [529, undefined, 500], steps: [
    { leg: "codex", attempt: 2, reasons: ["overload"] }, { leg: "anthropic", attempt: 1 },
    { leg: "codex", attempt: 2, reasons: ["server_error"] },
  ] },
};

type RouteRow = { readonly route: string; readonly model: string; readonly status: number; readonly attemptOrder: number; readonly fallbackTo?: string };
interface CaseFacts {
  readonly rows: RouteRow[];
  readonly fallbackReasons: Reason[];
  claudeModel?: string;
  anthropicToolTurn?: number;
  toolTurnIsError?: boolean;
}
type CaseRecord = CaseFacts & { readonly name: CaseName; readonly result: "pass" | "fail" };
type TraceSource = "gate" | "codex" | "injector" | "fallback_event" | "complete_event";
const MAX_TRACE = 40;
const FAKE_NOTE = /^fake-client (status=[0-9]{3}|error=[A-Za-z]{1,40})$/;
export class Transcript {
  refused = false;
  readonly rows: RouteRow[];
  private readonly reasons: Reason[];
  private reasonIndex = 0;
  private key: string | undefined;
  private step = -1;
  private dispatched = false;

  constructor(private readonly folder: ClientFolder, private readonly plan = plans.limit,
    evidence?: Pick<CaseFacts, "rows" | "fallbackReasons">) {
    this.rows = evidence?.rows ?? [];
    this.reasons = evidence?.fallbackReasons ?? [];
  }

  complete(): boolean {
    return !this.refused && this.rows.length === this.plan.steps.length && this.reasonsComplete();
  }

  private reasonsComplete(): boolean {
    return this.reasonIndex === (this.plan.steps[this.step]?.reasons?.length ?? 0);
  }

  accept(body: Buffer): boolean {
    if (this.refused || this.step >= this.plan.steps.length - 1 || this.rows.length !== this.step + 1 || !this.reasonsComplete()) {
      this.note("request_out_of_order");
      return false;
    }
    const key = probeKey(objectFromJson(body.toString(), MAX_BODY), this.step + 1, this.folder, this.plan);
    const freshTextTurn = this.plan.name === "triggers" && this.step === 1;
    if (key === undefined || (this.key !== undefined && (key === this.key) === freshTextTurn)) { this.note("body_refused"); return false; }
    this.key = key;
    this.step += 1;
    this.reasonIndex = 0;
    this.dispatched = false;
    return true;
  }

  admit = (leg: Leg): boolean => {
    if (this.refused || this.dispatched || leg !== this.plan.steps[this.step]?.leg) { this.note(`admit_refused:${leg}`); return false; }
    this.dispatched = true;
    return true;
  };

  refuse = (source: TraceSource): void => {
    if (!this.refused) this.note(`refused:${source}`);
    this.refused = true;
  };

  /** A bounded failure trace. It holds only fixed names, catalog routes and numbers: no paths, prompts or credentials. */
  trace(): string {
    return [...this.notes, ...(this.dropped > 0 ? [`dropped=${this.dropped}`] : [])].join(" ") || "none";
  }

  private readonly notes: string[] = [];
  private dropped = 0;
  private note(entry: string): void {
    if (this.notes.length < MAX_TRACE) this.notes.push(`step${this.step}:${entry}`);
    else this.dropped += 1;
  }

  readonly logger: Logger = { log: (_level, event, fields) => {
    // Health polls are not part of the probe turns.
    if (event !== "request_complete" || fields?.path === "/v1/messages") {
      const values = [fields?.route, fields?.status, fields?.attemptOrder, fields?.fallbackReason].filter(value => value !== undefined);
      this.note([event, ...values].join(","));
    }
    const step = this.plan.steps[this.step];
    if (event === "model_fallback") {
      const expected = step?.reasons?.[this.reasonIndex];
      if (expected === undefined || fields?.fallbackReason !== expected || fields.route !== "anthropic") { this.refuse("fallback_event"); return; }
      this.reasons.push(expected);
      this.reasonIndex += 1;
    }
    if (event !== "request_complete" || fields?.path !== "/v1/messages") return;
    const expectedRoute = step?.leg === "codex" ? CODEX_ROUTE : "anthropic";
    const fallbackTo = step?.leg === "codex" ? FALLBACK : undefined;
    const validStatus = fields.status === 200 || (this.plan.name === "triggers" && this.step === 1 && fields.status === 400);
    if (step === undefined || !this.dispatched || this.rows.length !== this.step || !validStatus || fields.route !== expectedRoute ||
        fields.model !== this.plan.source || fields.attemptOrder !== step.attempt || fields.fallbackTo !== fallbackTo) {
      this.refuse("complete_event");
      return;
    }
    this.rows.push({ route: expectedRoute, model: fields.model, status: fields.status, attemptOrder: fields.attemptOrder,
      ...(fallbackTo === undefined ? {} : { fallbackTo }) });
  } };
}

type Take = ReturnType<typeof upstreamBudget>;
function codexTransport(send: typeof fetch, transcript: Transcript, take: Take, signal: AbortSignal): typeof fetch {
  return async (url, init) => {
    if (url !== `${CODEX_BASE}/responses` || init?.method !== "POST" || signal.aborted || init.signal?.aborted ||
        !transcript.admit("codex") || !take("codex")) {
      transcript.refuse("codex");
      return new Response(null, { status: 502 });
    }
    const response = await send(url, { ...init, redirect: "error", signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal })
      .catch(() => undefined);
    if (response?.ok) return response;
    transcript.refuse("codex");
    await response?.body?.cancel().catch(() => undefined);
    // Keep 401 out of the provider's refresh path.
    return new Response(null, { status: 502 });
  };
}

const forwarder = (baseUrl: string) => createRawHttpForwarder({ baseUrl, connectTimeoutMs: 5000, maxUpstreamSockets: 1,
  logger: noopLogger, events: { timeout: "probe_timeout", error: "probe_error" }, errorBody: () => "{}", logPath: () => "/v1/messages" });

function protectRelay(server: Server, proof: string): boolean {
  const [request, policy, extra] = server.listeners("request");
  if (request === undefined || policy === undefined || extra !== undefined) return false;
  server.removeAllListeners("request");
  server.removeAllListeners("upgrade");
  server.on("request", (req, res) => {
    if (req.headers[PRIVATE_HEADER] !== proof) { res.writeHead(400, { connection: "close" }).end(); return; }
    request.call(server, req, res);
    policy.call(server, req, res);
  });
  return true;
}

export function clientGate(forward: ReturnType<typeof forwarder>, authorization: string, proof: string, transcript: Transcript,
  signal: AbortSignal) {
  const server = createServer({ requestTimeout: 10_000, maxHeaderSize: 16 * 1024 }, (req, res) => {
    const reject = () => { transcript.refuse("gate"); if (!res.destroyed) res.writeHead(400, { connection: "close" }).end(); };
    if (signal.aborted || req.method !== "POST" || req.headers.authorization !== authorization || req.headers["x-api-key"] !== undefined) {
      reject();
      return;
    }
    const path = req.url?.split("?", 1)[0];
    if (path === "/v1/messages/count_tokens") { respondJson(res, 200, '{"input_tokens":1}'); return; }
    if (path !== "/v1/messages") { reject(); return; }
    void readRequestBody(req, MAX_BODY).then(bytes => {
      if (bytes === undefined || signal.aborted || res.destroyed || !transcript.accept(bytes)) { reject(); return; }
      forward(req, res, { kind: "complete", bytes }, undefined,
        [...filterRawHeaders(req.rawHeaders, PRIVATE_HEADERS), PRIVATE_HEADER, proof]);
    }).catch(reject);
  });
  server.once("close", () => forward.close?.());
  return server;
}

const Health = z.object({ modelRedirects: z.array(z.object({ source: z.string(), claudeModel: z.string().optional(),
  state: z.enum(["ready", "retry", "cooldown", "probing"]) })).length(1) });
async function readHealth(port: number, proof: string, signal: AbortSignal, plan: CasePlan) {
  const response = await fetch(`${loopback(port)}/__subswitch/health`, {
    headers: { [PRIVATE_HEADER]: proof }, signal, redirect: "error",
  });
  if (!response.ok) return undefined;
  const rule = Health.safeParse(await response.json()).data?.modelRedirects[0];
  return rule?.source === plan.source && rule.claudeModel === plan.claudeModel ? rule : undefined;
}

async function waitForRetry(port: number, proof: string, signal: AbortSignal, plan: CasePlan): Promise<boolean> {
  const wait = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
  for (let poll = 0; poll < 360 && !wait.aborted; poll += 1) {
    const state = (await readHealth(port, proof, wait, plan))?.state;
    if (state === "retry") return true;
    if (state !== "cooldown") return false;
    await delay(250, undefined, { signal: wait });
  }
  return false;
}

function launch(folder: ClientFolder, home: string, port: number, token: string, session: string, mode: LiveArguments["mode"],
  turn: number, signal: AbortSignal, plan: CasePlan) {
  const opts = { cwd: folder.path, env: clientEnv(home, port, token), timeoutMs: CHILD_MS, signal };
  const prompt = folder.prompts[turn] ?? "";
  const fresh = turn === 0 || plan.name === "triggers";
  if (mode === "dry-run") return nativeProcess(process.execPath, ["--import", import.meta.resolve("tsx"), FILE,
    "--fake-client", String(port), String(turn), prompt, plan.name], opts);
  const model = plan.name === "named" ? ["--agents", namedAgents, "--agent", AGENT_NAME] : ["--model", plan.source];
  return nativeProcess("claude", [...clientArgs("Read", "Read(./package.json)", model),
    fresh ? "--session-id" : "--resume", fresh && turn > 0 ? randomUUID() : session, "--max-turns", "2", "--", prompt], opts);
}

async function checkTurns(folder: ClientFolder, home: string, port: number, relayPort: number, token: string,
  mode: LiveArguments["mode"], transcript: Transcript, proof: string, signal: AbortSignal, out: Output,
  plan: CasePlan, facts: CaseFacts): Promise<boolean> {
  const session = randomUUID();
  const triggers = plan.name === "triggers";
  for (let turn = 0; turn < (triggers ? 2 : folder.prompts.length); turn += 1) {
    if (signal.aborted) return false;
    if (turn === 1 && !triggers && !await waitForRetry(relayPort, proof, signal, plan)) {
      out("The primary did not enter retry state."); return false;
    }
    const child = await launch(folder, home, port, token, session, mode, turn, signal, plan);
    const result = objectFromJson(child.stdout);
    let expectedError = false;
    if (triggers && turn === 0) {
      const status = transcript.rows[1]?.status;
      if (status !== undefined) facts.anthropicToolTurn = status;
      if (typeof result?.["is_error"] === "boolean") facts.toolTurnIsError = result["is_error"];
      expectedError = status === 400;
    }
    const validExit = child.code === 0 || (expectedError && child.code === 1);
    if (!validExit || child.failure !== undefined || child.signal !== null || result?.["is_error"] !== expectedError ||
        transcript.refused || transcript.rows.length !== turn + 2) {
      // Only the dry child writes these fixed lines. A native child's stderr stays unread.
      const notes = mode === "dry-run" ? child.stderr.split("\n").filter(line => FAKE_NOTE.test(line)).slice(0, 8) : [];
      out(`Turn ${turn + 1} did not pass: exit=${child.code ?? "none"} signal=${child.signal ?? "none"} ` +
        `failure=${child.failure ?? "none"} is_error=${String(result?.["is_error"] ?? "none")} refused=${transcript.refused} ` +
        `rows=${transcript.rows.length} child=${notes.join(",") || "none"}.`);
      return false;
    }
  }
  return transcript.complete();
}

async function exercise(args: LiveArguments, scratch: string, plan: CasePlan, facts: CaseFacts, signal: AbortSignal,
  out: Output, dryAnthropic?: RequestListener): Promise<boolean> {
  const stop = (stage: string): false => { out(`Setup stopped at ${stage}.`); return false; };
  const path = await prepareClientFolder(scratch, REPO);
  if (!path.ok) return stop("folder");
  const packagePath = join(path.value, "package.json");
  const firstLine = (await readFile(packagePath, "utf8")).split("\n", 1)[0];
  if (firstLine === undefined || firstLine.length > 128) return stop("folder");
  const nonce = randomUUID();
  const folder: ClientFolder = { path: path.value, packagePath, firstLine, prompts: [
    `Check ${nonce}. Use Read once on ./package.json with offset 1 and limit 1. Then reply with OK.`,
    `Check ${nonce}. Reply with RETURN. Do not use tools.`,
    `Check ${nonce}. Reply with SECOND. Do not use tools.`,
  ] };
  const home = join(scratch, "home");
  await mkdir(join(home, "tmp"), { recursive: true, mode: 0o700 });
  const live = args.mode === "live";
  const authFile = live ? join(process.env["CODEX_HOME"] ?? join(homedir(), ".codex"), "auth.json") : join(scratch, "fabricated.json");
  const access = randomUUID();
  if (!live) await writeFile(authFile, JSON.stringify({ tokens: { access_token: access, account_id: "dry-run", refresh_token: randomUUID() } }),
    { mode: 0o600, flag: "wx" });
  if (!(await lstat(authFile)).isFile()) return stop("auth_file");
  const token = `sk-ant-oat01-${randomUUID()}`;
  const authorization = `Bearer ${token}`;
  const upstreamAuth = live ? (await probeHeaders({ provider: "claude", auth: "subscription" }))["authorization"] : undefined;
  if (live && (upstreamAuth === undefined || !/^Bearer [a-zA-Z0-9._-]{1,4096}$/.test(upstreamAuth))) return stop("upstream_auth");

  const transcript = new Transcript(folder, plan, facts);
  const take = upstreamBudget();
  const proof = randomUUID();
  const injectorPort = await freePort();
  const port = await freePort();
  const relayPort = await freePort();
  if (new Set([injectorPort, relayPort, port, DEFAULT_PORT]).size !== 4) return stop("ports");
  const configPath = join(scratch, "relay.json");
  await writeFile(configPath, JSON.stringify({ port: relayPort, anthropic: { baseUrl: loopback(injectorPort) },
    codexIngress: { enabled: false }, limits: { maxBufferedBodyBytes: MAX_BODY }, providers: { codex: { authFile, baseUrl: CODEX_BASE } },
    modelRedirects: { [plan.source]: { primary: "anthropic", fallbacks: [{ target: FALLBACK }],
      ...(plan.claudeModel === undefined ? {} : { claudeModel: plan.claudeModel }),
      ...(plan.name === "triggers" ? { triggers: ["limit", "overload", "server_error"] } : {}),
    } },
  }), { mode: 0o600, flag: "wx" });
  const config = loadConfig({ env: {}, configPath, globalConfigPath: false });
  if (!config.ok) return stop("config");
  const deps = buildDeps(config.value.config, transcript.logger, { providerDeps: { codex: {
    fetch: codexTransport(live ? fetch : fakeCodex(access, folder), transcript, take, signal),
  } } });
  if (!deps.ok) return stop("deps");
  const relay = createProxyServer(deps.value);
  const gate = clientGate(forwarder(loopback(relayPort)), authorization, proof, transcript, signal);
  const upstream = live ? forwarder(ANTHROPIC_BASE) : undefined;
  const dryForward = dryAnthropic ?? anthropicStub(() => {}, "Dry reply", "Messages only");
  const injector = limitInjector({ status: plan.status, retryAfter: live ? 25 : 1, signal, take,
    admit: transcript.admit, refuse: () => transcript.refuse("injector"),
    ...(plan.claudeModel === undefined ? {} : { rewrite: { model: plan.claudeModel, maxBytes: MAX_BODY } }),
    authorized: req => req.headers.authorization === authorization && req.headers[PRIVATE_HEADER] === proof,
    forward: upstream === undefined || upstreamAuth === undefined ? (req, res) => dryForward(req, res)
      : (req, res, bytes) => upstream(req, res, bytes === undefined ? undefined : { kind: "complete", bytes }, undefined,
        [...filterRawHeaders(req.rawHeaders, PROBE_AUTH_HEADERS), "authorization", upstreamAuth]),
  });
  try {
    if (!protectRelay(relay, proof)) return stop("relay_guard");
    for (const [name, server, listenPort] of [["injector", injector, injectorPort], ["relay", relay, relayPort], ["gate", gate, port]] as const) {
      if (signal.aborted || !(await listenServer(server, listenPort, HOST)).ok) return stop(`listen_${name}`);
    }
  if (plan.claudeModel !== undefined) {
    const rule = await readHealth(relayPort, proof, AbortSignal.any([signal, AbortSignal.timeout(5000)]), plan);
    if (rule?.claudeModel !== plan.claudeModel) return stop("health");
    facts.claudeModel = rule.claudeModel;
  }
  const passed = await checkTurns(folder, home, port, relayPort, token, args.mode, transcript, proof, signal, out, plan, facts);
  if (!passed) out(`Trace: ${transcript.trace()}.`);
  return passed;
} finally {
    await close(gate);
    await close(relay);
    await close(injector);
    upstream?.close();
  }
}

async function runCase(args: LiveArguments, plan: CasePlan, signal: AbortSignal, out: Output,
  dryAnthropic?: RequestListener): Promise<CaseRecord> {
  const facts: CaseFacts = { rows: [], fallbackReasons: [] };
  let scratch: string | undefined;
  let success = false;
  try {
    scratch = await mkdtemp(join(await realpath(tmpdir()), "subswitch-fallback-probe-"));
    success = await exercise(args, scratch, plan, facts, signal, out, dryAnthropic);
  } catch {
    out("The fallback check could not finish.");
  } finally {
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true }).catch(() => { success = false; });
  }
  return { name: plan.name, result: success && !signal.aborted ? "pass" : "fail", ...facts };
}

export async function runCheck(args: FallbackArguments, out: Output, dryAnthropic?: RequestListener): Promise<boolean> {
  if (!await privateFolder(args.evidenceRoot)) { out("Use a private evidence directory."); return false; }
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  for (const signal of SIGNALS) process.on(signal, interrupt);
  const cases: CaseRecord[] = [];
  try {
    for (const name of caseList(args.case)) {
      if (stop.signal.aborted) break;
      const entry = await runCase(args, plans[name], stop.signal, out, dryAnthropic);
      cases.push(entry);
      const rows = entry.rows.map(row => row.route).join(",");
      const status = name === "triggers" ? ` anthropicToolTurn=${entry.anthropicToolTurn ?? "none"}` : "";
      out(`case=${name} result=${entry.result} rows=${rows}${status}`);
      if (entry.result === "fail") break;
    }
    const evidence = join(args.evidenceRoot, `fallback-${args.mode}-${randomUUID()}.json`);
    const written = await writeFile(evidence, `${JSON.stringify({ cases }, null, 2)}\n`, { mode: 0o600, flag: "wx" })
      .then(() => true, () => false);
    out(written ? `Evidence: ${evidence}` : "The check could not save evidence.");
    return written && !stop.signal.aborted && cases.length === caseList(args.case).length && cases.every(entry => entry.result === "pass");
  } finally {
    for (const signal of SIGNALS) process.off(signal, interrupt);
  }
}

/** The dry provider verifies sign-in and sends the real Responses event shapes. */
function fakeCodex(access: string, folder: ClientFolder): typeof fetch {
  let calls = 0;
  return async (_url, init) => {
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${access}`) return new Response(null, { status: 401 });
    const body = objectFromJson(init?.body, MAX_BODY);
    if (body?.["model"] !== TARGET) return new Response(null, { status: 400 });
    const id = "fixture_item";
    const frames: Record<string, unknown>[] = [{ type: "response.created", response: { id, model: TARGET } }];
    if (++calls === 1) {
      const item = { type: "function_call", id, call_id: "call_fixture", name: "Read" };
      const args = JSON.stringify({ file_path: folder.packagePath, offset: 1, limit: 1 });
      frames.push({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
        { type: "response.function_call_arguments.delta", item_id: id, output_index: 0, delta: args },
        { type: "response.output_item.done", output_index: 0, item: { ...item, arguments: args } });
    } else {
      const item = { type: "message", id, role: "assistant" };
      frames.push({ type: "response.output_item.added", output_index: 0, item },
        { type: "response.output_text.delta", item_id: id, output_index: 0, delta: "OK" },
        { type: "response.output_item.done", output_index: 0, item });
    }
    frames.push({ type: "response.completed", response: { id, status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } });
    return new Response(frames.map(frame => `event: ${String(frame["type"])}\ndata: ${JSON.stringify(frame)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } });
  };
}

/** The fake child uses the same directory and loopback front end as the native child. */
async function fakeClient(args: readonly string[]): Promise<number> {
  const [portArg, turn, prompt, name] = args;
  const port = Number(portArg);
  const choice = Case.safeParse(name);
  if (!choice.success || choice.data === "all") return 1;
  const plan = plans[choice.data];
  const home = process.env["HOME"];
  const token = process.env["CLAUDE_CODE_OAUTH_TOKEN"];
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === DEFAULT_PORT ||
      (turn !== "0" && turn !== "1" && turn !== "2") || prompt === undefined || home === undefined || token === undefined) return 1;
  const path = join(home, "fake-session.json");
  const history: unknown = turn === "0" || plan.name === "triggers" ? [] : JSON.parse(await readFile(path, "utf8"));
  if (!Array.isArray(history) || history.length > 8) return 1;
  let status: number | undefined;
  const post = async () => {
    const reply = await fetch(`${loopback(port)}/v1/messages`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: plan.source, max_tokens: 64, system: "Dry fallback probe.", messages: history }) });
    status = reply.status;
    process.stderr.write(`fake-client status=${status}\n`);
    const text = await reply.text();
    const message = reply.ok ? objectFromJson(text) : undefined;
    if (!Array.isArray(message?.["content"])) return undefined;
    history.push({ role: "assistant", content: message["content"] });
    return message["content"] as unknown[];
  };
  history.push({ role: "user", content: prompt });
  const content = await post();
  if (content === undefined) return 1;
  if (turn === "0") {
    const call = Block.safeParse(content[0]);
    const input = ReadInput.safeParse(call.data?.["input"]);
    if (!call.success || call.data.type !== "tool_use" || call.data["name"] !== "Read" || !input.success ||
        input.data.file_path !== join(process.cwd(), "package.json")) return 1;
    const firstLine = (await readFile("./package.json", "utf8")).split("\n", 1)[0];
    history.push({ role: "user", content: [{ type: "tool_result", tool_use_id: call.data["id"], content: firstLine }] });
    if (await post() === undefined) {
      if (plan.name === "triggers" && status === 400) process.stdout.write('{"is_error":true}\n');
      return 1;
    }
  }
  await writeFile(path, JSON.stringify(history), { mode: 0o600 });
  process.stdout.write('{"is_error":false}\n');
  return 0;
}

async function cli(args: readonly string[], out: Output): Promise<number> {
  if (args[0] === "--fake-client") return fakeClient(args.slice(1)).catch((error: unknown) => {
    process.stderr.write(`fake-client error=${error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : "other"}\n`);
    return 1;
  });
  if (args[0] === "--capture" && args.length === 3 && args[1]?.startsWith("/") && args[2]?.startsWith("/")) {
    const captured = await captureLimit(args[1], args[2]);
    out(`Limit capture: ${captured}.`);
    return captured === "written" ? 0 : 1;
  }
  return main(args, { env: process.env, ask: askLine, stdinIsTTY: process.stdin.isTTY === true, stdoutIsTTY: process.stdout.isTTY === true,
    out, run: parsed => runCheck(parsed, out) });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await cli(process.argv.slice(2), line => process.stdout.write(`${line}\n`));
}
