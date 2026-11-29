import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import type { RequestListener, Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ClaudeAuthManager } from "../../src/claude-auth.js";
import { DEFAULT_PORT, loadConfig } from "../../src/config.js";
import { toAnthropicErrorBody, type AnthropicErrorType } from "../../src/errors.js";
import type { Logger } from "../../src/logger.js";
import { isPlainObject, object } from "../../src/plain-object.js";
import { drainRejectedUpload, readBoundedBody, respondJson } from "../../src/provider-transport.js";
import { err, ok, type Result } from "../../src/result.js";
import type { ProfileAuth } from "../../src/routing/profile-auth.js";
import { RoutingError, type Item } from "../../src/routing/routing-types.js";
import { buildDeps, createProxyServer, listenServer, type ServerDeps } from "../../src/server.js";
import { fakeMessages, type DryScenario } from "./explicit-messages-live-fake-upstream.js";
import { answerAccepted, answerFit, anthropicStub, askLine, childDiagnostics, close, confirmLive, freePort,
  objectFromJson, parseArguments, privateFolder, type AnswerFit, type ChildDiagnostics, type GateIO,
  type LiveArguments } from "./live-check-shared.js";
import { nativeProcess } from "./native-process.js";
import { ownText } from "./redirect-live-check.js";

const REPO = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const SOURCE = "claude-opus-5-5";
const TARGET = "claude-sonnet-5-5";
const PROFILE = "claude";
const HOST = "127.0.0.1";
const URL = "https://api.anthropic.com/v1/messages";
const CAP = 4;
const CAP_PHRASE = "start the explicit Messages live check: 4 Anthropic requests, no retries or refresh";
const NO_SOURCE = "Live check refused: no product credential file for the explicit Claude profile.";
const PROMPT = "Read ./package.json once and return its name.";
const TIMEOUT_MS = 90_000;
const OUTPUT_LIMIT = 4096; // Leave room for thinking and the Read turn.
const MAX_BODY = 1024 * 1024;
const USER_TEXT_LIMIT = 64 * 1024;
const SYSTEM_TEXT_LIMIT = 32 * 1024;
const RESULT_LIMIT = 2 * 1024;
const MAX_STATUSES = 16;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

type Output = (line: string) => void;
interface RunOptions { readonly scenario?: DryScenario; readonly liveAuthFile?: string }
interface MainIO extends GateIO {
  out: Output;
  run(args: LiveArguments, options?: RunOptions): Promise<boolean>;
}

const authFilePath = (path: string | undefined): path is string => path !== undefined && path.length <= 4096 &&
  isAbsolute(path) && normalize(path) === path && !/[\x00-\x1f\x7f]/.test(path);
const hasProductFile = async (path: string | undefined): Promise<boolean> =>
  authFilePath(path) && (await stat(path).catch(() => undefined))?.isFile() === true;

export async function main(args: readonly string[], io: MainIO): Promise<number> {
  const parsed = parseArguments(args.length === 1 && args[0] === "--live"
    ? [...args, "--evidence-root", join(REPO, "e2e/gates")] : args);
  if (!parsed) { io.out("Use --live or --dry-run --evidence-root <absolute directory>."); return 2; }
  if (parsed.mode === "dry-run") return await io.run(parsed) ? 0 : 1;
  const gate = await confirmLive(io, CAP_PHRASE);
  if (!gate.ok) { io.out(`Live check refused: ${gate.error}.`); return 2; }
  const path = io.env["SUBSWITCH_EXPLICIT_MESSAGES_AUTH_FILE"];
  if (!authFilePath(path) || !await hasProductFile(path)) { io.out(NO_SOURCE); return 2; }
  return await io.run(parsed, { liveAuthFile: path }) ? 0 : 1;
}

const ERROR_TYPES: ReadonlySet<unknown> = new Set<AnthropicErrorType | "overloaded_error">(["invalid_request_error", "authentication_error",
  "permission_error", "not_found_error", "request_too_large", "rate_limit_error", "api_error", "overloaded_error"]);
const ROUTE_CODES: ReadonlySet<unknown> = new Set(["route_invalid_request", "route_protocol_failure", "route_target_unavailable",
  "route_quota", "route_rate_limit", "route_concurrency", "route_overload", "route_auth", "route_permission", "route_transport",
  "route_protocol", "route_cancelled", "route_unknown", "profile_auth_unavailable", "profile_credentials_missing",
  "target_capability_unavailable", "unsupported_routed_content", "foreign_opaque_state", "request_cancelled", "request_timeout"]);
