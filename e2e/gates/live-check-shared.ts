import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { toAnthropicErrorBody } from "../../src/errors.js";
import { isPlainObject } from "../../src/plain-object.js";
import { respondJson } from "../../src/provider-transport.js";
import type { ServerDeps } from "../../src/server.js";
import { closeWithCompletion, type NativeProcessResult } from "./native-process.js";
import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { isAbsolute, join, normalize } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { err, ok, type Result } from "../../src/result.js";

/** Meter the raw forwarder's pipe and direct end(body) writes. Closing res cancels its upstream request. */
export function boundClaudeReply(res: ServerResponse, signal: AbortSignal, refuse: (code: "reply_timeout" | "cost_cap") => void,
  maxBytes: number, timeoutMs: number, observe?: (chunk: string | Uint8Array) => void): void {
  const write = res.write.bind(res);
  const end = res.end.bind(res);
  const abort = () => res.destroy();
  if (signal.aborted) { abort(); return; }
  const timer = setTimeout(() => refuse("reply_timeout"), timeoutMs);
  timer.unref();
  signal.addEventListener("abort", abort, { once: true });
  const cleanup = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); };
  res.once("finish", cleanup);
  res.once("close", cleanup);
  let bytes = 0;
  const admit = (chunk: string | Uint8Array, encoding?: BufferEncoding): boolean => {
    if (res.destroyed) return false;
    bytes += typeof chunk === "string" ? Buffer.byteLength(chunk, encoding) : chunk.byteLength;
    if (bytes <= maxBytes) { observe?.(chunk); return true; }
    refuse("cost_cap");
    return false;
  };
  type WriteCallback = (error?: Error | null) => void;
  res.write = (chunk: string | Uint8Array, arg?: BufferEncoding | WriteCallback, callback?: WriteCallback) => {
    if (!admit(chunk, typeof arg === "string" ? arg : undefined)) return false;
    return typeof arg === "string" ? write(chunk, arg, callback) : write(chunk, arg);
  };
  res.end = (chunk?: string | Uint8Array | (() => void), arg?: BufferEncoding | (() => void), callback?: () => void) => {
    if (chunk === undefined || typeof chunk === "function") return end(chunk);
    if (!admit(chunk, typeof arg === "string" ? arg : undefined)) return res;
    return typeof arg === "string" ? end(chunk, arg, callback) : end(chunk, arg);
  };
}

export type Mode = "dry-run" | "live";
export interface LiveArguments { readonly mode: Mode; readonly evidenceRoot: string }

const PRIVATE_SEGMENTS: ReadonlySet<string> = new Set([".claude", ".codex", ".cursor", ".kimi-code", ".kimi", ".ssh", ".gnupg"]);
export const plainAbsolute = (path: string): boolean => isAbsolute(path) && normalize(path) === path &&
  !/[\x00-\x1f\x7f]/.test(path) && !path.split("/").some((part) => PRIVATE_SEGMENTS.has(part));
const MODE_FLAGS: ReadonlyMap<string, Mode> = new Map([["--dry-run", "dry-run"], ["--live", "live"]]);

export function parseArguments(args: readonly string[]): LiveArguments | undefined {
  if (args.length !== 3) return undefined;
  const at = args.indexOf("--evidence-root");
  if (at < 0) return undefined;
  const evidenceRoot = args[at + 1];
  const [flag] = args.filter((_, index) => index !== at && index !== at + 1);
  const mode = flag === undefined ? undefined : MODE_FLAGS.get(flag);
  if (mode === undefined || evidenceRoot === undefined || !plainAbsolute(evidenceRoot)) return undefined;
  return { mode, evidenceRoot };
}

export type GateCode = "ci" | "no_tty" | "phrase_mismatch";
export interface GateIO {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdinIsTTY: boolean;
  readonly stdoutIsTTY: boolean;
  ask(prompt: string): Promise<string | undefined>;
}

