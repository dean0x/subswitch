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
import { closeWithCompletion, nativeProcess, type NativeProcessResult } from "./native-process.js";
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
export type DryScenario = "cap" | "extra-main-message" | "extra-continuation-message" | "extra-result" | "extra-text" |
  "unknown-option" | "developer-role";
type LogProof = { readonly model: typeof SOURCE; readonly redirect: typeof MARKER };
type Step = ({ readonly step: Turn } & Partial<LogProof> | {
  readonly step: "invalid_rule"; readonly rule?: typeof RULE; readonly sends: number;
}) & { readonly ok: boolean };
type Counts = { codexRequests: number; codexAttempts: number; stubReplies: number };
type Output = (line: string) => void;
/** A fixed class of child output. The report never holds the raw text. */
export type TextClass = "none" | "unknown_option" | "max_turns" | "auth" | "connection" | "model" | "api_error" | "other";
type Refusal = "auth" | "model" | "shape" | "provider";
type ChildDiagnostics = {
  readonly exit: number | null; readonly signal: string | null; readonly failure: string | null; readonly seconds: number;
  readonly stderr: TextClass; readonly result: TextClass; readonly subtype: string | null;
};
type ShapeRefusal = "body" | "user_text" | "prompt" | "order" | "agent_call" | "agent_result";
/** Counts of a refused body. The report never holds its text. */
export type ShapeFacts = {
  readonly messages: number; readonly roles: string; readonly text: number; readonly prompt: number; readonly reminder: number;
  readonly otherText: number; readonly toolUse: number; readonly toolResult: number; readonly otherBlocks: number;
};
type RelayDiagnostics = {
  messages: number; countTokens: number; other: number; readonly refused: Record<Refusal, number>; readonly statuses: number[];
  readonly shape: Record<ShapeRefusal, number>; firstShape: ShapeFacts | null; firstResult: ResultFacts | null;
};
type Diagnostics = { child: ChildDiagnostics | null; readonly relay: RelayDiagnostics };
const MAX_STATUSES = 16;
const CLASS_TEXT_LIMIT = 64 * 1024;
const TEXT_CLASSES: readonly (readonly [TextClass, RegExp])[] = [
  ["unknown_option", /unknown option|unknown argument|too many arguments|error: option/i],
  ["max_turns", /max[-_ ]?turns/i],
  ["auth", /not logged in|\/login|invalid api key|authenticat|unauthori[sz]ed|\b40[13]\b/i],
  ["connection", /ECONNREFUSED|ECONNRESET|EPERM|ENOTFOUND|connection error|fetch failed|socket|network|timed? ?out/i],
  ["model", /(?:invalid|unknown|unsupported|not available|not found)[^\n]{0,40}model|model[^\n]{0,40}(?:invalid|unknown|unsupported|not available|not found)/i],
  ["api_error", /api error|\b[45]\d\d\b/i],
];

export const classifyText = (text: string): TextClass => {
  const sample = text.slice(0, CLASS_TEXT_LIMIT);
  if (sample.trim() === "") return "none";
  return TEXT_CLASSES.find(([, pattern]) => pattern.test(sample))?.[0] ?? "other";
};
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

type Block = Record<string, unknown>;
const REMINDER_OPEN = "<system-reminder>";
const REMINDER_CLOSE = "</system-reminder>";
const AGENT_NOTE = /^agentId: /m;
const ASSISTANT_BLOCKS: ReadonlySet<unknown> = new Set(["text", "thinking", "redacted_thinking", "tool_use"]);
/** The probe forwards no request text over these sizes. */
const USER_TEXT_LIMIT = 64 * 1024;
const SYSTEM_TEXT_LIMIT = 32 * 1024;
const RESULT_TEXT_LIMIT = 4000;
const SUBTYPES: ReadonlySet<unknown> = new Set(["success", "error_max_turns", "error_during_execution"]);

const blocksOf = (content: unknown): readonly Block[] | undefined => {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) && content.every(isPlainObject) ? content : undefined;
};
const textOf = (block: Block): string | undefined =>
  block["type"] === "text" && typeof block["text"] === "string" ? block["text"] : undefined;

/**
 * Claude Code adds its own reminder blocks to user turns. Only the text outside them comes from the probe.
 * One linear pass. An open tag with no close tag makes the text unknown.
 */
export const ownText = (text: string): string | undefined => {
  let own = "";
  let at = 0;
  // Each pass moves `at` past one close tag, so the text length bounds the passes.
  for (let pass = 0; pass <= text.length; pass += 1) {
    const open = text.indexOf(REMINDER_OPEN, at);
    if (open === -1) return (own + text.slice(at)).trim();
    const close = text.indexOf(REMINDER_CLOSE, open + REMINDER_OPEN.length);
    if (close === -1) return undefined;
    own += text.slice(at, open);
    at = close + REMINDER_CLOSE.length;
  }
  return undefined;
};