const roleCode = (role: unknown): string => role === "user" ? "u" : role === "assistant" ? "a" : role === "system" ? "s" : "x";
type Refusal = "destination" | "request_cap" | "prior_failure" | "in_flight" | "body" | "model" | "system_text" | "user_text" |
  "prompt" | "read_path" | "read_result" | "relay_auth" | "other_network";
interface Dispatch { readonly roles: string; readonly thinking: boolean; status: number | null; errorType: string | null }
interface CheckState {
  readonly requests: Dispatch[];
  readonly relayStatuses: number[];
  readonly reasons: Refusal[];
  attempts: number;
  refused: number;
  otherNetwork: number;
  stubReplies: number;
  routeErrorCode: string | null;
  child: ChildDiagnostics | null;
  answerFit: AnswerFit;
  clientVersion: string;
  continued: boolean;
}
const refusal = (state: CheckState, reason: Refusal): void => {
  state.refused += 1;
  if (state.reasons.length < MAX_STATUSES) state.reasons.push(reason);
};

const blocks = (value: unknown): readonly Item[] | undefined => {
  if (typeof value === "string") return [{ type: "text", text: value }];
  return Array.isArray(value) && value.every(isPlainObject) ? value : undefined;
};
const text = (block: Item): string | undefined => block["type"] === "text" && typeof block["text"] === "string"
  ? block["text"] : undefined;
const textOnly = (value: unknown): string | undefined => {
  const items = blocks(value)?.map(text);
  return items?.every(part => part !== undefined) ? items.join("") : undefined;
};

interface ProbeFile { readonly path: string; readonly name: string; readonly content: string }

function checkBody(raw: unknown, file: ProbeFile): Result<{ roles: string; thinking: boolean; continued: boolean }, Refusal> {
  const body = objectFromJson(raw);
  const messages: unknown = body?.["messages"];
  const max = body?.["max_tokens"];
  if (!body || !Array.isArray(messages) || messages.length < 1 || messages.length > 6 || !messages.every(isPlainObject) ||
    typeof raw !== "string" || Buffer.byteLength(raw) > MAX_BODY || typeof max !== "number" || !Number.isInteger(max) ||
    max < 1 || max > OUTPUT_LIMIT) return err("body");
  if (body["model"] !== TARGET) return err("model");
  const roles = messages.map(message => roleCode(message["role"])).join("");
  if (roles.includes("x")) return err("body");
  const leading = textOnly(body["system"] ?? "");
  if (leading === undefined || Buffer.byteLength(leading) > SYSTEM_TEXT_LIMIT) return err("system_text");

  const prompts: string[] = [];
  let call: string | undefined;
  let continued = false;
  let userBytes = 0;
  for (const message of messages) {
    const role = message["role"];
    const items = blocks(message["content"]);
    if (!items || items.length === 0) return err("body");
    if (role === "system") {
      const system = textOnly(items);
      if (system === undefined || Buffer.byteLength(system) > SYSTEM_TEXT_LIMIT) return err("system_text");
      continue;
    }
    for (const block of items) {
      const type = block["type"];
      if (role === "assistant") {
        if (type === "tool_use") {
          const input = object(block["input"]);
          const id = block["id"];
          if (call !== undefined || typeof id !== "string" || block["name"] !== "Read" ||
            input?.["file_path"] !== file.path || Object.keys(input).length !== 1) return err("read_path");
          call = id;
        } else if (text(block) === undefined && type !== "thinking" && type !== "redacted_thinking") return err("body");
      } else if (type === "tool_result") {
        const value = textOnly(block["content"]);
        if (!call || continued || call !== block["tool_use_id"] || (block["is_error"] ?? false) !== false ||
          value === undefined || Buffer.byteLength(value) > RESULT_LIMIT || !isProbeResult(value, file)) return err("read_result");
        userBytes += Buffer.byteLength(value);
        continued = true;
      } else {
        const value = text(block);
        if (value === undefined) return err("body");
        userBytes += Buffer.byteLength(value);
        if (userBytes > USER_TEXT_LIMIT) return err("user_text");
        const own = ownText(value);
        if (own === undefined) return err("prompt");
        if (own !== "") prompts.push(own);
      }
    }
  }
  if (userBytes > USER_TEXT_LIMIT) return err("user_text");
  if (prompts.length !== 1 || prompts[0] !== PROMPT) return err("prompt");
  if (call !== undefined && !continued) return err("read_result");
  const thinking = object(body["thinking"])?.["type"];
  return ok({ roles, thinking: thinking === "enabled" || thinking === "adaptive", continued });
}

