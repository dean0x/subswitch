import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { finished, Transform } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { AnthropicMessageSchema } from "../../src/anthropic-wire-types.js";
import { loadConfig, type Config, type LoadConfigResult } from "../../src/config.js";
import { CURSOR_FOLDERS } from "../../src/cursor-contract.js";
import { CURSOR_ERRORS, CURSOR_UNVERIFIED_BILLING, type CursorErrorCode } from "../../src/cursor-errors.js";
import { cursorBilling, isCursorPoolBilling } from "../../src/cursor-models.js";
import { cursorFieldTypes, type CursorFieldType, type CursorStreamRefusal, type CursorToolRefusal } from "../../src/cursor-stream.js";
import { CURSOR_EVENTS } from "../../src/provider-events.js";
import type { CursorProcess, CursorRunner } from "../../src/cursor-runner.js";
import { isReservedAnthropicName } from "../../src/models.js";
import { toAnthropicErrorBody, type ProxyError } from "../../src/errors.js";
import type { ProviderHandler } from "../../src/provider-handler.js";
import { respondJson } from "../../src/provider-transport.js";
import { err, ok, type Result } from "../../src/result.js";
import { buildDeps, closeProviders, createProxyServer, listenServer, liveCursorDeps } from "../../src/server.js";
import { askLine, claudeClientEnv, claudePrintArgs, gatedMain, prepareClientFolder, privateFolder,
  type LiveArguments, type MainIO as GateMainIO } from "./live-check-shared.js";
import { closeWithCompletion, nativeProcess, type NativeProcessResult } from "./native-process.js";

export const COOLDOWN_MS = 75_000;
export const RUN_TIMEOUT_MS = 90_000;
export const RUN_REPLY_BYTES = 256 * 1024;
export const START_CAPS = { run: 3, status: 3, "mcp-list": 3, "mcp-enable": 2 } as const;
export type StartCounts = { readonly [K in keyof typeof START_CAPS]: number };
/** `--paid-grok` mode: one included Grok run, one status check, one mcp list and one mcp enable. */
export const PAID_START_CAPS: StartCounts = { run: 1, status: 1, "mcp-list": 1, "mcp-enable": 1 };
export type StepOutcome = "passed" | "check_failed" | "start_cap" | "paid_counts_changed";
type UsageSource = "none" | "result" | "estimate_then_result";
const STEPS = ["plain_stream", "tool_round_trip", "paid_refusal"] as const;
const PAID_STEPS = ["paid_refusal", "paid_reply"] as const;
export type Step = (typeof STEPS)[number] | (typeof PAID_STEPS)[number];
type Steps = typeof STEPS | typeof PAID_STEPS;
interface ClaudeRequests { readonly messages: number; readonly countTokens: number }
/** Closed facts of the native client exit. Client text never enters the report. */
export interface ClientFacts {
  readonly failure: NativeProcessResult["failure"] | null;
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly answer: "none" | "result" | "error_result";
}
type RefusalReason = "auth" | "endpoint" | "loopback_cap" | "claude_cap" | "admission_cap" | "after_stop" | "body" | "status";
/** Closed facts of a request body: no text, no IDs. */
export interface BodyShape {
  readonly stream: "true" | "false" | "absent" | "other";
  readonly messages: number;
  readonly roles: readonly ("user" | "assistant" | "system" | "other")[];
  readonly blocks: { readonly text: number; readonly toolUse: number; readonly toolResult: number; readonly other: number };
}
/** Loopback requests that the relay refused for this step. `first` names the first refusal; `shape` is the first refused body. */
export interface Refusals {
  readonly auth: number;
  readonly relay: number;
  readonly first: RefusalReason | null;
  readonly shape: BodyShape | null;
}
type ReplyCheck = "reply_shape" | "extra_tool" | "plain_stop" | "tool_stop" | "read_input" | "read_path";
type DeclaredType = "integer" | "number" | "string" | "boolean";
/** The Read input keys that Claude Code's request defines besides `file_path`, with their declared JSON types. */
type ReadSchema = Readonly<Record<string, DeclaredType>>;
/**
 * The Read call that the relay built from the CLI call: the type class of each input field, the extra keys that
 * Claude Code's Read tool defines, and whether `file_path` is the exact package file. It never holds a value.
 */
export interface ReadInputFact {
  readonly fields: Readonly<Record<string, CursorFieldType>>;
  readonly schema: ReadSchema;
  readonly exactPath: boolean;
}
/**
 * Closed facts of the Cursor route in one step. `legEvent` is the fixed event of the first leg failure,
 * `replyCheck` the probe reply check that refused, `toolRefusal` the stream path that refused a CLI tool event, and
 * `streamRefusal` the stream check that ended a run with `run_failed`.
 */
export interface Diagnosis {
  readonly cursorRequests: number;
  readonly legEvent: string | null;
  readonly replyCheck: ReplyCheck | null;
  readonly toolRefusal: CursorToolRefusal | null;
  readonly streamRefusal: CursorStreamRefusal | null;
  readonly readInput: ReadInputFact | null;
  readonly continuation: ContinuationFact | null;
  /** The closed shape of each admitted paid-step request, in order. */
  readonly paidRequests: readonly BodyShape[];
}
const LEG_EVENTS: ReadonlySet<string> = new Set(Object.values(CURSOR_EVENTS));
const noDiagnosis = (): Diagnosis => ({ cursorRequests: 0, legEvent: null, replyCheck: null, toolRefusal: null, streamRefusal: null,
  readInput: null, continuation: null, paidRequests: [] });
