import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_PORT, loadConfig } from "../../src/config.js";
import type { Logger } from "../../src/logger.js";
import { isPlainObject } from "../../src/plain-object.js";
import type { ProviderHandler } from "../../src/provider-handler.js";
import { respondJson } from "../../src/provider-transport.js";
import { buildDeps, createProxyServer, listenServer, type ServerDeps } from "../../src/server.js";
import { askLine, confirmLive, freePort, parseArguments, prepareClientFolder, privateFolder,
  type GateIO, type LiveArguments } from "./live-check-shared.js";
import { closeWithCompletion, nativeProcess } from "./native-process.js";

const REPO = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const SOURCE = "claude-opus-5-5";
const TARGET = "gpt-6.2-sol";
const MARKER = `${SOURCE}->codex:${TARGET}`;
const RULE = `modelRedirects.${SOURCE}`;
const CODEX_URL = "https://chatgpt.com/backend-api/codex";
const CAP_PHRASE = "start the redirect live check: 2 Codex requests, no retries or refresh";
const TIMEOUT_MS = 90_000;
const MAX_BODY = 1024 * 1024;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
type Turn = "main" | "subagent";
type LogProof = { readonly model: typeof SOURCE; readonly redirect: typeof MARKER };
type Step = ({ readonly step: Turn } & Partial<LogProof> | { readonly step: "invalid_rule"; readonly rule?: typeof RULE }) & {
  readonly ok: boolean; readonly sends: number;
};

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

