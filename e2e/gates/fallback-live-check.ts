import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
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
import { limitInjector, upstreamBudget, UPSTREAM_CAP } from "./fallback-limit-injector.js";
import { anthropicStub, askLine, close, confirmLive, freePort, objectFromJson, ownText, parseArguments, prepareClientFolder,
  privateFolder, turnsOf, userTextWithinLimit, type GateIO, type LiveArguments } from "./live-check-shared.js";
import { nativeProcess } from "./native-process.js";

const FILE = fileURLToPath(import.meta.url);
const REPO = dirname(dirname(dirname(FILE)));
const HOST = "127.0.0.1";
const SOURCE = "claude-opus-5-5";
const TARGET = "gpt-6.2-sol";
const FALLBACK = `codex:${TARGET}`;
const CODEX_BASE = "https://chatgpt.com/backend-api/codex";
const CODEX_ROUTE = `codex:messages:${TARGET}`;
const CAP_PHRASE = `start the fallback live check: ${UPSTREAM_CAP} upstream requests, no retries or refresh`;
const ANTHROPIC_BASE = "https://api.anthropic.com";
const MAX_BODY = 128 * 1024;
const TURNS = 4; // The first user turn has one continuation.
const CHILD_MS = 90_000;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const PRIVATE_HEADER = "x-fallback-probe";
const PRIVATE_HEADERS = new Set([PRIVATE_HEADER]);
const PROBE_AUTH_HEADERS = new Set([PRIVATE_HEADER, "authorization"]);
const loopback = (port: number) => `http://${HOST}:${port}`;

