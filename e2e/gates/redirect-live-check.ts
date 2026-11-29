import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_PORT, loadConfig } from "../../src/config.js";
import { toAnthropicErrorBody } from "../../src/errors.js";
import type { Logger } from "../../src/logger.js";
import { isPlainObject } from "../../src/plain-object.js";
import type { ProviderHandler } from "../../src/provider-handler.js";
import { respondJson } from "../../src/provider-transport.js";
import { buildDeps, createProxyServer, listenServer, type ServerDeps } from "../../src/server.js";
import { askLine, confirmLive, freePort, parseArguments, prepareClientFolder, privateFolder,
  type GateIO, type LiveArguments } from "./live-check-shared.js";
import { closeWithCompletion, nativeProcess } from "./native-process.js";
import { fakeCodex } from "./redirect-live-fake-upstream.js";

const REPO = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const SOURCE = "claude-opus-5-5";
const TARGET = "gpt-6.2-sol";
const MARKER = `${SOURCE}->codex:${TARGET}`;
const RULE = `modelRedirects.${SOURCE}`;
const CODEX_URL = "https://chatgpt.com/backend-api/codex";
const CODEX_CAP = 6;
const CAP_PHRASE = `start the redirect live check: ${CODEX_CAP} Codex requests, no retries or refresh`;
const TIMEOUT_MS = 90_000;
const MAX_BODY = 1024 * 1024;
const HOST = "127.0.0.1";
// The in-process stub replaces this leg. Keep the configured destination on loopback too.
const LOCAL_ANTHROPIC = `http://${HOST}:1`;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
type Turn = "main" | "subagent";
export type DryScenario = "cap" | "extra-main-message" | "extra-continuation-message" | "extra-result" | "extra-text";
type LogProof = { readonly model: typeof SOURCE; readonly redirect: typeof MARKER };
type Step = ({ readonly step: Turn } & Partial<LogProof> | {
  readonly step: "invalid_rule"; readonly rule?: typeof RULE; readonly sends: number;
}) & { readonly ok: boolean };
type Counts = { codexRequests: number; codexAttempts: number; stubReplies: number };
type Output = (line: string) => void;
interface MainIO extends GateIO {
  out: Output;
  run(args: LiveArguments): Promise<boolean>;
}

export async function main(args: readonly string[], io: MainIO): Promise<number> {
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
  return (await io.run(parsed)) ? 0 : 1;
}

const objectFromJson = (value: unknown): Record<string, unknown> | undefined => {
  if (typeof value !== "string" || value.length > MAX_BODY) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch { return undefined; }
};

const textEquals = (content: unknown, text: string): boolean => content === text || (Array.isArray(content) &&
  content.some(block => isPlainObject(block) && block["type"] === "text" && block["text"] === text));

export const childReturnedAnswer = (messages: unknown, callId: string, answer: string): boolean => {
  const last: unknown = Array.isArray(messages) ? messages.at(-1) : undefined;
  if (!isPlainObject(last) || last["role"] !== "user" || !Array.isArray(last["content"]) || last["content"].length !== 1) return false;
  const [block]: readonly unknown[] = last["content"];
  if (!isPlainObject(block) || block["type"] !== "tool_result" || block["tool_use_id"] !== callId ||
    (block["is_error"] !== undefined && block["is_error"] !== false)) return false;
  const content = block["content"];
  if (content === answer) return true;
  if (!Array.isArray(content) || content.length !== 1) return false;
  const [text]: readonly unknown[] = content;
  return isPlainObject(text) && text["type"] === "text" && text["text"] === answer;
};

class Probe {
  readonly answer = `child-${randomUUID()}`;
  readonly childPrompt = `Reply with only ${this.answer}. Use no tools.`;
  readonly mainPrompt = `Call the Agent tool once with subagent_type redirect_probe and this exact prompt: ${JSON.stringify(this.childPrompt)}. ` +
    "Wait for its reply. Return only the text of its reply. Do not read any files.";
  readonly localAuth = randomUUID();
  readonly proof: Partial<Record<Turn, LogProof>> = {};
  continued = false;
  refused = false;
  private readonly started = new Set<Turn>();
  private lastLog: LogProof | undefined;