interface StepReport {
  readonly step: Step;
  readonly outcome: StepOutcome;
  readonly cliStarts: StartCounts;
  /** The closed exit facts of each CLI process that ended in this step, in order. */
  readonly cliExits: readonly CliExit[];
  readonly claudeRequests: ClaudeRequests;
  readonly usageSource: UsageSource;
  readonly client: ClientFacts | null;
  readonly refusals: Refusals;
  readonly diagnosis: Diagnosis;
}
/** `paidGrok` selects the `--paid-grok` mode with one included Grok run. */
export interface CursorArguments extends LiveArguments { readonly paidGrok: boolean }
export type MainIO = Omit<GateMainIO, "run"> & {
  readonly run: (args: CursorArguments) => Promise<boolean>;
  readonly wait: (ms: number) => Promise<boolean>;
  readonly clientReady: () => Promise<boolean>;
};

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const MCP_ENTRY = join(ROOT, "dist/cursor-mcp.js");
const FAKE_CLIENT = fileURLToPath(new URL("./cursor-live-fake-client.ts", import.meta.url));
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const POOL_MODEL = "cursor:composer";
const GROK_ID = "grok-4.7-high";
const REFUSAL_MODEL = "cursor:subswitch-probe-unknown-model";
const PLAIN_ASK = "Reply with the single word ready.";
const TOOL_ASK = "Call the Read tool of the subswitch_cursor_bridge MCP server once. Set its file_path argument to the absolute path of package.json in Claude Code's working directory. Use no other argument. Use no built-in tool. Return only the name field.";
const MAX_OUTPUT_TOKENS = 256;
const MAX_CLAUDE_REQUESTS = 8;
const MAX_LOOPBACK_REQUESTS = 24;
const noStarts = (): StartCounts => ({ run: 0, status: 0, "mcp-list": 0, "mcp-enable": 0 });
const noClaudeRequests = (): ClaudeRequests => ({ messages: 0, countTokens: 0 });
const noRefusals = (): Refusals => ({ auth: 0, relay: 0, first: null, shape: null });
const MAX_SHAPE_ITEMS = 64;
const VERSION_TIMEOUT_MS = 10_000;
const usage = { plain_stream: "result", tool_round_trip: "estimate_then_result", paid_refusal: "none", paid_reply: "result" } as const;
const expectedRuns = { plain_stream: 1, tool_round_trip: 3, paid_reply: 1 } as const;
/** Claude Code can retry a refused request. Admit at most three retries in the refusal step and none in the Grok reply. */
const admittedRequests = { plain_stream: 1, tool_round_trip: 2, paid_refusal: 4, paid_reply: 1 } as const;
const totalAdmittedRequests = (steps: Steps): number => steps.reduce((total, step) => total + admittedRequests[step], 0);
const perRun = `${RUN_REPLY_BYTES / 1024} KiB and ${RUN_TIMEOUT_MS / 1000} s per run`;
export const LIVE_PHRASE = `start the Cursor live check: ${totalAdmittedRequests(STEPS)} admitted Claude requests, ` +
  `${START_CAPS.run} CLI runs, ${START_CAPS.status} status checks, ${START_CAPS["mcp-list"]} mcp lists, ` +
  `${START_CAPS["mcp-enable"]} mcp enables, ${perRun}, no paid models`;
export const PAID_LIVE_PHRASE = `start the Cursor paid check: ${totalAdmittedRequests(PAID_STEPS)} admitted Claude requests, ` +
  `${PAID_START_CAPS.run} CLI run on included model ${GROK_ID}, ${PAID_START_CAPS.status} status check, ` +
  `${PAID_START_CAPS["mcp-list"]} mcp lists, ${PAID_START_CAPS["mcp-enable"]} mcp enables, ${perRun}, local cutoffs only, no provider limit`;
const PAID_FLAG = "--paid-grok";
const stepsOf = ({ paidGrok }: CursorArguments): Steps => paidGrok ? PAID_STEPS : STEPS;
const modelFor = (step: Step): string => {
  if (step === "paid_refusal") return REFUSAL_MODEL;
  if (step === "paid_reply") return `cursor:${GROK_ID}`;
  return POOL_MODEL;
};

/** Both modes verify refusal. Only `--paid-grok` selects the included Grok run. */
export const main = (args: readonly string[], io: MainIO): Promise<number> => {
  const flags = args.filter((arg) => arg === PAID_FLAG).length;
  if (flags > 1) {
    io.out(JSON.stringify({ success: false, code: "invalid_input" }));
    return Promise.resolve(2);
  }
  const paidGrok = flags === 1;
  return gatedMain(args.filter((arg) => arg !== PAID_FLAG), { ...io, run: (parsed) => io.run({ ...parsed, paidGrok }) },
    paidGrok ? PAID_LIVE_PHRASE : LIVE_PHRASE, async () => {
      if (!await io.clientReady()) return err("claude_unavailable");
      return (await io.wait(COOLDOWN_MS)) ? ok(undefined) : err("cooldown_interrupted");
    });
};

/** Start `claude --version` with the PATH of the live steps. It makes no model request. */
export async function claudeReady(run: typeof nativeProcess = nativeProcess): Promise<boolean> {
  try {
    const version = await run("claude", ["--version"], { cwd: ROOT, env: { PATH: process.env["PATH"] },
      timeoutMs: VERSION_TIMEOUT_MS, maxBytes: 4096 });
    return version.failure === undefined && version.code === 0;
  } catch {
    return false;
  }
}

export function clientFacts(child: NativeProcessResult): ClientFacts {
  const reply = nativeAnswer.safeParse(parse(child.stdout));
  const answer = !reply.success ? "none" : reply.data.is_error ? "error_result" : "result";
  return { failure: child.failure ?? null, code: child.code, signal: child.signal, answer };
}

export function preflight(userConfig: Result<LoadConfigResult, ProxyError>, mcpEntry: boolean,
  { paidGrok = false, billing = cursorBilling }: { readonly paidGrok?: boolean; readonly billing?: typeof cursorBilling } = {}):
  Result<void, "user_config_invalid" | "user_config_has_cursor_block" | "mcp_entry_missing" | "grok_not_in_pool"> {
  if (!userConfig.ok) return err("user_config_invalid");
  if (userConfig.value.configuredProviders.has("cursor")) return err("user_config_has_cursor_block");
  if (!mcpEntry) return err("mcp_entry_missing");
  if (paidGrok && !isCursorPoolBilling(billing(GROK_ID))) return err("grok_not_in_pool");
  return ok(undefined);
}

export function probeConfig(config: Config): Config {
  return { ...config, providers: { ...config.providers, cursor: { ...config.providers.cursor,
    allowPaidModels: false, requestTimeoutMs: RUN_TIMEOUT_MS, maxRunOutputTokens: MAX_OUTPUT_TOKENS } } };
}

/** The `--paid-grok` config: the base bounds, with paid models allowed for this run only. */
export function paidProbeConfig(config: Config): Config {
  const base = probeConfig(config);
  return { ...base, providers: { ...base.providers, cursor: { ...base.providers.cursor, allowPaidModels: true } } };
}