// Accept the exact file, with or without the fixed line prefix of Read.
const isProbeResult = (text: string, file: ProbeFile): boolean => {
  const line = text.replace(/\r?\n$/, "");
  return line === file.content || line === `     1\t${file.content}` || line === `1\t${file.content}` ||
    line === `     1→${file.content}` || line === `1→${file.content}`;
};

function transport(send: typeof fetch, state: CheckState, file: ProbeFile, signal: AbortSignal): typeof fetch {
  let stopped = false;
  let busy = false;
  return async (input, init) => {
    const refuse = (reason: Refusal, status = 502): Response => {
      refusal(state, reason);
      return new Response(null, { status });
    };
    state.attempts += 1;
    if (input !== URL || init?.method !== "POST" || init.redirect !== "error") return refuse("destination");
    if (stopped || signal.aborted) return refuse("prior_failure");
    if (state.requests.length >= CAP) return refuse("request_cap", 429);
    if (busy) return refuse("in_flight");
    const shape = checkBody(init.body, file);
    if (!shape.ok) return refuse(shape.error);
    const { roles, thinking, continued } = shape.value;
    const record: Dispatch = { roles, thinking, status: null, errorType: null };
    state.requests.push(record);
    state.continued ||= continued;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS), ...(init.signal ? [init.signal] : [])]);
    busy = true;
    try {
      const response = await send(URL, { ...init, signal: deadline, redirect: "error" });
      record.status = response.status;
      if (response.status === 200) return response;
      stopped = true;
      const body = await readBoundedBody(response.body, 64 * 1024, deadline);
      const type = object(objectFromJson(body.complete && !body.truncated ? body.text : undefined)?.["error"])?.["type"];
      record.errorType = typeof type === "string" && ERROR_TYPES.has(type) ? type : null;
    } catch {
      stopped = true;
    } finally {
      busy = false;
    }
    // Do not expose a 401 to route refresh, or any upstream text to the relay.
    return new Response(null, { status: 502 });
  };
}

function installDryAuth(auth: ProfileAuth, access: string, expired: boolean, logger: Logger): void {
  const fabricated = JSON.stringify({ claudeAiOauth: { accessToken: access, refreshToken: randomUUID(),
    expiresAt: expired ? 0 : Date.now() + 3600_000 } });
  const manager = new ClaudeAuthManager({ store: { read: async () => fabricated,
    write: async () => { throw new Error("dry_store_write_refused"); } },
  // Resolve fetch at call time, as the product ProfileAuth does.
  fetchImpl: (input, init) => globalThis.fetch(input, init), oauthTokenUrl: "https://platform.claude.com/v1/oauth/token", logger });
  const bearer = `Bearer ${access}`;
  const get: ProfileAuth["get"] = async (profile, signal, refresh) => {
    if (profile !== PROFILE) throw new RoutingError("unknown_profile");
    signal.throwIfAborted();
    const result = await (refresh ? manager.forceRefresh() : manager.getCredentials());
    signal.throwIfAborted();
    if (!result.ok) throw new RoutingError("profile_auth_unavailable", 503);
    return { ...result.value, profile, binding: access, generation: "fabricated" };
  };
  const dry: Pick<ProfileAuth, "has" | "get" | "refresh" | "validate" | "scope"> = {
    has: profile => profile === PROFILE,
    get,
    refresh: (profile, signal) => get(profile, signal, true),
    validate: credential => {
      if (credential.profile !== PROFILE || credential.authHeaders["authorization"] !== bearer) {
        throw new RoutingError("credential_binding_mismatch", 503);
      }
    },
    scope: credential => {
      dry.validate(credential);
      return { provider: "claude", product: "claude-code", account: "probe", allowanceGroup: "probe" };
    },
  };
  Object.assign(auth, dry);
}