export async function confirmLive(io: GateIO, phrase: string): Promise<Result<void, GateCode>> {
  if (["CI", "GITHUB_ACTIONS"].some((name) => name in io.env)) return err("ci");
  if (!io.stdinIsTTY || !io.stdoutIsTTY) return err("no_tty");
  const answer = await io.ask(`Type this line to start the live check with its caps:\n  ${phrase}\n> `);
  return answer?.trim() === phrase ? ok(undefined) : err("phrase_mismatch");
}

export interface MainIO extends GateIO {
  out(line: string): void;
  run(args: LiveArguments): Promise<boolean>;
}

export async function gatedMain(args: readonly string[], io: MainIO, phrase: string,
  beforeLive?: () => Promise<Result<void, string>>): Promise<number> {
  const refuse = (code: string): number => { io.out(JSON.stringify({ success: false, code })); return 2; };
  const parsed = parseArguments(args);
  if (parsed === undefined) return refuse("invalid_input");
  if (parsed.mode === "live") {
    const gate = await confirmLive(io, phrase);
    if (!gate.ok) return refuse(gate.error);
    const ready = await beforeLive?.();
    if (ready?.ok === false) return refuse(ready.error);
  }
  return (await io.run(parsed)) ? 0 : 1;
}

export const askLine = (prompt: string): Promise<string | undefined> => new Promise((resolve) => {
  const terminal = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const timer = setTimeout(() => terminal.close(), 120_000);
  terminal.once("close", () => { clearTimeout(timer); resolve(undefined); });
  terminal.question(prompt, (answer) => { resolve(answer.slice(0, 512)); terminal.close(); });
});

export const createReadFixture = (): { readonly packageJson: string; readonly readOutput: string } => {
  const packageJson = JSON.stringify({ name: `probe-${randomUUID()}` });
  // Claude Code 2.1.332 Read prefixes a one-line file with its line number and a tab.
  return { packageJson, readOutput: `1\t${packageJson}` };
};

/** Use the probe fixture if supplied. Otherwise copy the repo package file. */
export const prepareClientFolder = async (scratch: string, repo: string, packageJson?: string): Promise<Result<string, "client_folder_failed">> => {
  try {
    const folder = await mkdtemp(join(scratch, "client-"));
    const path = join(folder, "package.json");
    if (packageJson === undefined) await copyFile(join(repo, "package.json"), path);
    else await writeFile(path, packageJson, { mode: 0o600, flag: "wx" });
    return ok(folder);
  } catch {
    return err("client_folder_failed");
  }
};

const MAX_TOOL_RESULT_BYTES = 4 * 1024;
const CacheControl = z.strictObject({ type: z.literal("ephemeral"), ttl: z.enum(["5m", "1h"]).optional(),
  scope: z.enum(["global", "organization"]).optional() });
const TextResult = z.strictObject({ type: z.literal("text"), text: z.string(), cache_control: CacheControl.optional() });
const ToolResult = z.strictObject({ type: z.literal("tool_result"), tool_use_id: z.string().regex(/^[\w-]+$/),
  content: z.union([z.string(), z.tuple([TextResult])]), is_error: z.literal(false).optional(), cache_control: CacheControl.optional() });

/** Claude Code 2.1.355 can add this one note at the end of a tool result. */
export const TOKENS_LEFT = /\n\n<system-reminder>\n<total_tokens>\d{1,12} tokens left<\/total_tokens>\n<\/system-reminder>$/;

/** Check all tool results, not just the first result or the most recent turn. */
export function checkToolResults(body: Record<string, unknown>, expected: string | undefined): Result<boolean, "broken_cap"> {
  const messages = body["messages"];
  if (!Array.isArray(messages)) return err("broken_cap");
  let found = false;
  for (const message of messages) {
    if (!isPlainObject(message)) return err("broken_cap");
    const content = message["content"];
    if (typeof content === "string") continue;
    if (!Array.isArray(content)) return err("broken_cap");
    for (const block of content) {
      if (!isPlainObject(block)) return err("broken_cap");
      if (block["type"] !== "tool_result") continue;
      if (expected === undefined || Buffer.byteLength(JSON.stringify(block)) > MAX_TOOL_RESULT_BYTES) return err("broken_cap");
      const parsed = ToolResult.safeParse(block);
      if (!parsed.success) return err("broken_cap");
      const value = parsed.data.content;
      if ((typeof value === "string" ? value : value[0].text).replace(TOKENS_LEFT, "") !== expected) return err("broken_cap");
      found = true;
    }
  }
  return ok(found);
}