export const promptAllowed = (bytes: number): Result<void, "input_over_cap"> =>
  bytes <= 64 * 1024 ? ok(undefined) : err("input_over_cap");

const isCounted = (kind: string): kind is keyof StartCounts => Object.hasOwn(START_CAPS, kind);

export type StderrClass = "empty" | "unknown_model" | "sign_in" | "usage_limit" | "other";
/** Closed facts of one Cursor CLI exit. CLI text never enters the report. */
export interface CliExit {
  readonly kind: keyof StartCounts;
  readonly failure: CursorErrorCode | null;
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: SizeClass | "not_metered";
  readonly stderr: StderrClass | "unread";
}
const SIGN_IN_TEXT = /\b(?:log ?in|sign ?in|logged (?:in|out)|authenticat\w*|unauthori[sz]ed|api key)\b/i;
const USAGE_TEXT = /\b(?:usage limit|rate limit|quota|too many requests|limit reached)\b/i;
/** Map CLI stderr to a fixed class. The text itself is never kept. */
export function stderrClass(stderr: Buffer): StderrClass {
  if (stderr.byteLength === 0) return "empty";
  const text = stderr.toString("utf8");
  if (text.startsWith("Cannot use this model:")) return "unknown_model";
  if (SIGN_IN_TEXT.test(text)) return "sign_in";
  return USAGE_TEXT.test(text) ? "usage_limit" : "other";
}

/** Meter raw Cursor CLI stdout for each inference run, before the NDJSON parser. */
function boundRunReply(child: CursorProcess, meter: { bytes: number }): CursorProcess {
  let bytes = 0;
  const stdout = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.byteLength;
      meter.bytes = bytes;
      if (bytes <= RUN_REPLY_BYTES) { done(null, chunk); return; }
      stop();
      done(new Error("reply_bytes"));
    },
  });
  const timer = setTimeout(() => { stop(); stdout.destroy(new Error("reply_timeout")); }, RUN_TIMEOUT_MS);
  timer.unref();
  const stop = (): void => { clearTimeout(timer); child.killGroup(); };
  void child.exited.then(() => clearTimeout(timer));
  finished(child.stdout, { writable: false }, (error) => { if (error) stdout.destroy(error); });
  stdout.on("error", () => {});
  child.stdout.pipe(stdout);
  // Discard the rest without closing the pipe before the child can exit on SIGTERM.
  stdout.once("close", () => child.stdout.resume());
  return { ...child, stdout };
}

/** The Cursor registry calls this wrapper after its own admission checks and before spawn. */
export function cappedStarts(inner: CursorRunner, canStart: () => boolean = () => true, caps: StartCounts = START_CAPS) {
  let counts = noStarts();
  let capped = false;
  const exits: CliExit[] = [];
  const record = (kind: keyof StartCounts, child: CursorProcess, meter?: { bytes: number }): void => {
    void Promise.all([child.exited, child.stderr]).then(([exit, stderr]) => {
      exits.push({ kind, failure: exit.ok ? null : exit.error, code: exit.ok ? exit.value.code : null,
        signal: exit.ok ? exit.value.signal : null, stdout: meter === undefined ? "not_metered" : sizeClass(meter.bytes),
        stderr: stderr.ok ? stderrClass(stderr.value) : "unread" });
    });
  };
  const runner: CursorRunner = {
    start: (form) => {
      const { kind } = form;
      if (capped || !canStart() || !isCounted(kind) || counts[kind] >= caps[kind]) {
        capped = true;
        return err("run_failed");
      }
      counts = { ...counts, [kind]: counts[kind] + 1 };
      const started = inner.start(form);
      if (!started.ok) return started;
      if (kind !== "run") { record(kind, started.value); return started; }
      const meter = { bytes: 0 };
      record(kind, started.value, meter);
      return ok(boundRunReply(started.value, meter));
    },
  };
  return { runner, counts: () => counts, capped: () => capped, exits: (): readonly CliExit[] => [...exits] };
}

interface StepResult {
  readonly passed: boolean;
  readonly claudeRequests: ClaudeRequests;
  readonly client: ClientFacts | null;
  readonly refusals: Refusals;
  readonly diagnosis: Diagnosis;
}
export async function exercise(start: (step: Step) => Promise<StepResult>, ledger: Pick<ReturnType<typeof cappedStarts>, "counts" | "capped" | "exits">,
  steps: Steps = STEPS):
  Promise<readonly StepReport[]> {
  const report: StepReport[] = [];
  for (const step of steps) {
    const before = ledger.counts();
    const exitsBefore = ledger.exits().length;
    const { passed, claudeRequests, client, refusals, diagnosis } = await start(step);
    const after = ledger.counts();
    let outcome: StepOutcome = "passed";
    if (step === "paid_refusal" && Object.keys(START_CAPS).some((kind) => isCounted(kind) && before[kind] !== after[kind])) {
      outcome = "paid_counts_changed";
    } else if (ledger.capped()) outcome = "start_cap";
    else if (!passed || (step !== "paid_refusal" && after.run !== expectedRuns[step])) outcome = "check_failed";
    report.push({ step, outcome, cliStarts: after, cliExits: ledger.exits().slice(exitsBefore), claudeRequests,
      usageSource: outcome === "passed" ? usage[step] : "none",
      client, refusals, diagnosis });
    if (outcome !== "passed") break;
  }
  return report;
}

const streamRequest = z.object({ stream: z.literal(true), messages: z.array(AnthropicMessageSchema) });
type Messages = z.infer<typeof streamRequest>["messages"];
const readUse = z.object({ type: z.literal("tool_use"), name: z.literal("Read"), id: z.string(),
  input: z.record(z.string(), z.unknown()) });
const MAX_READ_KEYS = 16;
const NAME_LIKE = /^[A-Za-z0-9_.:-]{1,64}$/;
const DECLARED: ReadonlySet<string> = new Set<DeclaredType>(["integer", "number", "string", "boolean"]);
const readTool = z.object({ tools: z.array(z.unknown()).max(256) });
const readSchemaTool = z.object({ name: z.literal("Read"), input_schema: z.object({ properties: z.record(z.string(), z.unknown()) }) });