type Output = (line: string) => void;
interface IO extends GateIO { out: Output; run(args: LiveArguments): Promise<boolean> }
export async function main(args: readonly string[], io: IO): Promise<number> {
  const parsed = parseArguments(args.length === 1 && args[0] === "--live"
    ? [...args, "--evidence-root", join(REPO, "e2e/gates")] : args);
  if (parsed === undefined) {
    io.out("Use --live or --dry-run --evidence-root <absolute directory>.");
    return 2;
  }
  if (parsed.mode === "live") {
    const gate = await confirmLive(io, CAP_PHRASE);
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
const Request = z.object({ model: z.literal(SOURCE), max_tokens: z.number().int().min(1).max(1024),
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
function probeKey(value: unknown, step: number, folder: ClientFolder): string | undefined {
  const parsed = Request.safeParse(value);
  if (!parsed.success) return undefined;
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
  if (result !== (step > 0) || (call !== undefined) !== result || messages.at(-1)?.role !== "user" ||
      prompts.length !== Math.max(1, step) || prompts.some((text, i) => text !== folder.prompts[i])) return undefined;
  return conversationKey(fallbackView(value), SOURCE);
}

async function requestBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const parts: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const part of req as AsyncIterable<Buffer>) {
      bytes += part.length;
      if (bytes > MAX_BODY) return undefined;
      parts.push(part);
    }
    return Buffer.concat(parts, bytes);
  } catch {
    return undefined;
  }
}

type RouteRow = { readonly route: string; readonly status: number; readonly attemptOrder: number; readonly fallbackTo?: string };
export class Transcript {
  readonly rows: RouteRow[] = [];
  refused = false;
  primaryProbe = false;
  primaryReturned = false;
  private key: string | undefined;
  private step = -1;
  private dispatched = false;

  constructor(private readonly folder: ClientFolder) {}

  accept(body: Buffer): boolean {
    if (this.refused || this.step >= TURNS - 1 || this.rows.length !== this.step + 1) return false;
    const key = probeKey(objectFromJson(body.toString(), MAX_BODY), this.step + 1, this.folder);
    if (key === undefined || (this.key !== undefined && key !== this.key)) return false;
    this.key = key;
    this.step += 1;
    this.dispatched = false;
    return true;
  }

  admit = (leg: "codex" | "anthropic"): boolean => {
    if (this.refused || this.dispatched || this.step < 0 || leg !== (this.step < 2 ? "codex" : "anthropic")) return false;
    this.dispatched = true;
    return true;
  };

  refuse = (): void => { this.refused = true; };

  readonly logger: Logger = { log: (_level, event, fields) => {
    if (event === "model_fallback" && this.step === 2 && fields?.route === "anthropic") {
      if (fields.fallbackReason === "probe") this.primaryProbe = true;
      if (fields.fallbackReason === "returned") this.primaryReturned = true;
    }
    if (event !== "request_complete" || fields?.path !== "/v1/messages") return;
    const expectedRoute = this.step < 2 ? CODEX_ROUTE : "anthropic";
    const fallbackTo = this.step < 2 ? FALLBACK : undefined;
    if (!this.dispatched || this.rows.length !== this.step || fields.status !== 200 || fields.route !== expectedRoute ||
        fields.attemptOrder !== (this.step === 0 ? 2 : 1) || fields.fallbackTo !== fallbackTo) {
      this.refuse();
      return;
    }
    this.rows.push({ route: expectedRoute, status: fields.status, attemptOrder: fields.attemptOrder,
      ...(fallbackTo === undefined ? {} : { fallbackTo }) });
  } };
}

type Take = ReturnType<typeof upstreamBudget>;
function codexTransport(send: typeof fetch, transcript: Transcript, take: Take, signal: AbortSignal): typeof fetch {
  return async (url, init) => {
    if (url !== `${CODEX_BASE}/responses` || init?.method !== "POST" || signal.aborted || init.signal?.aborted ||
        !transcript.admit("codex") || !take("codex")) {
      transcript.refuse();
      return new Response(null, { status: 502 });
    }
    const response = await send(url, { ...init, redirect: "error", signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal })
      .catch(() => undefined);
    if (response?.ok) return response;
    transcript.refuse();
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
    const reject = () => { transcript.refuse(); if (!res.destroyed) res.writeHead(400, { connection: "close" }).end(); };
    if (signal.aborted || req.method !== "POST" || req.headers.authorization !== authorization || req.headers["x-api-key"] !== undefined) {
      reject();
      return;
    }
    const path = req.url?.split("?", 1)[0];
    if (path === "/v1/messages/count_tokens") { respondJson(res, 200, '{"input_tokens":1}'); return; }
    if (path !== "/v1/messages") { reject(); return; }
    void requestBody(req).then(bytes => {
      if (bytes === undefined || signal.aborted || res.destroyed || !transcript.accept(bytes)) { reject(); return; }
      forward(req, res, { kind: "complete", bytes }, undefined,
        [...filterRawHeaders(req.rawHeaders, PRIVATE_HEADERS), PRIVATE_HEADER, proof]);
    }).catch(reject);
  });
  server.once("close", () => forward.close?.());
  return server;
}

const Health = z.object({ modelRedirects: z.array(z.object({ source: z.literal(SOURCE),
  state: z.enum(["ready", "retry", "cooldown", "probing"]) })).length(1) });
async function waitForRetry(port: number, proof: string, signal: AbortSignal): Promise<boolean> {
  const wait = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
  for (let poll = 0; poll < 360 && !wait.aborted; poll += 1) {
    const response = await fetch(`${loopback(port)}/__subswitch/health`, {
      headers: { [PRIVATE_HEADER]: proof }, signal: wait, redirect: "error",
    });
    if (!response.ok) return false;
    const health = Health.safeParse(await response.json());
    const state = health.data?.modelRedirects[0]?.state;
    if (state === "retry") return true;
    if (state !== "cooldown") return false;
    await delay(250, undefined, { signal: wait });
  }
  return false;
}