  constructor(private readonly counts: Counts, private readonly signal: AbortSignal) {}

  transport(send: typeof fetch): typeof fetch {
    return async (url, init) => {
      // Refuse OAuth, all other destinations and all redirect hops before they leave the harness.
      if (url !== `${CODEX_URL}/responses` || init?.method !== "POST") {
        this.refused = true;
        return new Response(null, { status: 400 });
      }
      this.counts.codexAttempts += 1;
      if (this.counts.codexRequests >= CODEX_CAP) {
        this.refused = true;
        return new Response("The redirect probe reached its Codex request limit.", { status: 429 });
      }
      if (this.signal.aborted || init.signal?.aborted || this.refused) return new Response(null, { status: 400 });
      this.counts.codexRequests += 1;
      const signal = init.signal ? AbortSignal.any([this.signal, init.signal]) : this.signal;
      const response = await send(`${CODEX_URL}/responses`, { ...init, redirect: "error", signal }).catch(() => undefined);
      if (response?.ok) return response;
      this.refused = true;
      // In particular, do not expose a 401 to the provider's refresh path.
      await response?.body?.cancel().catch(() => undefined);
      return new Response(null, { status: 502 });
    };
  }

  readonly logger: Logger = { log: (_level, event, fields) => {
    this.lastLog = event === "request_complete" && fields?.path === "/v1/messages" && fields.status === 200 &&
      fields.model === SOURCE && fields.redirect === MARKER && fields.route === `codex:messages:${TARGET}`
      ? { model: fields.model, redirect: fields.redirect } : undefined;
  } };

  identify(parsed: unknown): Turn | "continuation" | undefined {
    if (!isPlainObject(parsed) || parsed["model"] !== SOURCE || !Array.isArray(parsed["messages"])) return undefined;
    const messages = parsed["messages"];
    const first = messages.find(message => isPlainObject(message) && message["role"] === "user");
    if (!isPlainObject(first)) return undefined;
    if (textEquals(first["content"], this.childPrompt) && this.started.has("main") && !this.started.has("subagent")) return "subagent";
    if (!textEquals(first["content"], this.mainPrompt)) return undefined;
    if (!this.started.has("main")) return messages.length === 1 ? "main" : undefined;
    if (!this.started.has("subagent") || messages.length !== 3 || first !== messages[0]) return undefined;
    const assistant: unknown = messages[1];
    if (!isPlainObject(assistant) || assistant["role"] !== "assistant" || !Array.isArray(assistant["content"])) return undefined;
    const tools = assistant["content"].filter(block => isPlainObject(block) && block["type"] === "tool_use");
    const [agent] = tools;
    if (tools.length === 1 && isPlainObject(agent) && agent["name"] === "Agent" && typeof agent["id"] === "string" &&
      isPlainObject(agent["input"]) && agent["input"]["subagent_type"] === "redirect_probe" &&
      agent["input"]["prompt"] === this.childPrompt && childReturnedAnswer(messages, agent["id"], this.answer)) return "continuation";
    return undefined;
  }

  observe(res: ServerResponse, turn: Turn | "continuation"): void {
    if (turn !== "continuation") this.started.add(turn);
    // The relay logs in its own close listener, before this listener on the same response.
    res.once("close", () => {
      const proof = this.lastLog;
      this.lastLog = undefined;
      if (proof === undefined) return;
      if (turn === "continuation") this.continued = true;
      else this.proof[turn] = proof;
    });
  }
}

const launch = (probe: Probe, args: LiveArguments, folder: string, home: string, port: number, signal: AbortSignal,
  dryScenario?: DryScenario) => {
  const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, CLAUDE_CONFIG_DIR: join(home, "config"),
    XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"), TMPDIR: join(home, "tmp"),
    ANTHROPIC_BASE_URL: `http://${HOST}:${port}`, ANTHROPIC_AUTH_TOKEN: probe.localAuth,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "256", CLAUDE_CODE_MAX_RETRIES: "0" };
  const options = { cwd: folder, env, timeoutMs: TIMEOUT_MS, signal };
  if (args.mode === "dry-run") {
    return nativeProcess(process.execPath, ["--import", import.meta.resolve("tsx"),
      join(REPO, "e2e/gates/redirect-live-fake-client.mjs"), probe.mainPrompt, probe.childPrompt, dryScenario ?? "turn"], options);
  }
  const agents = JSON.stringify({ redirect_probe: { description: "Reply with a probe value.", model: SOURCE,
    tools: [], prompt: "Reply with the exact probe value in the request. Use no tools." } });
  return nativeProcess("claude", ["--print", "--restricted", "--no-chrome", "--setting-sources", "", "--settings", '{"disableAllHooks":true}',
    "--disable-slash-commands", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
    "--no-session-persistence", "--permission-mode", "dontAsk", "--tools", "Agent,Read", "--allowedTools", "Agent,Read(./package.json)",
    "--model", SOURCE, "--effort", "low", "--output-format", "json", "--agents", agents,
    "--max-turns", "2", "--", probe.mainPrompt], options);
};