/** The extra Read keys and declared types from the request's Read tool. A key with another declared type is left out. */
export function readSchemaOf(body: unknown): ReadSchema {
  const tools = readTool.safeParse(body);
  const read = (tools.success ? tools.data.tools : []).map((tool) => readSchemaTool.safeParse(tool)).find(({ success }) => success);
  const properties = read?.data?.input_schema.properties ?? {};
  const entries = Object.entries(properties).filter(([name]) => name !== "file_path" && NAME_LIKE.test(name)).slice(0, MAX_READ_KEYS)
    .flatMap(([name, value]): [string, DeclaredType][] => {
      const type = isRecord(value) ? value["type"] : undefined;
      return typeof type === "string" && DECLARED.has(type) ? [[name, type as DeclaredType]] : [];
    });
  return Object.fromEntries(entries);
}

const declaredMatch = (type: DeclaredType, value: unknown): boolean => {
  switch (type) {
    case "integer": return Number.isSafeInteger(value);
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "string": return typeof value === "string" && value.length <= 4096;
    case "boolean": return typeof value === "boolean";
    default: {
      const exhaustive: never = type;
      return exhaustive;
    }
  }
};

/** Accept extra Read keys only when the request's Read tool defines them with a matching type, and the path is exact. */
export function readInputCheck(input: Readonly<Record<string, unknown>>, schema: ReadSchema, folder: string):
  { readonly fact: ReadInputFact; readonly check: "read_input" | "read_path" | null } {
  const path = input["file_path"];
  const exactPath = path === "./package.json" || path === join(folder, "package.json");
  const fact = { fields: cursorFieldTypes(input, ["file_path"]), schema, exactPath };
  const extrasDefined = Object.entries(input).every(([name, value]) => name === "file_path" ||
    (Object.hasOwn(schema, name) && declaredMatch(schema[name] as DeclaredType, value)));
  const check = typeof path !== "string" || !extrasDefined ? "read_input" : exactPath ? null : "read_path";
  return { fact, check };
}
const textBlock = z.object({ type: z.literal("text"), text: z.string() });
const readResult = z.object({ type: z.literal("tool_result"), tool_use_id: z.string(), is_error: z.literal(false).optional(),
  content: z.union([z.string(), z.tuple([textBlock])]) });
const nativeAnswer = z.object({ is_error: z.boolean(), result: z.string() });
const cursorReply = z.object({ stop_reason: z.enum(["end_turn", "tool_use", "max_tokens"]),
  content: z.array(z.record(z.string(), z.unknown())) });
const parse = (text: string): unknown => {
  try { return JSON.parse(text); } catch { return undefined; }
};

const blocksOf = (message: z.infer<typeof AnthropicMessageSchema> | undefined): readonly Record<string, unknown>[] =>
  Array.isArray(message?.content) ? message.content : [];

const REMINDER_OPEN = "<system-reminder>";
/**
 * The raw file, or every file line numbered from 1 as `N<tab>` or `N→` with optional padding. Claude Code numbers each
 * line of `text.split("\n")`, so a file that ends with a newline can also show one last numbered line with no text.
 */
const readMatches = (text: string, pkg: string): boolean => {
  if (text === pkg) return true;
  const lines = pkg.split("\n");
  const forms = pkg.endsWith("\n") ? [lines, lines.slice(0, -1)] : [lines];
  const actual = text.replace(/\n$/, "").split("\n");
  return forms.some((expected) => actual.length === expected.length && expected.every((line, i) => {
    const numbered = actual[i]?.trimStart();
    return numbered === `${i + 1}\t${line}` || numbered === `${i + 1}→${line}`;
  }));
};

const MAX_RESULT_LINES = 100_000;
const NUMBER_PREFIX = /^(\s*)(\d{1,9})(\t|→)?/;
/** The closed facts of a Read result text. Counts and classes only, never a value. */
export interface ResultTextFact {
  readonly resultLines: number;
  readonly fileLines: number;
  readonly numbered: boolean;
  readonly numberFormat: "tab" | "arrow" | "other" | "none";
  readonly padded: boolean;
  readonly leadingExtra: number | null;
  readonly trailingExtra: number | null;
  readonly reminder: boolean;
  readonly fileInText: boolean;
}

export function resultTextFact(text: string, pkg: string): ResultTextFact {
  const lines = text.replace(/\n$/, "").split("\n", MAX_RESULT_LINES);
  const file = pkg.replace(/\n$/, "").split("\n", MAX_RESULT_LINES);
  const first = lines.find((line) => NUMBER_PREFIX.test(line)) ?? "";
  const prefix = NUMBER_PREFIX.exec(first);
  const separator = prefix?.[3];
  const numberFormat = prefix === null ? "none" : separator === "\t" ? "tab" : separator === "→" ? "arrow" : "other";
  const strip = (line: string): string => numberFormat === "tab" || numberFormat === "arrow" ?
    line.replace(/^\s*\d{1,9}(?:\t|→)/, "") : line;
  const stripped = lines.map(strip);
  const start = stripped.indexOf(file[0] ?? "");
  let matched = 0;
  while (start >= 0 && matched < file.length && stripped[start + matched] === file[matched]) matched++;
  const fileInText = start >= 0 && matched === file.length;
  return {
    resultLines: lines.length, fileLines: file.length,
    numbered: prefix !== null && lines.every((line) => line.trim() === "" || NUMBER_PREFIX.test(line)),
    numberFormat, padded: (prefix?.[1] ?? "").length > 0,
    leadingExtra: fileInText ? start : null, trailingExtra: fileInText ? lines.length - start - file.length : null,
    reminder: text.includes(REMINDER_OPEN), fileInText,
  };
}

const isTextOnly = (message: Messages[number]): boolean =>
  typeof message.content === "string" || message.content.every((block) => block["type"] === "text");

const isTextTurn = (message: Messages[number]): boolean =>
  (message.role === "user" || message.role === "system") && isTextOnly(message);

/**
 * A first turn holds user and system text messages, at least one user message. Claude Code can send a reminder
 * message before the prompt and a system message after it.
 */
export const isOpening = (messages: Messages): boolean =>
  messages.some(({ role }) => role === "user") && messages.every(isTextTurn);

const REMINDER_CLOSE = "</system-reminder>";
const MAX_REMINDER_CHARS = 8192;
const isReminder = (text: string): boolean => text.trimStart().startsWith(REMINDER_OPEN);