function launch(folder: ClientFolder, home: string, port: number, token: string, session: string, mode: LiveArguments["mode"],
  turn: number, signal: AbortSignal) {
  const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, CLAUDE_CONFIG_DIR: join(home, "config"),
    XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"), TMPDIR: join(home, "tmp"),
    ANTHROPIC_BASE_URL: loopback(port), CLAUDE_CODE_OAUTH_TOKEN: token, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: "1024", CLAUDE_CODE_MAX_RETRIES: "0" };
  const opts = { cwd: folder.path, env, timeoutMs: CHILD_MS, signal };
  if (mode === "dry-run") return nativeProcess(process.execPath, ["--import", import.meta.resolve("tsx"), FILE,
    "--fake-client", String(port), String(turn), folder.prompts[turn] ?? ""], opts);
  return nativeProcess("claude", ["--print", "--restricted", "--no-chrome", "--setting-sources", "", "--settings", '{"disableAllHooks":true}',
    "--disable-slash-commands", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--permission-mode", "dontAsk",
    "--tools", "Read", "--allowedTools", "Read(./package.json)", "--model", SOURCE, "--effort", "low", "--output-format", "json",
    turn === 0 ? "--session-id" : "--resume", session, "--max-turns", "2", "--", folder.prompts[turn] ?? ""], opts);
}

async function checkTurns(folder: ClientFolder, home: string, port: number, relayPort: number, token: string,
  mode: LiveArguments["mode"], transcript: Transcript, proof: string, signal: AbortSignal, out: Output): Promise<boolean> {
  const session = randomUUID();
  for (let turn = 0; turn < folder.prompts.length; turn += 1) {
    if (turn === 1 && !await waitForRetry(relayPort, proof, signal)) { out("The primary did not enter retry state."); return false; }
    const child = await launch(folder, home, port, token, session, mode, turn, signal);
    const result = objectFromJson(child.stdout);
    if (child.code !== 0 || child.failure !== undefined || result?.["is_error"] !== false || transcript.refused ||
        transcript.rows.length !== turn + 2) { out(`Turn ${turn + 1} did not pass.`); return false; }
  }
  return transcript.rows.length === TURNS && transcript.primaryProbe && transcript.primaryReturned;
}

async function exercise(args: LiveArguments, scratch: string, rows: RouteRow[], signal: AbortSignal, out: Output): Promise<boolean> {
  const path = await prepareClientFolder(scratch, REPO);
  if (!path.ok) return false;
  const packagePath = join(path.value, "package.json");
  const firstLine = (await readFile(packagePath, "utf8")).split("\n", 1)[0];
  if (firstLine === undefined || firstLine.length > 128) return false;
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
  if (!(await lstat(authFile)).isFile()) return false;
  const token = `sk-ant-oat01-${randomUUID()}`;
  const authorization = `Bearer ${token}`;
  const upstreamAuth = live ? (await probeHeaders({ provider: "claude", auth: "subscription" }))["authorization"] : undefined;
  if (live && (upstreamAuth === undefined || !/^Bearer [a-zA-Z0-9._-]{1,4096}$/.test(upstreamAuth))) return false;

  const transcript = new Transcript(folder);
  const take = upstreamBudget();
  const proof = randomUUID();
  const injectorPort = await freePort();
  const port = await freePort();
  const relayPort = await freePort();
  if (new Set([injectorPort, relayPort, port, DEFAULT_PORT]).size !== 4) return false;
  const configPath = join(scratch, "relay.json");
  await writeFile(configPath, JSON.stringify({ port: relayPort, anthropic: { baseUrl: loopback(injectorPort) },
    codexIngress: { enabled: false }, limits: { maxBufferedBodyBytes: MAX_BODY }, providers: { codex: { authFile, baseUrl: CODEX_BASE } },
    modelRedirects: { [SOURCE]: { primary: "anthropic", fallbacks: [{ target: FALLBACK }] } },
  }), { mode: 0o600, flag: "wx" });
  const config = loadConfig({ env: {}, configPath, globalConfigPath: false });
  if (!config.ok) return false;
  const deps = buildDeps(config.value.config, transcript.logger, { providerDeps: { codex: {
    fetch: codexTransport(live ? fetch : fakeCodex(access, folder), transcript, take, signal),
  } } });
  if (!deps.ok) return false;
  const relay = createProxyServer(deps.value);
  const gate = clientGate(forwarder(loopback(relayPort)), authorization, proof, transcript, signal);
  const upstream = live ? forwarder(ANTHROPIC_BASE) : undefined;
  const injector = limitInjector({ retryAfter: live ? 25 : 1, signal, take, admit: transcript.admit, refuse: transcript.refuse,
    authorized: req => req.headers.authorization === authorization && req.headers[PRIVATE_HEADER] === proof,
    forward: upstream === undefined || upstreamAuth === undefined ? anthropicStub(() => {}, "Dry reply", "Messages only")
      : (req, res) => upstream(req, res, undefined, undefined,
        [...filterRawHeaders(req.rawHeaders, PROBE_AUTH_HEADERS), "authorization", upstreamAuth]),
  });
  try {
    if (!protectRelay(relay, proof)) return false;
    for (const [server, listenPort] of [[injector, injectorPort], [relay, relayPort], [gate, port]] as const) {
      if (signal.aborted || !(await listenServer(server, listenPort, HOST)).ok) return false;
    }
    return await checkTurns(folder, home, port, relayPort, authorization.slice(7), args.mode, transcript, proof, signal, out);
  } finally {
    rows.push(...transcript.rows);
    await close(gate);
    await close(relay);
    await close(injector);
    upstream?.close();
  }
}