const configFile = async (scratch: string, port: number, authFile: string, invalid: boolean) => {
  const path = join(scratch, invalid ? "invalid.json" : "relay.json");
  await writeFile(path, JSON.stringify({ port, anthropic: { baseUrl: LOCAL_ANTHROPIC }, codexIngress: { enabled: false },
    limits: { maxBufferedBodyBytes: MAX_BODY }, providers: { codex: { authFile, baseUrl: CODEX_URL,
      requestTimeoutMs: TIMEOUT_MS, streamIdleTimeoutMs: TIMEOUT_MS } },
    modelRedirects: { [SOURCE]: { target: invalid ? "codex:missing-redirect-probe-model" : `codex:${TARGET}` } },
  }), { mode: 0o600, flag: "wx" });
  return loadConfig({ env: {}, configPath: path, globalConfigPath: false });
};

const close = async (server: Server): Promise<void> => {
  const done = closeWithCompletion(callback => server.close(callback), "node_server");
  server.closeAllConnections();
  await done;
};

const anthropicStub = (counts: Counts): ServerDeps["forwardAnthropic"] => (req, res) => {
  req.resume();
  counts.stubReplies += 1;
  const path = req.url?.split("?")[0];
  if (path === "/v1/messages/count_tokens") { respondJson(res, 200, '{"input_tokens":1}'); return; }
  if (path === "/v1/messages") {
    respondJson(res, 200, JSON.stringify({ id: "msg_local_stub", type: "message", role: "assistant", model: "local-stub",
      content: [{ type: "text", text: "Redirect probe" }], stop_reason: "end_turn", stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 } }));
    return;
  }
  respondJson(res, 404, toAnthropicErrorBody("not_found_error", "The redirect probe does not use this endpoint."));
};

function probeServer(deps: ServerDeps, probe: Probe, counts: Counts): Server {
  deps.forwardAnthropic.close?.();
  const deny = (_req: IncomingMessage, res: ServerResponse): void => {
    probe.refused = true;
    respondJson(res, 400, toAnthropicErrorBody("invalid_request_error", "The redirect probe refused the request."));
  };
  const blocked: ProviderHandler = { handleMessages: async (req, res) => deny(req, res), handleCountTokens: deny };
  const codex = deps.providers.codex;
  return createProxyServer({ ...deps, forwardAnthropic: anthropicStub(counts), providers: {
    codex: { ...codex, async handleMessages(req, res, raw, parsed, model) {
      const turn = probe.identify(parsed);
      if (req.headers.authorization !== `Bearer ${probe.localAuth}` || model !== TARGET || turn === undefined) {
        deny(req, res);
        return;
      }
      probe.observe(res, turn);
      await codex.handleMessages(req, res, raw, parsed, model);
    } }, together: blocked, kimi: blocked,
  } });
}