/** The text before one trailing reminder block of at most 8 KiB, or undefined when the text does not end with one. */
const beforeReminder = (text: string): string | undefined => {
  const end = text.trimEnd();
  const at = end.lastIndexOf(REMINDER_OPEN);
  const block = end.slice(at);
  if (at < 0 || block.length > MAX_REMINDER_CHARS || block.indexOf(REMINDER_CLOSE) !== block.length - REMINDER_CLOSE.length) return undefined;
  return end.slice(0, at).replace(/\n+$/, "");
};

type ResultText = "file" | "file_reminder" | "other";
/** Claude Code's Read result is the numbered file; it can end with one reminder block. */
const resultText = (text: string, pkg: string): ResultText => {
  if (readMatches(text, pkg)) return "file";
  const body = beforeReminder(text);
  return body !== undefined && readMatches(body, pkg) ? "file_reminder" : "other";
};
const resultTextOf = (content: z.infer<typeof readResult>["content"]): string => typeof content === "string" ? content : content[0].text;

export type ContinuationCheck = "roles" | "opening" | "later_turn" | "tool_count" | "assistant_blocks" | "read_call" |
  "result_shape" | "result_order" | "read_input" | "result_id" | "result_text";

/**
 * The first turn, one assistant Read call with only text or thinking blocks beside it, then a user message with its
 * one result first and only text after it, then optional user or system text messages. The Read call passes
 * readInputCheck with the Read schema of the first request; the result is the whole file, with or without one
 * trailing reminder block. Return the first check that fails, or null.
 */
export function continuationCheck(messages: Messages, folder: string, pkg: string, schema: ReadSchema = {}): ContinuationCheck | null {
  const at = messages.findLastIndex(({ role }) => role === "assistant");
  const assistant = messages[at];
  const [user, ...later] = messages.slice(at + 1);
  if (at < 1 || assistant === undefined || user?.role !== "user") return "roles";
  if (!isOpening(messages.slice(0, at))) return "opening";
  if (!later.every(isTextTurn)) return "later_turn";
  const calls = blocksOf(assistant).filter((block) => block["type"] === "tool_use");
  const others = blocksOf(assistant).filter((block) => block["type"] !== "tool_use");
  if (calls.length !== 1) return "tool_count";
  if (!others.every((block) => block["type"] === "text" || block["type"] === "thinking" || block["type"] === "redacted_thinking")) {
    return "assistant_blocks";
  }
  const call = readUse.safeParse(calls[0]);
  if (!call.success) return "read_call";
  const [first, ...rest] = blocksOf(user);
  const result = readResult.safeParse(first);
  if (!result.success) return "result_shape";
  if (!rest.every((block) => block["type"] === "text")) return "result_order";
  if (readInputCheck(call.data.input, schema, folder).check !== null) return "read_input";
  if (result.data.tool_use_id !== call.data.id) return "result_id";
  return resultText(resultTextOf(result.data.content), pkg) === "other" ? "result_text" : null;
}

export const isReadContinuation = (messages: Messages, folder: string, pkg: string, schema: ReadSchema = {}): boolean =>
  continuationCheck(messages, folder, pkg, schema) === null;

type SizeClass = "empty" | "under_1k" | "under_64k" | "larger";
const sizeClass = (bytes: number): SizeClass => bytes === 0 ? "empty" : bytes < 1024 ? "under_1k" : bytes < 65_536 ? "under_64k" : "larger";
type BlockKind = "text" | "tool_use" | "tool_result" | "thinking" | "redacted_thinking" | "other";
const BLOCK_KINDS: ReadonlySet<string> = new Set<BlockKind>(["text", "tool_use", "tool_result", "thinking", "redacted_thinking"]);
/** A tool result: its content form, its block count, the size class of its text, its is_error form and its text class. */
export interface ResultFact {
  readonly form: "string" | "blocks" | "absent" | "other";
  readonly blocks: number;
  readonly size: SizeClass;
  readonly isError: "absent" | "false" | "true" | "other";
  readonly text: ResultText;
  /** Set when the result has exactly one text. */
  readonly detail: ResultTextFact | null;
}
export interface BlockFact {
  readonly kind: BlockKind;
  readonly reminder: boolean | null;
  readonly result: ResultFact | null;
}
export interface MessageFact {
  readonly role: BodyShape["roles"][number];
  readonly blocks: readonly BlockFact[];
}
/** The first continuation request: the failed check and, per message, its block kinds in order. It never holds a value. */
export interface ContinuationFact {
  readonly check: ContinuationCheck | null;
  readonly messages: readonly MessageFact[];
}

const resultFact = (block: Readonly<Record<string, unknown>>, pkg: string): ResultFact => {
  const content = block["content"];
  const parts = Array.isArray(content) ? content : [];
  const texts = typeof content === "string" ? [content] :
    parts.flatMap((part) => isRecord(part) && typeof part["text"] === "string" ? [part["text"]] : []);
  const text = texts.join("");
  const error = block["is_error"];
  return {
    form: typeof content === "string" ? "string" : Array.isArray(content) ? "blocks" : content === undefined ? "absent" : "other",
    blocks: parts.length, size: sizeClass(Buffer.byteLength(text)),
    isError: error === undefined ? "absent" : error === false ? "false" : error === true ? "true" : "other",
    text: texts.length === 1 ? resultText(text, pkg) : "other",
    detail: texts.length === 1 ? resultTextFact(text, pkg) : null,
  };
};

const blockFact = (block: unknown, pkg: string): BlockFact => {
  const record = isRecord(block) ? block : {};
  const type = record["type"];
  const kind: BlockKind = typeof type === "string" && BLOCK_KINDS.has(type) ? type as BlockKind : "other";
  const text = record["text"];
  return { kind, reminder: kind === "text" && typeof text === "string" ? isReminder(text) : null,
    result: kind === "tool_result" ? resultFact(record, pkg) : null };
};

export function continuationFact(body: unknown, folder: string, pkg: string, schema: ReadSchema): ContinuationFact {
  const record = isRecord(body) ? body : {};
  const list = Array.isArray(record["messages"]) ? record["messages"] : [];
  const messages = list.slice(0, MAX_SHAPE_ITEMS).map((message): MessageFact => {
    const entry = isRecord(message) ? message : {};
    const content = entry["content"];
    const blocks: readonly unknown[] = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
    return { role: roleClass(entry["role"]), blocks: blocks.slice(0, MAX_SHAPE_ITEMS).map((block) => blockFact(block, pkg)) };
  });
  const parsed = streamRequest.safeParse(body);
  return { check: parsed.success ? continuationCheck(parsed.data.messages, folder, pkg, schema) : "roles", messages };
}