/** The size of all user text in a request: text blocks and the text of tool results. */
const userTextSize = (messages: readonly Block[]): number => {
  let size = 0;
  for (const message of messages) {
    if (message["role"] !== "user") continue;
    for (const block of blocksOf(message["content"]) ?? []) {
      size += textOf(block)?.length ?? 0;
      if (block["type"] === "tool_result") {
        for (const part of blocksOf(block["content"]) ?? []) size += textOf(part)?.length ?? 0;
      }
    }
  }
  return size;
};

/** Claude Code adds one text-only system message after the prompt. It is not a probe turn. */
const turnsOf = (messages: readonly Block[]): readonly Block[] | undefined => {
  if (messages.some(message => message["role"] !== "user" && message["role"] !== "assistant" && message["role"] !== "system")) {
    return undefined;
  }
  const systems = messages.flatMap((message, index) => message["role"] === "system" ? [index] : []);
  if (systems.length > 1) return undefined;
  const [at] = systems;
  if (at !== undefined) {
    const firstUser = messages.findIndex(message => message["role"] === "user");
    const texts = blocksOf(messages[at]?.["content"])?.map(textOf);
    const size = texts?.reduce((total, text) => total + (text?.length ?? 0), 0) ?? 0;
    if (firstUser === -1 || at < firstUser || texts === undefined || texts.some(text => text === undefined) ||
      size > SYSTEM_TEXT_LIMIT) return undefined;
  }
  return messages.filter(message => message["role"] !== "system");
};

/**
 * A model reply can add its own words around the value. The value is random,
 * so text that holds it shows that the reply carries the value.
 */
type AnswerFit = "exact" | "contained" | "too_long" | "absent";
export const answerFit = (text: string, answer: string): AnswerFit => {
  const own = text.trim();
  if (own.length > RESULT_TEXT_LIMIT) return "too_long";
  if (own === answer) return "exact";
  return own.includes(answer) ? "contained" : "absent";
};
export const answerAccepted = (fit: AnswerFit): boolean => fit === "exact" || fit === "contained";

/** Closed facts about a refused Agent result. The report never holds its text. */
export type ResultFacts = {
  readonly results: number; readonly otherBlocks: number; readonly form: "string" | "array" | "other";
  readonly parts: number; readonly nonText: number; readonly isError: "absent" | "false" | "true" | "other"; readonly id: boolean;
  readonly answer: AnswerFit; readonly chars: number; readonly note: boolean;
};

export const checkResult = (input: unknown, callId: string, answer: string):
  { readonly ok: boolean; readonly facts: ResultFacts } | null => {
  const messages = Array.isArray(input) && input.every(isPlainObject) ? turnsOf(input) : undefined;
  if (messages === undefined) return null;
  let start = 0;
  messages.forEach((message, index) => { if (message["role"] === "assistant") start = index + 1; });
  const tail = messages.slice(start).map(message => message["role"] === "user" ? blocksOf(message["content"]) : undefined);
  if (tail.length === 0 || tail.some(blocks => blocks === undefined)) return null;
  const blocks = tail.flatMap(entry => entry ?? []);
  const results = blocks.filter(block => block["type"] === "tool_result");
  const [block] = results;
  // Next to the result, only reminder text is allowed.
  const reminderOnly = (other: Block): boolean => { const text = textOf(other); return text !== undefined && ownText(text) === ""; };
  const otherBlocks = blocks.filter(other => other !== block && !reminderOnly(other)).length;
  const content = block?.["content"];
  const parts = blocksOf(content) ?? [];
  // The result text is not stripped. Its whole size, the agentId note included, counts toward the limit.
  const texts = parts.map(textOf).filter(text => text !== undefined);
  const chars = texts.reduce((total, text) => total + text.length, 0);
  // Claude Code adds its agentId note after the answer, in the same block or in a new block.
  const joined = texts.map(text => text.trim()).filter(text => text !== "").join("\n");
  const noteAt = joined.search(AGENT_NOTE);
  const head = noteAt === -1 ? joined : joined.slice(0, noteAt);
  const isError = block?.["is_error"];
  const facts = { results: results.length, otherBlocks,
    form: typeof content === "string" ? "string" : Array.isArray(content) ? "array" : "other",
    parts: parts.length, nonText: parts.filter(part => textOf(part) === undefined).length,
    isError: isError === undefined ? "absent" : isError === false ? "false" : isError === true ? "true" : "other",
    id: block?.["tool_use_id"] === callId, answer: chars > RESULT_TEXT_LIMIT ? "too_long" : answerFit(head, answer),
    chars: Math.min(chars, 1_000_000), note: noteAt !== -1 } as const;
  const ok = facts.results === 1 && facts.otherBlocks === 0 && facts.form !== "other" && facts.nonText === 0 && facts.id &&
    (facts.isError === "absent" || facts.isError === "false") && answerAccepted(facts.answer);
  return { ok, facts };
};