function probeServer(deps: ServerDeps, localAuth: string, state: CheckState): Server {
  deps.forwardAnthropic.close?.();
  const denied = (res: Parameters<RequestListener>[1]) => respondJson(res, 403, toAnthropicErrorBody("permission_error", "Probe request refused."));
  const blocked = { handleMessages: async (_req: unknown, res: Parameters<RequestListener>[1]) => denied(res),
    handleCountTokens: (_req: unknown, res: Parameters<RequestListener>[1]) => denied(res) };
  const server = createProxyServer({ ...deps, forwardAnthropic: anthropicStub(() => { state.stubReplies += 1; },
    "Explicit Messages probe", "The explicit Messages probe does not use this endpoint."),
  providers: { codex: blocked, together: blocked, kimi: blocked } });
  const [handler] = server.listeners("request");
  server.removeAllListeners("request");
  server.removeAllListeners("upgrade");
  server.on("request", (req, res) => {
    res.once("finish", () => {
      if (state.relayStatuses.length < MAX_STATUSES) state.relayStatuses.push(res.statusCode);
    });
    if (!handler || req.headers.authorization !== `Bearer ${localAuth}`) {
      refusal(state, "relay_auth");
      denied(res);
      drainRejectedUpload(req);
      return;
    }
    handler.call(server, req, res);
  });
  return server;
}

async function client(args: LiveArguments, file: ProbeFile, home: string, port: number, localAuth: string,
  scenario: DryScenario, signal: AbortSignal, state: CheckState): Promise<boolean> {
  const folder = dirname(file.path);
  const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, CLAUDE_CONFIG_DIR: join(home, "config"),
    XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"), TMPDIR: join(home, "tmp"),
    ANTHROPIC_BASE_URL: `http://${HOST}:${port}`, ANTHROPIC_AUTH_TOKEN: localAuth,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(OUTPUT_LIMIT), CLAUDE_CODE_MAX_RETRIES: "0" };
  const options = { cwd: folder, env, timeoutMs: TIMEOUT_MS, signal };
  if (args.mode === "live") {
    const check = await nativeProcess("claude", ["--version"], { ...options, timeoutMs: 5000 });
    if (check.code === 0) state.clientVersion = /^\s*(\d{1,6}\.\d{1,6}\.\d{1,6})(?:\s|$)/.exec(check.stdout)?.[1] ?? "unknown";
  }
  const started = Date.now();
  const child = args.mode === "dry-run" ? await nativeProcess(process.execPath, ["--import", import.meta.resolve("tsx"),
    join(REPO, "e2e/gates/explicit-messages-live-fake-client.mjs"), SOURCE, PROMPT, scenario], options)
    : await nativeProcess("claude", ["--print", "--restricted", "--no-chrome", "--setting-sources", "", "--settings", '{"disableAllHooks":true}',
      "--disable-slash-commands", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--no-session-persistence",
      "--permission-mode", "dontAsk", "--max-turns", "2", "--output-format", "json", "--effort", "low", "--tools", "Read",
      "--allowedTools", "Read(./package.json)", "--model", SOURCE, "--", PROMPT], options);
  const result = objectFromJson(child.stdout);
  state.child = childDiagnostics(child, result, Date.now() - started);
  if (typeof result?.["result"] === "string") state.answerFit = answerFit(result["result"], file.name);
  return child.code === 0 && child.failure === undefined && result?.["is_error"] === false && answerAccepted(state.answerFit);
}

const loadProbeConfig = (port: number, scratch: string, authFile: string) => loadConfig({
  env: {}, globalConfigPath: false, configPath: join(scratch, "relay.json"),
  readFile: () => JSON.stringify({ port, configVersion: 2, codexIngress: { enabled: false },
    anthropic: { baseUrl: `http://${HOST}:1` }, limits: { maxBufferedBodyBytes: MAX_BODY },
    providers: { codex: { authFile: join(scratch, "absent-codex.json") } },
    accessProfiles: { [PROFILE]: { provider: "claude", product: "claude-code", billing: "subscription", account: "probe",
      credential: { kind: "native-oauth", authFile } } },
    routes: { [SOURCE]: { clients: ["claude-code"], primary: { profile: PROFILE, model: TARGET, effort: "low" }, fallbacks: [] } },
  }),
});