async function exercise(args: LiveArguments, scratch: string, steps: Step[], counts: Counts, out: Output, signal: AbortSignal,
  dryScenario?: DryScenario): Promise<boolean> {
  const port = await freePort();
  if (port === DEFAULT_PORT) return false;
  const home = join(scratch, "home");
  await mkdir(join(home, "tmp"), { recursive: true, mode: 0o700 });
  const authFile = args.mode === "live" ? join(process.env["CODEX_HOME"] ?? join(homedir(), ".codex"), "auth.json")
    : join(scratch, "fabricated.json");
  const access = randomUUID();
  if (args.mode === "dry-run") await writeFile(authFile, JSON.stringify({ tokens: {
    access_token: access, account_id: "dry-run", refresh_token: randomUUID(),
  } }), { mode: 0o600, flag: "wx" });
  if ((await lstat(authFile).catch(() => undefined))?.isFile() !== true) {
    out("The check needs a Codex CLI sign-in file.");
    return false;
  }
  const probe = new Probe(counts, signal);
  const options = { providerDeps: { codex: { fetch: probe.transport(args.mode === "live" ? fetch : fakeCodex({
    access, target: TARGET, mainPrompt: probe.mainPrompt, childPrompt: probe.childPrompt, answer: probe.answer,
  })) } } };
  const config = await configFile(scratch, port, authFile, false);
  if (!config.ok || config.value.config.anthropic.baseUrl !== LOCAL_ANTHROPIC) return false;
  const deps = buildDeps(config.value.config, probe.logger, options);
  if (!deps.ok) return false;
  const proxy = probeServer(deps.value, probe, counts);
  try {
    if (!(await listenServer(proxy, port, HOST)).ok || signal.aborted) return false;
    const folder = await prepareClientFolder(scratch, REPO);
    if (!folder.ok) return false;
    out(`Client folder: ${folder.value}`);
    const child = await launch(probe, args, folder.value, home, port, signal, dryScenario);
    const result = objectFromJson(child.stdout);
    const answered = child.code === 0 && child.failure === undefined &&
      result?.["is_error"] === false && result["result"] === probe.answer;
    steps.push({ step: "main", ok: answered && probe.continued && probe.proof.main !== undefined, ...probe.proof.main },
      { step: "subagent", ok: probe.continued && probe.proof.subagent !== undefined, ...probe.proof.subagent });
  } finally {
    await close(proxy);
  }
  if (signal.aborted) return false;
  const before = counts.codexAttempts + counts.stubReplies;
  const invalid = await configFile(scratch, port, authFile, true);
  const refused = invalid.ok ? buildDeps(invalid.value.config, probe.logger, options) : undefined;
  if (refused?.ok) await close(probeServer(refused.value, probe, counts));
  const named = refused?.ok === false && refused.error === `Invalid modelRedirects: ${RULE}: target does not resolve to a model`;
  const sends = counts.codexAttempts + counts.stubReplies - before;
  steps.push({ step: "invalid_rule", ok: named && sends === 0, ...(named ? { rule: RULE } : {}), sends });
  return !probe.refused && steps.every(step => step.ok);
}

export async function runCheck(args: LiveArguments, out: Output, dryScenario?: DryScenario): Promise<boolean> {
  const steps: Step[] = [];
  const counts: Counts = { codexRequests: 0, codexAttempts: 0, stubReplies: 0 };
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  let scratch: string | undefined;
  let success = false;
  try {
    if (!await privateFolder(args.evidenceRoot)) { out("Use a private evidence directory."); return false; }
    for (const signal of SIGNALS) process.on(signal, interrupt);
    scratch = await mkdtemp(join(await realpath(tmpdir()), "subswitch-redirect-"));
    success = await exercise(args, scratch, steps, counts, out, stop.signal, dryScenario);
  } catch {
    out("The redirect check could not finish.");
  } finally {
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true }).catch(() => { success = false; });
    for (const signal of SIGNALS) process.off(signal, interrupt);
  }
  const date = new Date().toISOString().replaceAll(/[:.]/g, "-");
  const evidence = join(args.evidenceRoot, `redirect-live-${date}.json`);
  success &&= !stop.signal.aborted;
  const written = await writeFile(evidence, `${JSON.stringify({ schemaVersion: 2, mode: args.mode, success, ...counts, steps }, null, 2)}\n`,
    { mode: 0o600, flag: "wx" }).then(() => true, () => false);
  out(written ? `Evidence: ${evidence}` : "The check could not save evidence.");
  return success && written;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = (line: string) => { process.stdout.write(`${line}\n`); };
  process.exitCode = await main(process.argv.slice(2), { env: process.env, ask: askLine,
    stdinIsTTY: process.stdin.isTTY === true, stdoutIsTTY: process.stdout.isTTY === true,
    out, run: args => runCheck(args, out) });
}