const dryConfigFile = (scratch: string): string => join(scratch, "dry-config.json");

/**
 * Neither the harness nor run-action loads a user or project config in a dry run.
 * Without a port, the file holds no port until `setDryConfigPort` records the bound port.
 */
export async function dryConfigEnv(scratch: string, home: string, temp: string, port?: number): Promise<Record<string, string>> {
  const config = dryConfigFile(scratch);
  await writeFile(config, JSON.stringify(port === undefined ? {} : { port }), { mode: 0o600, flag: "wx" });
  return { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"), TMPDIR: temp, LANG: "C", SUBSWITCH_CONFIG: config };
}

/** Record the port that a dry-run server bound, so that run-action finds it. */
export const setDryConfigPort = async (scratch: string, port: number): Promise<boolean> =>
  writeFile(dryConfigFile(scratch), JSON.stringify({ port }), { mode: 0o600 }).then(() => true, () => false);

export const actionsDirectory = (home: string): string => join(home, ".cache", "subswitch", "actions");

const holdPort = () => new Promise<{ readonly port: number; release(): Promise<void> }>((resolve, reject) => {
  const probe = createServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const address = probe.address();
    const release = () => new Promise<void>(done => probe.close(() => done()));
    if (typeof address === "object" && address !== null) resolve({ port: address.port, release });
    else void release().then(() => reject(new Error("no_port")));
  });
});

/** Hold all ports before the first release, so that the system can not give one port two times. */
export const freePorts = async <const Names extends readonly string[]>(...names: Names): Promise<Record<Names[number], number>> => {
  const held = await Promise.allSettled(names.map(async name => ({ name, ...await holdPort() })));
  const ports = held.flatMap(row => row.status === "fulfilled" ? [row.value] : []);
  await Promise.all(ports.map(({ release }) => release()));
  if (ports.length !== names.length) throw new Error("no_port");
  return Object.fromEntries(ports.map(({ name, port }) => [name, port])) as Record<Names[number], number>;
};
export const freePort = async (): Promise<number> => (await freePorts("port")).port;

/** Native Claude Code controls shared by the live checks. */
export const claudeClientEnv = (maxOutputTokens: number): Readonly<Record<string, string>> => ({
  CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxOutputTokens), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
});

export const claudePrintArgs = (options: { readonly tools: string; readonly allowedTools: string;
  readonly model: string }): string[] => [
  "--print", "--setting-sources", "", "--settings", '{"disableAllHooks":true}', "--disable-slash-commands",
  "--strict-mcp-config", "--no-session-persistence", "--tools", options.tools, "--allowedTools", options.allowedTools,
  "--permission-mode", "dontAsk", "--model", options.model, "--effort", "low", "--output-format", "json",
];

/** Require a real folder that only its owner can write. */
export const privateFolder = async (path: string): Promise<boolean> => {
  try {
    if (await realpath(path) !== path) return false;
    const stat = await lstat(path);
    return stat.isDirectory() && (stat.mode & 0o022) === 0 && (typeof process.getuid !== "function" || stat.uid === process.getuid());
  } catch {
    return false;
  }
};


export async function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer | undefined> {
  const parts: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const part of req as AsyncIterable<Buffer>) {
      bytes += part.length;
      if (bytes > maxBytes) return undefined;
      parts.push(part);
    }
    return Buffer.concat(parts, bytes);
  } catch {
    return undefined;
  }
}

export const readCapped = async (response: Response, limit: number): Promise<string> => {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let step = 0; step < 65_536 && size <= limit; step++) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString("utf8");
    size += value.byteLength;
    chunks.push(value);
  }
  await reader.cancel();
  return "";
};