export async function runCheck(args: LiveArguments, out: Output): Promise<boolean> {
  if (!await privateFolder(args.evidenceRoot)) { out("Use a private evidence directory."); return false; }
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  for (const signal of SIGNALS) process.on(signal, interrupt);
  const rows: RouteRow[] = [];
  let scratch: string | undefined;
  let success = false;
  try {
    scratch = await mkdtemp(join(await realpath(tmpdir()), "subswitch-fallback-probe-"));
    success = await exercise(args, scratch, rows, stop.signal, out);
  } catch {
    out("The fallback check could not finish.");
  } finally {
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true }).catch(() => { success = false; });
    for (const signal of SIGNALS) process.off(signal, interrupt);
  }
  const evidence = join(args.evidenceRoot, `fallback-${args.mode}-${randomUUID()}.json`);
  const written = await writeFile(evidence, `${JSON.stringify(rows, null, 2)}\n`, { mode: 0o600, flag: "wx" }).then(() => true, () => false);
  out(written ? `Evidence: ${evidence}` : "The check could not save evidence.");
  return written && success && !stop.signal.aborted;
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
  const [portArg, turn, prompt] = args;
  const port = Number(portArg);
  const home = process.env["HOME"];
  const token = process.env["CLAUDE_CODE_OAUTH_TOKEN"];
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === DEFAULT_PORT ||
      (turn !== "0" && turn !== "1" && turn !== "2") || prompt === undefined || home === undefined || token === undefined) return 1;
  const path = join(home, "fake-session.json");
  const history: unknown = turn === "0" ? [] : JSON.parse(await readFile(path, "utf8"));
  if (!Array.isArray(history) || history.length > 8) return 1;
  const post = async () => {
    const reply = await fetch(`${loopback(port)}/v1/messages`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: SOURCE, max_tokens: 64, system: "Dry fallback probe.", messages: history }) });
    const message = reply.ok ? objectFromJson(await reply.text()) : undefined;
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
    if (await post() === undefined) return 1;
  }
  await writeFile(path, JSON.stringify(history), { mode: 0o600 });
  process.stdout.write('{"is_error":false}\n');
  return 0;
}

async function cli(args: readonly string[], out: Output): Promise<number> {
  if (args[0] === "--fake-client") return fakeClient(args.slice(1)).catch(() => 1);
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