export const shapeFacts = (parsed: unknown, prompts: readonly string[]): ShapeFacts | null => {
  if (!isPlainObject(parsed) || !Array.isArray(parsed["messages"])) return null;
  const facts = { messages: parsed["messages"].length, roles: "", text: 0, prompt: 0, reminder: 0, otherText: 0,
    toolUse: 0, toolResult: 0, otherBlocks: 0 };
  for (const message of parsed["messages"]) {
    const role = isPlainObject(message) ? message["role"] : undefined;
    if (facts.roles.length < 16) facts.roles += role === "user" ? "u" : role === "assistant" ? "a" : role === "system" ? "s" : "x";
    for (const block of (isPlainObject(message) ? blocksOf(message["content"]) : undefined) ?? []) {
      const text = textOf(block);
      if (text !== undefined) {
        facts.text += 1;
        if (text.includes(REMINDER_OPEN)) facts.reminder += 1;
        const own = ownText(text);
        if (own !== undefined && prompts.includes(own)) facts.prompt += 1;
        else if (own !== "") facts.otherText += 1;
      } else if (block["type"] === "tool_use") facts.toolUse += 1;
      else if (block["type"] === "tool_result") facts.toolResult += 1;
      else facts.otherBlocks += 1;
    }
  }
  return facts;
};

export const emptyRelay = (): RelayDiagnostics => ({ messages: 0, countTokens: 0, other: 0,
  refused: { auth: 0, model: 0, shape: 0, provider: 0 }, statuses: [],
  shape: { body: 0, user_text: 0, prompt: 0, order: 0, agent_call: 0, agent_result: 0 }, firstShape: null, firstResult: null });

export class Probe {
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

  constructor(private readonly counts: Counts, private readonly signal: AbortSignal, readonly relay: RelayDiagnostics) {}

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
    if (event === "request_complete" && fields?.path === "/v1/messages" && typeof fields.status === "number" &&
      this.relay.statuses.length < MAX_STATUSES) this.relay.statuses.push(fields.status);
    this.lastLog = event === "request_complete" && fields?.path === "/v1/messages" && fields.status === 200 &&
      fields.model === SOURCE && fields.redirect === MARKER && fields.route === `codex:messages:${TARGET}`
      ? { model: fields.model, redirect: fields.redirect } : undefined;
  } };

  /** The probe prompt of the user turns before the first assistant turn. */
  private promptOf(head: readonly Block[]): "main" | "child" | ShapeRefusal {
    const blocks = head.map(message => blocksOf(message["content"]));
    if (blocks.some(entry => entry === undefined)) return "user_text";
    const texts = blocks.flatMap(entry => entry ?? []).map(textOf);
    if (texts.some(text => text === undefined)) return "user_text";
    const stripped = texts.map(text => ownText(text ?? ""));
    if (stripped.some(text => text === undefined)) return "user_text";
    const own = stripped.filter(text => text !== "");
    if (own.length !== 1) return "prompt";
    return own[0] === this.mainPrompt ? "main" : own[0] === this.childPrompt ? "child" : "prompt";
  }

  identify(parsed: unknown): { readonly ok: true; readonly turn: Turn | "continuation" } |
    { readonly ok: false; readonly reason: ShapeRefusal } {
    const refuse = (reason: ShapeRefusal) => ({ ok: false, reason }) as const;
    const admit = (turn: Turn | "continuation") => ({ ok: true, turn }) as const;
    if (!isPlainObject(parsed) || parsed["model"] !== SOURCE || !Array.isArray(parsed["messages"]) ||
      !parsed["messages"].every(isPlainObject)) return refuse("body");
    const messages = turnsOf(parsed["messages"]);
    if (messages === undefined) return refuse("body");
    if (userTextSize(messages) > USER_TEXT_LIMIT) return refuse("user_text");
    const split = messages.findIndex(message => message["role"] === "assistant");
    const prompt = this.promptOf(split === -1 ? messages : messages.slice(0, split));
    if (split === -1) {
      if (prompt === "child") return this.started.has("main") && !this.started.has("subagent") ? admit("subagent") : refuse("order");
      if (prompt === "main") return this.started.has("main") ? refuse("order") : admit("main");
      return refuse(prompt);
    }
    if (prompt !== "main") return refuse(prompt === "child" ? "order" : prompt);
    const assistants = messages.filter(message => message["role"] === "assistant");
    const [assistant] = assistants;
    if (!this.started.has("subagent") || assistants.length !== 1 || assistant === undefined) return refuse("order");
    const content = blocksOf(assistant["content"]);
    const tools = content?.filter(block => block["type"] === "tool_use") ?? [];
    const [agent] = tools;
    if (content === undefined || content.some(block => !ASSISTANT_BLOCKS.has(block["type"])) || tools.length !== 1 ||
      agent === undefined || agent["name"] !== "Agent" || typeof agent["id"] !== "string" || !isPlainObject(agent["input"]) ||
      agent["input"]["subagent_type"] !== "redirect_probe" || agent["input"]["prompt"] !== this.childPrompt) return refuse("agent_call");
    const result = checkResult(messages, agent["id"], this.answer);
    if (result?.ok === true) return admit("continuation");
    this.relay.firstResult ??= result?.facts ?? null;
    return refuse("agent_result");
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
  const deny = (res: ServerResponse, reason: Refusal): void => {
    probe.refused = true;
    probe.relay.refused[reason] += 1;
    respondJson(res, 400, toAnthropicErrorBody("invalid_request_error", "The redirect probe refused the request."));
  };
  const blocked: ProviderHandler = { handleMessages: async (_req, res) => deny(res, "provider"),
    handleCountTokens: (_req, res) => deny(res, "provider") };
  const codex = deps.providers.codex;
  const server = createProxyServer({ ...deps, forwardAnthropic: anthropicStub(counts), providers: {
    codex: { ...codex, async handleMessages(req, res, raw, parsed, model) {
      if (req.headers.authorization !== `Bearer ${probe.localAuth}`) { deny(res, "auth"); return; }
      if (model !== TARGET) { deny(res, "model"); return; }
      const verdict = probe.identify(parsed);
      if (!verdict.ok) {
        probe.relay.shape[verdict.reason] += 1;
        probe.relay.firstShape ??= shapeFacts(parsed, [probe.mainPrompt, probe.childPrompt]);
        deny(res, "shape");
        return;
      }
      probe.observe(res, verdict.turn);
      await codex.handleMessages(req, res, raw, parsed, model);
    } }, together: blocked, kimi: blocked, cursor: blocked,
  } });
  server.prependListener("request", (req: IncomingMessage) => {
    const path = req.url?.split("?")[0];
    if (path === "/v1/messages") probe.relay.messages += 1;
    else if (path === "/v1/messages/count_tokens") probe.relay.countTokens += 1;
    else probe.relay.other += 1;
  });
  return server;
}