/** A fixed class of child output. The report never holds the raw text. */
export type TextClass = "none" | "unknown_option" | "max_turns" | "auth" | "connection" | "model" | "api_error" | "other";
export type ChildDiagnostics = {
  readonly exit: number | null; readonly signal: string | null; readonly failure: string | null; readonly seconds: number;
  readonly stderr: TextClass; readonly result: TextClass; readonly subtype: string | null;
};
const SUBTYPES: ReadonlySet<unknown> = new Set(["success", "error_max_turns", "error_during_execution"]);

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

export const objectFromJson = (value: unknown, maxChars = 1024 * 1024): Record<string, unknown> | undefined => {
  if (typeof value !== "string" || value.length > maxChars) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch { return undefined; }
};

type Block = Record<string, unknown>;
const USER_TEXT_LIMIT = 64 * 1024;
const SYSTEM_TEXT_LIMIT = 32 * 1024;

export const blocksOf = (content: unknown): readonly Block[] | undefined => {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) && content.every(isPlainObject) ? content : undefined;
};
export const textOf = (block: Block): string | undefined =>
  block["type"] === "text" && typeof block["text"] === "string" ? block["text"] : undefined;

/** Count all user text, with reminders and text in tool results. */
export const userTextWithinLimit = (messages: readonly Block[]): boolean => {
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
  return size <= USER_TEXT_LIMIT;
};

/** Claude Code can add one text-only system message after the first user turn. It is not a probe turn. */
export const turnsOf = <Message extends Block>(messages: readonly Message[]): readonly Message[] | undefined => {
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

export const REMINDER_OPEN = "<system-reminder>";
const REMINDER_CLOSE = "</system-reminder>";

/** Return only user text outside complete Claude Code reminder blocks. */
export const ownText = (text: string): string | undefined => {
  let own = "";
  let at = 0;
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

export const RESULT_TEXT_LIMIT = 4000;
/**
 * A model reply can add its own words around the value. The value is random,
 * so text that holds it shows that the reply carries the value.
 */
export type AnswerFit = "exact" | "contained" | "too_long" | "absent";
export const answerFit = (text: string, answer: string): AnswerFit => {
  const own = text.trim();
  if (own.length > RESULT_TEXT_LIMIT) return "too_long";
  if (own === answer) return "exact";
  return own.includes(answer) ? "contained" : "absent";
};
export const answerAccepted = (fit: AnswerFit): boolean => fit === "exact" || fit === "contained";


export const close = async (server: Server): Promise<void> => {
  const done = closeWithCompletion(callback => server.close(callback), "node_server");
  server.closeAllConnections();
  await done;
};

export const anthropicStub = (onReply: () => void, text: string, missing: string): ServerDeps["forwardAnthropic"] => (req, res) => {
  req.resume();
  onReply();
  const path = req.url?.split("?")[0];
  if (path === "/v1/messages/count_tokens") { respondJson(res, 200, '{"input_tokens":1}'); return; }
  if (path === "/v1/messages") {
    respondJson(res, 200, JSON.stringify({ id: "msg_local_stub", type: "message", role: "assistant", model: "local-stub",
      content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 } }));
    return;
  }
  respondJson(res, 404, toAnthropicErrorBody("not_found_error", missing));
};

export const childDiagnostics = (child: NativeProcessResult, result: Record<string, unknown> | undefined,
  elapsedMs: number): ChildDiagnostics => {
  const subtype = result?.["subtype"];
  const text = result?.["result"];
  return { exit: child.code, signal: child.signal, failure: child.failure ?? null, seconds: Math.round(elapsedMs / 1000),
    stderr: classifyText(child.stderr),
    result: result?.["is_error"] === true && typeof text === "string" ? classifyText(text) : "none",
    subtype: typeof subtype === "string" && SUBTYPES.has(subtype) ? subtype : subtype === undefined ? null : "other" };
};