/** Local Responses frames for the fixed Agent call, its parent reply and the dry upstream. */
const reply = (content: { readonly text: string } | { readonly agentPrompt: string; readonly callId: string }): Response => {
  const id = randomUUID();
  const frames: Record<string, unknown>[] = [{ type: "response.created", response: { id, model: TARGET } }];
  if ("agentPrompt" in content) {
    const args = JSON.stringify({ subagent_type: "redirect_probe", description: "Run redirect probe", prompt: content.agentPrompt });
    const item = { type: "function_call", id, call_id: content.callId, name: "Agent" };
    frames.push(
      { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: id, output_index: 0, delta: args },
      { type: "response.output_item.done", output_index: 0, item: { ...item, arguments: args } },
    );
  } else {
    const item = { type: "message", id, role: "assistant" };
    frames.push(
      { type: "response.output_item.added", output_index: 0, item },
      { type: "response.output_text.delta", item_id: id, output_index: 0, delta: content.text },
      { type: "response.output_item.done", output_index: 0, item },
    );
  }
  frames.push({ type: "response.completed", response: { id, status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } });
  return new Response(frames.map(frame => `event: ${String(frame["type"])}\ndata: ${JSON.stringify(frame)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } });
};

const userText = (item: unknown, text: string): boolean => isPlainObject(item) && item["role"] === "user" &&
  Array.isArray(item["content"]) && item["content"].some((part: unknown) => isPlainObject(part) &&
    part["type"] === "input_text" && part["text"] === text);

/** The first text block holds the child reply. Later blocks can hold client usage data. */
export const childReturnedAnswer = (messages: unknown, callId: string, answer: string): boolean => {
  const last: unknown = Array.isArray(messages) ? messages.at(-1) : undefined;
  if (!isPlainObject(last) || last["role"] !== "user" || !Array.isArray(last["content"])) return false;
  return last["content"].some((block: unknown) => {
    if (!isPlainObject(block) || block["type"] !== "tool_result" || block["tool_use_id"] !== callId ||
      (block["is_error"] !== undefined && block["is_error"] !== false)) return false;
    const content = block["content"];
    const first: unknown = Array.isArray(content) ? content[0] : undefined;
    return content === answer || (isPlainObject(first) && first["type"] === "text" && first["text"] === answer);
  });
};

/** Only fixed prompts leave the relay. Do not send client context, tool definitions or tool results. */
class Probe {
  readonly mainAnswer = `main-${randomUUID()}`;
  readonly childAnswer = `child-${randomUUID()}`;
  readonly mainPrompt = `Reply with only the text ${this.mainAnswer}.`;
  readonly agentCallId = `call_${randomUUID()}`;
  readonly childPrompt = "Return the reply from the redirect probe.";
  get answer(): string { return this.step === "main" ? this.mainAnswer : this.childAnswer; }
  readonly parentPrompt = "Delegate once to redirect_probe and return its answer.";
  readonly localAuth = randomUUID();
  step: Turn | "invalid_rule" = "main";
  sends = 0;
  requests = 0;
  refused = false;
  logCount = 0;
  proof: LogProof | undefined;

  constructor(private readonly send: typeof fetch, private readonly signal: AbortSignal) {}

  readonly refusal = (): Response => {
    this.refused = true;
    return new Response(null, { status: 400 });
  };

  readonly transport: typeof fetch = async (url, init) => {
    if (this.signal.aborted || url !== `${CODEX_URL}/responses` || init?.method !== "POST" || this.refused) return this.refusal();
    const body = objectFromJson(init.body);
    if (body?.["model"] !== TARGET || !Array.isArray(body["input"])) return this.refusal();
    const input: unknown[] = body["input"];
    if (this.step === "main" && this.requests === 0 && input.some(item => userText(item, this.mainPrompt))) {
      this.requests += 1;
      return this.dispatch(init, this.mainPrompt);
    }
    if (this.step === "subagent") {
      if (this.requests === 0 && input.some(item => userText(item, this.parentPrompt))) {
        this.requests += 1;
        return reply({ agentPrompt: this.childPrompt, callId: this.agentCallId });
      }
      if (this.requests === 1 && input.some(item => userText(item, this.childPrompt))) {
        this.requests += 1;
        return this.dispatch(init, `Reply with only the text ${this.answer}.`);
      }
      if (this.requests === 2 && input.some(item => isPlainObject(item) &&
        item["type"] === "function_call_output" && item["call_id"] === this.agentCallId)) {
        this.requests += 1;
        return reply({ text: this.answer });
      }
    }
    return this.refusal();
  };

  private async dispatch(init: RequestInit, prompt: string): Promise<Response> {
    if (this.sends !== 0) return this.refusal();
    this.sends += 1;
    // A redirect or a 401 must not trigger another send or an OAuth call.
    const response = await this.send(`${CODEX_URL}/responses`, { ...init, redirect: "error", body: JSON.stringify({
      model: TARGET, instructions: "Reply in plain text.", input: [{ role: "user", content: prompt }],
      stream: true, store: false, reasoning: { effort: "low" }, include: ["reasoning.encrypted_content"],
    }) });
    if (response.ok) return response;
    if (response.body !== null) await response.body.cancel();
    return this.refusal();
  }

  readonly logger: Logger = { log: (_level, event, fields) => {
    if (event !== "request_complete" || fields?.path !== "/v1/messages") return;
    this.logCount += 1;
    if (fields.status !== 200 || fields.model !== SOURCE || fields.redirect !== MARKER ||
      fields.route !== `codex:messages:${TARGET}`) { this.refused = true; return; }
    if (this.step === "main" || (this.step === "subagent" && this.logCount === 2)) {
      this.proof = { model: fields.model, redirect: fields.redirect };
    }
  } };

  setStep(step: typeof this.step): void {
    this.step = step;
    this.sends = 0;
    this.requests = 0;
    this.logCount = 0;
    this.proof = undefined;
  }
}

const launch = async (probe: Probe, args: LiveArguments, folder: string, home: string, port: number, signal: AbortSignal) => {
  const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, CLAUDE_CONFIG_DIR: join(home, "config"),
    XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"), TMPDIR: join(home, "tmp"),
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_AUTH_TOKEN: probe.localAuth,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "256", CLAUDE_CODE_MAX_RETRIES: "0" };
  const parent = probe.step === "subagent";
  const prompt = parent ? probe.parentPrompt : probe.mainPrompt;
  if (args.mode === "dry-run") {
    return nativeProcess(process.execPath, ["--import", import.meta.resolve("tsx"),
      join(REPO, "e2e/gates/redirect-live-fake-client.mjs"), probe.step, prompt],
      { cwd: folder, env, timeoutMs: TIMEOUT_MS, signal });
  }
  const agents = JSON.stringify({ redirect_probe: { description: "Reply with a probe value.", model: "inherit",
    tools: [], prompt: "Reply with the exact probe value in the request. Use no tools." } });
  return nativeProcess("claude", ["--print", "--setting-sources", "", "--settings", '{"disableAllHooks":true}',
    "--disable-slash-commands", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
    "--no-session-persistence", "--permission-mode", "dontAsk",
    "--tools", parent ? "Agent,Read" : "", "--allowedTools", "Agent,Read(./package.json)",
    "--model", SOURCE, "--effort", "low", "--output-format", "json", "--agents", agents,
    "--max-turns", parent ? "2" : "1", "--", prompt], { cwd: folder, env, timeoutMs: TIMEOUT_MS, signal });
};

const configFile = async (scratch: string, port: number, authFile: string, invalid: boolean) => {
  const path = join(scratch, invalid ? "invalid.json" : "relay.json");
  await writeFile(path, JSON.stringify({ port, codexIngress: { enabled: false },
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

function probeServer(deps: ServerDeps, probe: Probe): Server {
  deps.forwardAnthropic.close?.();
  const deny = (_req: IncomingMessage, res: ServerResponse): void => {
    probe.refused = true;
    respondJson(res, 400, '{"error":{"message":"The redirect probe refused the request."}}');
  };
  const blocked: ProviderHandler = { handleMessages: async (req, res) => deny(req, res), handleCountTokens: deny };
  const codex = deps.providers.codex;
  return createProxyServer({ ...deps, forwardAnthropic: deny, providers: {
    codex: { ...codex, async handleMessages(req, res, raw, parsed, model) {
      if (req.headers.authorization !== `Bearer ${probe.localAuth}` || model !== TARGET ||
        !isPlainObject(parsed) || parsed["model"] !== SOURCE || (probe.step === "subagent" && probe.requests === 2 &&
        !childReturnedAnswer(parsed["messages"], probe.agentCallId, probe.childAnswer))) return deny(req, res);
      await codex.handleMessages(req, res, raw, parsed, model);
    } }, together: blocked, kimi: blocked,
  } });
}

async function exercise(args: LiveArguments, scratch: string, steps: Step[], out: Output, signal: AbortSignal): Promise<boolean> {
  const port = await freePort();
  if (port === DEFAULT_PORT) return false;
  const home = join(scratch, "home");
  await mkdir(join(home, "tmp"), { recursive: true, mode: 0o700 });
  const authFile = args.mode === "live" ? join(process.env["CODEX_HOME"] ?? join(homedir(), ".codex"), "auth.json")
    : join(scratch, "fabricated.json");
  const access = randomUUID();
  const probe = new Probe(args.mode === "live" ? fetch : async (_url, init) => {
    const headers = new Headers(init?.headers);
    return headers.get("authorization") === `Bearer ${access}` && headers.get("chatgpt-account-id") === "dry-run"
      ? reply({ text: probe.answer }) : probe.refusal();
  }, signal);
  if (args.mode === "dry-run") await writeFile(authFile, JSON.stringify({ tokens: {
    access_token: access, account_id: "dry-run", refresh_token: randomUUID(),
  } }), { mode: 0o600, flag: "wx" });
  if ((await lstat(authFile).catch(() => undefined))?.isFile() !== true) {
    out("The check needs a Codex CLI sign-in file.");
    return false;
  }

  const config = await configFile(scratch, port, authFile, false);
  if (!config.ok) return false;
  const options = { providerDeps: { codex: { fetch: probe.transport } } };
  const deps = buildDeps(config.value.config, probe.logger, options);
  if (!deps.ok) return false;
  const proxy = probeServer(deps.value, probe);
  if (!(await listenServer(proxy, port, "127.0.0.1")).ok) return false;
  try {
    for (const step of ["main", "subagent"] as const) {
      if (signal.aborted) return false;
      const folder = await prepareClientFolder(scratch, REPO);
      if (!folder.ok) return false;
      out(`Client folder: ${folder.value}`);
      probe.setStep(step);
      const child = await launch(probe, args, folder.value, home, port, signal);
      const result = objectFromJson(child.stdout);
      const answered = child.code === 0 && child.failure === undefined && isPlainObject(result) &&
        result["is_error"] === false && result["result"] === probe.answer;
      const ok = answered && !probe.refused && probe.sends === 1 && probe.proof !== undefined &&
        probe.logCount === (step === "main" ? 1 : 3);
      steps.push({ step, ok, sends: probe.sends, ...probe.proof });
      if (!ok) return false;
    }
  } finally {
    await close(proxy);
  }
  if (signal.aborted) return false;
  probe.setStep("invalid_rule");
  const invalid = await configFile(scratch, port, authFile, true);
  if (!invalid.ok) { steps.push({ step: "invalid_rule", ok: false, sends: probe.sends }); return false; }
  const refused = buildDeps(invalid.value.config, probe.logger, options);
  if (refused.ok) refused.value.forwardAnthropic.close?.();
  const named = !refused.ok && refused.error === `Invalid modelRedirects: ${RULE}: target does not resolve to a model`;
  const ok = named && probe.sends === 0 && !probe.refused;
  steps.push({ step: "invalid_rule", ok, ...(named ? { rule: RULE } : {}), sends: probe.sends });
  return ok;
}

export async function runCheck(args: LiveArguments, out: Output): Promise<boolean> {
  const steps: Step[] = [];
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  let scratch: string | undefined;
  let success = false;
  try {
    if (!await privateFolder(args.evidenceRoot)) { out("Use a private evidence directory."); return false; }
    for (const signal of SIGNALS) process.on(signal, interrupt);
    scratch = await mkdtemp(join(await realpath(tmpdir()), "subswitch-redirect-"));
    success = await exercise(args, scratch, steps, out, stop.signal);
  } catch {
    out("The redirect check could not finish.");
  } finally {
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true }).catch(() => { success = false; });
    for (const signal of SIGNALS) process.off(signal, interrupt);
  }
  const date = new Date().toISOString().replaceAll(/[:.]/g, "-");
  const evidence = join(args.evidenceRoot, `redirect-live-${date}.json`);
  success &&= !stop.signal.aborted;
  const written = await writeFile(evidence, `${JSON.stringify({ schemaVersion: 1, mode: args.mode, success, steps }, null, 2)}\n`,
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