const childDiagnostics = (child: NativeProcessResult, result: Record<string, unknown> | undefined,
  elapsedMs: number): ChildDiagnostics => {
  const subtype = result?.["subtype"];
  const text = result?.["result"];
  return { exit: child.code, signal: child.signal, failure: child.failure ?? null, seconds: Math.round(elapsedMs / 1000),
    stderr: classifyText(child.stderr),
    result: result?.["is_error"] === true && typeof text === "string" ? classifyText(text) : "none",
    subtype: typeof subtype === "string" && SUBTYPES.has(subtype) ? subtype : subtype === undefined ? null : "other" };
};

async function exercise(args: LiveArguments, scratch: string, steps: Step[], counts: Counts, diagnostics: Diagnostics,
  out: Output, signal: AbortSignal, dryScenario?: DryScenario): Promise<boolean> {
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
  const probe = new Probe(counts, signal, diagnostics.relay);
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
    const started = Date.now();
    const child = await launch(probe, args, folder.value, home, port, signal, dryScenario);
    const result = objectFromJson(child.stdout);
    diagnostics.child = childDiagnostics(child, result, Date.now() - started);
    const answered = child.code === 0 && child.failure === undefined &&
      result?.["is_error"] === false && typeof result["result"] === "string" &&
      answerAccepted(answerFit(result["result"], probe.answer));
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
  const diagnostics: Diagnostics = { child: null, relay: emptyRelay() };
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  let scratch: string | undefined;
  let success = false;
  try {
    if (!await privateFolder(args.evidenceRoot)) { out("Use a private evidence directory."); return false; }
    for (const signal of SIGNALS) process.on(signal, interrupt);
    scratch = await mkdtemp(join(await realpath(tmpdir()), "subswitch-redirect-"));
    success = await exercise(args, scratch, steps, counts, diagnostics, out, stop.signal, dryScenario);
  } catch {
    out("The redirect check could not finish.");
  } finally {
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true }).catch(() => { success = false; });
    for (const signal of SIGNALS) process.off(signal, interrupt);
  }
  const date = new Date().toISOString().replaceAll(/[:.]/g, "-");
  const evidence = join(args.evidenceRoot, `redirect-live-${date}.json`);
  success &&= !stop.signal.aborted;
  const written = await writeFile(evidence, `${JSON.stringify({ schemaVersion: 3, mode: args.mode, success, ...counts, steps, diagnostics }, null, 2)}\n`,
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