interface Session {
  readonly step: Step;
  readonly key: string;
  claimed: number;
  replies: number;
  failed: boolean;
  capped: boolean;
  claudeRequests: ClaudeRequests;
  refusals: Refusals;
  legEvent: string | null;
  requestLegEvent: string | null;
  replyCheck: ReplyCheck | null;
  toolRefusal: CursorToolRefusal | null;
  streamRefusal: CursorStreamRefusal | null;
  readSchema: ReadSchema;
  readInput: ReadInputFact | null;
  continuation: ContinuationFact | null;
  paidRequests: BodyShape[];
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const roleClass = (role: unknown): BodyShape["roles"][number] =>
  role === "user" || role === "assistant" || role === "system" ? role : "other";

export function bodyShape(body: unknown): BodyShape {
  const record = isRecord(body) ? body : {};
  const value = record["stream"];
  const stream = value === true ? "true" : value === false ? "false" : value === undefined ? "absent" : "other";
  const messages = Array.isArray(record["messages"]) ? record["messages"] : [];
  const blocks = { text: 0, toolUse: 0, toolResult: 0, other: 0 };
  const roles: BodyShape["roles"][number][] = [];
  for (const message of messages.slice(0, MAX_SHAPE_ITEMS)) {
    const entry = isRecord(message) ? message : {};
    roles.push(roleClass(entry["role"]));
    const content = entry["content"];
    const list: readonly unknown[] = typeof content === "string" ? [{ type: "text" }] : Array.isArray(content) ? content : [];
    for (const block of list.slice(0, MAX_SHAPE_ITEMS)) {
      const type = isRecord(block) ? block["type"] : undefined;
      if (type === "text") blocks.text++;
      else if (type === "tool_use") blocks.toolUse++;
      else if (type === "tool_result") blocks.toolResult++;
      else blocks.other++;
    }
  }
  return { stream, messages: messages.length, roles, blocks };
}

const refuse = (res: ServerResponse): void => respondJson(res, 400,
  toAnthropicErrorBody("invalid_request_error", "The live check refused this request."), { "x-should-retry": "false" });
const endpoint = (req: IncomingMessage): string | undefined => req.url?.split("?", 1)[0];

/** Check the native client's sequence on the relay side. Never forward a side request upstream. */
function controlClient(folder: string, pkg: string) {
  let current: Session | undefined;
  let loopback = 0;
  let claude = 0;
  const refused = (session: Session, reason: RefusalReason, body?: unknown): void => {
    const { auth, relay, first, shape } = session.refusals;
    const next = { first: first ?? reason, shape: shape ?? (body === undefined ? null : bodyShape(body)) };
    session.refusals = reason === "auth" ? { auth: auth + 1, relay, ...next } : { auth, relay: relay + 1, ...next };
  };
  return {
    open(step: Step): Session {
      current = { step, key: randomUUID(), claimed: 0, replies: 0, failed: false, capped: false,
        claudeRequests: noClaudeRequests(), refusals: noRefusals(), legEvent: null, requestLegEvent: null,
        replyCheck: null, toolRefusal: null, streamRefusal: null,
        readSchema: {}, readInput: null, continuation: null, paidRequests: [] };
      return current;
    },
    close() { current = undefined; },
    canStart: () => current !== undefined && !current.failed && !current.capped && current.step !== "paid_refusal",
    resolveModel(model: string): boolean {
      return current !== undefined && model === modelFor(current.step);
    },
    observe(level: string, event: string): void {
      if (current === undefined || level !== "warn" || !LEG_EVENTS.has(event)) return;
      current.legEvent ??= event;
      current.requestLegEvent ??= event;
    },
    toolRefused(fact: CursorToolRefusal): void {
      if (current !== undefined) current.toolRefusal ??= fact;
    },
    streamRefused(fact: CursorStreamRefusal): void {
      if (current !== undefined) current.streamRefusal ??= fact;
    },
    checkReply(message: Readonly<Record<string, unknown>>, lateTools: number): Result<void, "tool_not_allowed" | "run_failed"> {
      const session = current;
      if (session === undefined) return err("run_failed");
      const refuseReply = <E extends "tool_not_allowed" | "run_failed">(check: ReplyCheck, code: E): Result<void, E> => {
        session.replyCheck ??= check;
        return err(code);
      };
      const reply = cursorReply.safeParse(message);
      if (!reply.success) return refuseReply("reply_shape", "run_failed");
      const calls = reply.data.content.filter((block) => block["type"] === "tool_use");
      const needsRead = session.step === "tool_round_trip" && session.claimed === 1;
      if (calls.length + lateTools > Number(needsRead)) {
        session.capped = true;
        return refuseReply("extra_tool", "tool_not_allowed");
      }
      if (!needsRead) return reply.data.stop_reason === "end_turn" ? ok(undefined) : refuseReply("plain_stop", "run_failed");
      if (reply.data.stop_reason !== "tool_use") return refuseReply("tool_stop", "tool_not_allowed");
      const call = readUse.safeParse(calls[0]);
      if (!call.success) return refuseReply("read_input", "tool_not_allowed");
      const { fact, check } = readInputCheck(call.data.input, session.readSchema, folder);
      session.readInput ??= fact;
      return check === null ? ok(undefined) : refuseReply(check, "tool_not_allowed");
    },
    // The shared HTTP listener still applies its inbound socket policy.
    attach(server: Server): void {
      const [dispatch] = server.listeners("request");
      if (dispatch === undefined) return;
      server.removeListener("request", dispatch as (req: IncomingMessage, res: ServerResponse) => void);
      server.prependListener("request", (req, res) => {
        if (current === undefined || req.headers.authorization !== `Bearer ${current.key}`) {
          if (current !== undefined) refused(current, "auth");
          res.writeHead(403, { connection: "close", "x-should-retry": "false" }).end();
          return;
        }
        const path = endpoint(req);
        const overCap = ++loopback > MAX_LOOPBACK_REQUESTS;
        if (overCap || current.failed || current.capped || req.method !== "POST" ||
            (path !== "/v1/messages" && path !== "/v1/messages/count_tokens")) {
          refused(current, overCap ? "loopback_cap" : current.failed || current.capped ? "after_stop" : "endpoint");
          current.failed = true;
          refuse(res);
          return;
        }
        dispatch.call(server, req, res);
      });
    },
    claudeSide(req: IncomingMessage, res: ServerResponse): void {
      if (current === undefined) { refuse(res); return; }
      const count = endpoint(req) === "/v1/messages/count_tokens";
      const kind = count ? "countTokens" : "messages";
      if (++claude > MAX_CLAUDE_REQUESTS) { refused(current, "claude_cap"); current.failed = true; refuse(res); return; }
      current.claudeRequests = { ...current.claudeRequests, [kind]: current.claudeRequests[kind] + 1 };
      if (count) respondJson(res, 200, '{"input_tokens":1}');
      else refuse(res);
    },
    cursor(inner: ProviderHandler): ProviderHandler {
      return { ...inner, async handleMessages(req, res, raw, parsed, model, options) {
        const session = current;
        if (session === undefined) { refuse(res); return; }
        if (session.claimed >= admittedRequests[session.step]) {
          refused(session, "admission_cap", parsed); session.capped = true; refuse(res); return;
        }
        if (session.failed || session.capped || session.claimed !== session.replies) {
          refused(session, "after_stop", parsed); session.failed = true; refuse(res); return;
        }
        if (session.step === "paid_refusal") session.paidRequests.push(bodyShape(parsed));
        else {
          const reply = streamRequest.safeParse(parsed);
          if (session.claimed === 0) session.readSchema = readSchemaOf(parsed);
          else session.continuation ??= continuationFact(parsed, folder, pkg, session.readSchema);
          const valid = reply.success && (session.claimed === 0 ? isOpening(reply.data.messages) :
            isReadContinuation(reply.data.messages, folder, pkg, session.readSchema));
          if (!valid) { refused(session, "body", parsed); session.failed = true; refuse(res); return; }
        }
        session.claimed++;
        session.requestLegEvent = null;
        res.once("finish", () => {
          const valid = session.step === "paid_refusal" ?
            res.statusCode === CURSOR_UNVERIFIED_BILLING.status && session.requestLegEvent === CURSOR_UNVERIFIED_BILLING.event :
            res.statusCode === 200;
          if (valid) session.replies++;
          else { refused(session, "status"); session.failed = true; }
        });
        return inner.handleMessages(req, res, raw, parsed, model, options);
      } };
    },
  };
}

/** The dry check can supply a fixture or make the same fixture used by the tests. */
async function dryFixture(scratch: string, folder: string, pkg: string): Promise<string> {
  const { writeFakeCursorAgent } = await import("../../test/helpers/cursor-fake-agent.js");
  const { assistant, claudeReadText, init, liveTool, mcp, result } = await import("../../test/fixtures/cursor-events.js");
  const sessionId = "00000000-0000-4000-8000-000000000002";
  return writeFakeCursorAgent(scratch, { status: { stdout: "Logged in\n" }, runs: {
    [PLAIN_ASK]: { events: [init, assistant("ready"), result] },
    // The fake agent picks a run by the last 128 characters of its prompt.
    [TOOL_ASK.slice(-128)]: { sessionId, events: [init, liveTool("mcpToolCall", "fixture-read", mcp("Read", { file_path: join(folder, "package.json") }))], hold: true },
    [JSON.stringify({ content: claudeReadText(pkg) }).slice(-128)]: { sessionId, events: [init, assistant("subswitch"), result] },
  } });
}

function passedClient(child: NativeProcessResult, session: Session, expected: string): boolean {
  const replied = session.step === "paid_refusal" ? session.claimed >= 1 && session.replies === session.claimed :
    session.replies === admittedRequests[session.step];
  if (child.failure !== undefined || session.failed || session.capped || !replied) return false;
  const reply = nativeAnswer.safeParse(parse(child.stdout));
  if (!reply.success) return false;
  return session.step === "paid_refusal" ? child.code === 1 && reply.data.is_error && reply.data.result.includes(CURSOR_UNVERIFIED_BILLING.text) :
    child.code === 0 && !reply.data.is_error && reply.data.result.trim() === expected;
}

async function runRelay(scratch: string, folder: string, args: CursorArguments, signal: AbortSignal,
  fixture?: string): Promise<Result<readonly StepReport[], string>> {
  const dry = args.mode === "dry-run";
  const home = dry ? scratch : homedir();
  const env = { ...(dry ? {} : process.env), HOME: home, XDG_CACHE_HOME: join(scratch, "cache") };
  const pkg = await readFile(join(folder, "package.json"), "utf8");
  const name = z.object({ name: z.string().min(1) }).safeParse(parse(pkg));
  if (!name.success || !promptAllowed(Buffer.byteLength(pkg)).ok) return err("client_folder_failed");
  const clientHome = await mkdtemp(join(scratch, "home-"));
  const clientConfig = join(scratch, "claude-config");
  await mkdir(clientConfig, { mode: 0o700 });
  const binaryPath = dry ? fixture ?? await dryFixture(scratch, folder, pkg) : undefined;
  const isolated = loadConfig({ configPath: join(scratch, "probe.json"), globalConfigPath: false, env: {},
    readFile: () => JSON.stringify({ providers: { cursor: {}, codex: { authFile: join(scratch, "absent.json") } } }) });
  if (!isolated.ok) return err("config_failed");
  const client = controlClient(folder, pkg);
  let active: Session | undefined;
  let dryWorkspaces: string | undefined;
  let caps = cappedStarts({ start: () => err("run_failed") });
  // Keep only the fixed event name of a leg failure; drop all other log fields.
  const deps = buildDeps((args.paidGrok ? paidProbeConfig : probeConfig)(isolated.value.config), { log: (level, event) => client.observe(level, event) }, {
    providerDeps: { cursor: { prepare: async (port) => {
      const ready = await liveCursorDeps({ binaryPath, port }, env, home);
      if (!ready.ok) return ready;
      if (dry) dryWorkspaces = join(ready.value.stateDir, CURSOR_FOLDERS.workspaceRoot, String(port));
      caps = cappedStarts(ready.value.runner, () => !signal.aborted && client.canStart(), args.paidGrok ? PAID_START_CAPS : START_CAPS);
      return ok({ stateDir: ready.value.stateDir, entryPath: MCP_ENTRY, runnerFor: () => caps.runner,
        probe: { checkPrompt: promptAllowed, stopOnBuiltinTool: true, onToolRefusal: client.toolRefused,
          onStreamRefusal: client.streamRefused, checkReply: client.checkReply } });
    } } },
  });
  if (!deps.ok) return err("config_failed");
  deps.value.forwardAnthropic.close?.();
  const ownedProviders = deps.value.initialSnapshot.providers;
  const relay = createProxyServer({ ...deps.value, forwardAnthropic: client.claudeSide,
    providers: { ...ownedProviders, cursor: client.cursor(ownedProviders.cursor) },
    resolve: (model) => {
      if (client.resolveModel(model)) return deps.value.resolve(model);
      return { kind: isReservedAnthropicName(model) ? "unresolved" : "invalid_qualified" };
    } });
  client.attach(relay);
  let report: readonly StepReport[];
  try {
    if (signal.aborted) return err("interrupted");
    const listening = await listenServer(relay, 0, "127.0.0.1");
    const address = relay.address();
    if (!listening.ok || address === null || typeof address === "string") return err("listen_failed");
    report = await exercise(async (step) => {
      if (signal.aborted) {
        return { passed: false, claudeRequests: noClaudeRequests(), client: null, refusals: noRefusals(), diagnosis: noDiagnosis() };
      }
      const session = client.open(step);
      active = session;
      const read = step === "tool_round_trip";
      const argv = claudePrintArgs({ model: modelFor(step), tools: read ? "Read" : "", allowedTools: read ? "Read(./package.json)" : "" });
      argv.push("--max-turns", read ? "2" : "1", read ? TOOL_ASK : PLAIN_ASK);
      try {
        const child = await nativeProcess(dry ? process.execPath : "claude", dry ?
          ["--import", import.meta.resolve("tsx"), FAKE_CLIENT, ...argv] : argv, {
          cwd: folder, signal, maxBytes: 32 * 1024, timeoutMs: (RUN_TIMEOUT_MS + 5_000) * admittedRequests[step] + 1_000,
          env: { PATH: process.env["PATH"], HOME: clientHome, CLAUDE_CONFIG_DIR: clientConfig,
            ...claudeClientEnv(MAX_OUTPUT_TOKENS), ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
            ANTHROPIC_AUTH_TOKEN: session.key },
        });
        return { passed: passedClient(child, session, read ? name.data.name : "ready"), claudeRequests: session.claudeRequests,
          client: clientFacts(child), refusals: session.refusals, diagnosis: { cursorRequests: session.claimed,
            legEvent: session.legEvent, replyCheck: session.replyCheck, toolRefusal: session.toolRefusal, streamRefusal: session.streamRefusal,
            readInput: session.readInput, continuation: session.continuation, paidRequests: session.paidRequests } };
      } finally {
        client.close();
      }
    }, { counts: () => caps.counts(), capped: () => caps.capped() || active?.capped === true, exits: () => caps.exits() }, stepsOf(args));
  } finally {
    await closeProviders(ownedProviders);
    await closeWithCompletion((done) => { relay.close(done); relay.closeAllConnections(); }, "node_server");
  }
  // Check the registry before the outer dry-run cleanup can remove its workspaces.
  if (dryWorkspaces !== undefined && !await readdir(dryWorkspaces).then((entries) => entries.length === 0, () => false)) {
    return err("cleanup_failed");
  }
  return ok(report);
}

export async function runCheck(args: CursorArguments, out: (line: string) => void, dryBinary?: string,
  signal: AbortSignal = AbortSignal.timeout(6 * 60_000)): Promise<boolean> {
  const fail = (code: string): false => { out(JSON.stringify({ success: false, code })); return false; };
  if (!await privateFolder(args.evidenceRoot)) return fail("evidence_root_invalid");
  const user = args.mode === "live" ? loadConfig({ cwd: ROOT, allowProjectPort: false }) :
    loadConfig({ globalConfigPath: false, env: {}, configPath: "probe.json", readFile: () => "{}" });
  const entry = await lstat(MCP_ENTRY).then((stat) => stat.isFile(), () => false);
  const ready = preflight(user, entry, { paidGrok: args.paidGrok });
  if (!ready.ok) {
    if (ready.error === "mcp_entry_missing") out(CURSOR_ERRORS.mcp_entry_missing.text);
    return fail(ready.error);
  }
  let scratch: string | undefined;
  let removed = true;
  let report: Result<readonly StepReport[], string>;
  try {
    scratch = await mkdtemp(join(await realpath(tmpdir()), "subswitch-cursor-check-"));
    const client = await prepareClientFolder(scratch, ROOT);
    if (!client.ok) return fail(client.error);
    out(`Client folder: ${client.value}`);
    report = await runRelay(scratch, client.value, args, signal, dryBinary);
  } catch {
    return fail("check_failed");
  } finally {
    if (scratch !== undefined) removed = await rm(scratch, { recursive: true, force: true }).then(() => true, () => false);
  }
  if (!report.ok) return fail(report.error);
  try {
    const evidence = await mkdtemp(join(args.evidenceRoot, "cursor-check-"));
    await writeFile(join(evidence, "report.json"), `${JSON.stringify(report.value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    out(`Report: ${evidence}/report.json`);
  } catch {
    return fail("report_failed");
  }
  if (!removed) return fail("cleanup_failed");
  return report.value.length === stepsOf(args).length && report.value.every(({ outcome }) => outcome === "passed");
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cancel = new AbortController();
  const stop = () => cancel.abort();
  const out = (line: string) => process.stdout.write(`${line}\n`);
  for (const name of SIGNALS) process.on(name, stop);
  try {
    process.exitCode = await main(process.argv.slice(2), {
      env: process.env, stdinIsTTY: process.stdin.isTTY === true, stdoutIsTTY: process.stdout.isTTY === true, ask: askLine, out,
      clientReady: () => claudeReady(),
      wait: async (ms) => {
        out(`Cooldown: ${ms / 1000} s.`);
        return delay(ms, undefined, { signal: cancel.signal }).then(() => true, () => false);
      },
      run: (args) => runCheck(args, out, undefined, AbortSignal.any([cancel.signal, AbortSignal.timeout(6 * 60_000)])),
    });
  } finally {
    for (const name of SIGNALS) process.off(name, stop);
  }
}