async function exercise(args: LiveArguments, options: RunOptions, scratch: string, out: Output, signal: AbortSignal,
  state: CheckState): Promise<boolean> {
  const port = await freePort();
  if (port === DEFAULT_PORT || signal.aborted) return false;
  const home = join(scratch, "home");
  const folder = join(scratch, "client");
  await mkdir(join(home, "tmp"), { recursive: true, mode: 0o700 });
  await mkdir(folder, { mode: 0o700 });
  const name = `probe-${randomUUID()}`;
  const file = { path: join(folder, "package.json"), name, content: JSON.stringify({ name }) };
  await writeFile(file.path, `${file.content}\n`, { mode: 0o600, flag: "wx" });
  const dry = args.mode === "dry-run";
  const scenario = options.scenario ?? "turn";
  const access = randomUUID();
  const localAuth = randomUUID();
  const config = loadProbeConfig(port, scratch, dry ? join(scratch, "absent-claude.json") : options.liveAuthFile ?? "");
  if (!config.ok) { out("The check could not configure the relay."); return false; }
  const savedFetch = globalThis.fetch;
  const send = dry ? fakeMessages({ access, model: TARGET, path: file.path, answer: file.name, scenario }) : savedFetch;
  const logger: Logger = { log: (_level, event, fields) => {
    if (event === "route_request_failed" && state.routeErrorCode === null) {
      const code = fields?.errorCode;
      state.routeErrorCode = typeof code === "string" && ROUTE_CODES.has(code) ? code : "other";
    }
  } };
  let proxy: Server | undefined;
  globalThis.fetch = async () => {
    state.otherNetwork += 1;
    refusal(state, "other_network");
    throw new Error("probe_network_refused");
  };
  try {
    const deps = buildDeps(config.value.config, logger, { fetchImpl: transport(send, state, file, signal) });
    if (!deps.ok || !deps.value.sharedRouting) return false;
    const auth = deps.value.sharedRouting.attempts.auth;
    if (dry) installDryAuth(auth, access, scenario === "refresh", logger);
    proxy = probeServer(deps.value, localAuth, state);
    if (!auth.has(PROFILE)) { out(NO_SOURCE); return false; }
    if (!(await listenServer(proxy, port, HOST)).ok || signal.aborted) return false;
    out(`Client folder: ${folder}`);
    return await client(args, file, home, port, localAuth, scenario, signal, state);
  } finally {
    try { if (proxy) await close(proxy); }
    finally { globalThis.fetch = savedFetch; }
  }
}

export async function runCheck(args: LiveArguments, out: Output, options: RunOptions = {}): Promise<boolean> {
  if (args.mode === "live" && !await hasProductFile(options.liveAuthFile)) { out(NO_SOURCE); return false; }
  if (!await privateFolder(args.evidenceRoot)) { out("Use a private evidence directory."); return false; }
  const state: CheckState = { requests: [], relayStatuses: [], reasons: [], attempts: 0, refused: 0, otherNetwork: 0, stubReplies: 0,
    routeErrorCode: null, child: null, answerFit: "absent", clientVersion: "unknown", continued: false };
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  let scratch: string | undefined;
  let answered = false;
  try {
    for (const signal of SIGNALS) process.on(signal, interrupt);
    scratch = await mkdtemp(join(await realpath(tmpdir()), "subswitch-explicit-messages-"));
    answered = await exercise(args, options, scratch, out, stop.signal, state);
  } catch {
    out("The explicit Messages check could not finish.");
  } finally {
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true }).catch(() => { answered = false; });
    for (const signal of SIGNALS) process.off(signal, interrupt);
  }
  const { continued, ...facts } = state;
  const success = answered && !stop.signal.aborted && facts.refused === 0 && facts.otherNetwork === 0 && continued &&
    /u.*s/.test(facts.requests[0]?.roles ?? "") && facts.requests.every(request => request.status === 200) &&
    facts.relayStatuses.length >= 2 && facts.relayStatuses.every(status => status === 200);
  const filename = `explicit-messages-live-${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${randomUUID()}.json`;
  const path = join(args.evidenceRoot, filename);
  const evidence = { schemaVersion: 1, mode: args.mode, simulated: args.mode === "dry-run", outputLimit: OUTPUT_LIMIT,
    success, requestCount: facts.requests.length, ...facts };
  const written = await writeFile(path, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600, flag: "wx" }).then(() => true, () => false);
  out(written ? `Evidence: ${path}` : "The check could not save evidence.");
  return success && written;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = (line: string) => { process.stdout.write(`${line}\n`); };
  process.exitCode = await main(process.argv.slice(2), { env: process.env, ask: askLine,
    stdinIsTTY: process.stdin.isTTY === true, stdoutIsTTY: process.stdout.isTTY === true,
    out, run: (args, options) => runCheck(args, out, options) });
}
