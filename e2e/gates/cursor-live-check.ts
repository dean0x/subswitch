import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, closeSync, fstatSync, openSync, readSync, renameSync } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { userInfo } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { loadConfig } from "../../src/config.js";
import type { CursorHostClock } from "../../src/cursor-host-connection.js";
import { cursorHostEnv } from "../../src/cursor-host-folders.js";
import { cursorUsageRecordSchema } from "../../src/cursor-usage.js";
import { err, ok, type Result } from "../../src/result.js";
import { checkStateOutsideRepository, isPrivateFolder } from "../../src/routing/state-dir.js";
import { checkText, createBudget, guardHost, LIVE_CAPS, RUN_OUTPUT_TOKENS, type Budget, type StopCode, type TokenCounts } from "./cursor-live-guard.js";
import { LIVE_MODEL, LOOKUP_TOOL, prepareScenario, SCENARIO_IDS, type Scenario, type ScenarioId } from "./cursor-live-scenarios.js";
import { answerAccepted, answerFit, claudeClientEnv, close, objectFromJson, plainAbsolute, privateFolder } from "./live-check-shared.js";
import { nativeProcess } from "./native-process.js";

export const COOLDOWN_MS = 75_000;
export const SCENARIO_TIMEOUT_MS = 4 * 60_000;
export const CHECK_TIMEOUT_MS = 15 * 60_000;
export const LIVE_PHRASE = `start the Cursor live check: ${LIVE_CAPS.sends} sends, ${LIVE_CAPS.modelCalls} model calls, ${LIVE_MODEL}, low effort`;
export const GO_FILE = "cursor-live.go";
const GO_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_OUTPUT_TOKENS = RUN_OUTPUT_TOKENS;
const LIVE_USAGE_MODEL = "grok-4.7-low";
const MAX_REQUESTS = 24;
const MAX_CLIENT_BYTES = 2 * 1024 * 1024;
const MAX_RECORD_BYTES = 32 * 1024;
const OBSERVER = fileURLToPath(new URL("./cursor-live-observe.mjs", import.meta.url));
const FAKE_SDK = fileURLToPath(new URL("../../test/fixtures/cursor-sdk.mjs", import.meta.url));
const SIGNALS = ["SIGINT", "SIGTERM"] as const;

type ServerModule = typeof import("../../src/server.js");
type HostModule = typeof import("../../src/cursor-host.js");
type LoaderModule = typeof import("../../src/cursor-sdk-loader.js");

type PreflightCode = "ci" | "evidence_root_invalid" | "scratch_root_invalid" | "root_in_checkout" | "root_invalid"
  | "cwd_contains_install" | "go_missing" | "go_invalid" | "go_age" | "phrase_mismatch" | "sdk_missing" | "sdk_incompatible";
export type CheckCode = PreflightCode | StopCode | "go_consume_failed" | "fake_sdk_required" | "invalid_input" | "check_failed"
  | "config_failed" | "listen_failed" | "interrupted" | "timeout" | "client_input" | "client_output" | "client_failed"
  | "auth" | "endpoint" | "request_cap" | "request_refused" | "answer" | "tools_missing" | "later_text"
  | "observer_missing" | "refused_host" | "program_start" | "usage_mismatch" | "cleanup_failed" | "report_failed";

interface CheckFolders { readonly root: string; readonly scratchRoot: string; readonly evidenceRoot: string }
export interface CheckClient { readonly command: string; readonly args?: readonly string[] }
export type CheckOptions = CheckFolders & { readonly signal?: AbortSignal } & (
  { readonly mode: "live" } | { readonly mode: "dry-run"; readonly client: CheckClient; readonly clock?: CursorHostClock });

type Guard = ReturnType<typeof guardHost>;
interface ScenarioReport {
  readonly id: ScenarioId;
  readonly code: CheckCode | null;
  readonly guard: ReturnType<Guard["facts"]> | null;
  readonly usageRecords: number;
  readonly observation: Observation | null;
}
export interface CheckReport {
  readonly mode: "live" | "simulated";
  readonly success: boolean;
  readonly code: CheckCode | null;
  readonly budget: ReturnType<Budget["totals"]>;
  readonly scenarios: readonly ScenarioReport[];
}

const within = (parent: string, child: string): boolean => {
  const path = relative(parent, child);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
};
const absent = (error: unknown): boolean => error instanceof Error && "code" in error && error.code === "ENOENT";
const statusOf = (signal: AbortSignal): "timeout" | "interrupted" =>
  signal.reason instanceof Error && signal.reason.name === "TimeoutError" ? "timeout" : "interrupted";

async function ownFolder(path: string): Promise<boolean> {
  return await privateFolder(path) && await lstat(path).then(isPrivateFolder, () => false);
}

async function prepareHostPaths(scratchRoot: string): Promise<boolean> {
  const home = join(scratchRoot, "home");
  const cache = join(scratchRoot, "cache");
  const state = join(cache, "subswitch");
  try {
    for (const path of [home, cache, state, join(state, "cursor-sdk"), join(state, "cursor-sdk", "home")]) {
      await mkdir(path, { recursive: true, mode: 0o700 });
      if (!await ownFolder(path)) return false;
    }
    return true;
  } catch { return false; }
}

// Do not follow a link or wait on a special file. Read at most the phrase and one extra byte.
const goContents = (path: string, now: number) => {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.uid !== BigInt(process.getuid?.() ?? -1) || (stat.mode & 0o7777n) !== 0o600n || stat.nlink !== 1n) {
        return err("go_invalid" as const);
      }
      const age = now - Number(stat.mtimeMs);
      if (age < 0 || age > GO_AGE_MS) return err("go_age" as const);
      const bytes = Buffer.alloc(Buffer.byteLength(LIVE_PHRASE) + 2);
      const read = readSync(fd, bytes);
      const text = bytes.subarray(0, read).toString("utf8");
      const after = fstatSync(fd, { bigint: true });
      if (after.mtimeNs !== stat.mtimeNs || after.ctimeNs !== stat.ctimeNs || BigInt(read) !== stat.size) return err("go_invalid" as const);
      return text === LIVE_PHRASE || text === `${LIVE_PHRASE}\n` ? ok(stat) : err("phrase_mismatch" as const);
    } finally { closeSync(fd); }
  } catch (error) { return err(absent(error) ? "go_missing" as const : "go_invalid" as const); }
};

type GoStat = Extract<ReturnType<typeof goContents>, { ok: true }>["value"];
const sameGo = (a: GoStat, b: GoStat): boolean => a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs;

/** Keep the consent check separate so a refusal test never has to start the live mode. */
export async function preflightLive(folders: CheckFolders, io: {
  readonly env?: Readonly<NodeJS.ProcessEnv>; readonly now?: number; readonly cwd?: string;
} = {}): Promise<Result<GoStat, PreflightCode>> {
  const { root, scratchRoot, evidenceRoot } = folders;
  if (["CI", "GITHUB_ACTIONS"].some((name) => name in (io.env ?? process.env))) return err("ci");
  if (!plainAbsolute(root)) return err("root_invalid");
  const outside = checkStateOutsideRepository(root);
  if (!outside.ok && outside.error === "state_in_repository") return err("root_in_checkout");
  const account = userInfo();
  if (!plainAbsolute(scratchRoot) || !await ownFolder(scratchRoot)
    || within(account.homedir, scratchRoot) || within(scratchRoot, account.homedir)
    || checkText(scratchRoot, [account.username, account.homedir]) !== undefined) return err("scratch_root_invalid");
  const install = relative(scratchRoot, root);
  if (!outside.ok || !/^npm-cache\/_npx\/[a-f0-9]{16}\/node_modules\/subswitch$/.test(install)
    || !await privateFolder(root)) return err("root_invalid");
  if (within(await realpath(io.cwd ?? process.cwd()), root)) return err("cwd_contains_install");
  if (!plainAbsolute(evidenceRoot) || !await privateFolder(evidenceRoot)) return err("evidence_root_invalid");
  const go = goContents(join(scratchRoot, GO_FILE), io.now ?? Date.now());
  if (!go.ok) return go;
  const installed = await locate(root);
  return installed.ok ? go : installed;
}

async function locate(root: string): Promise<ReturnType<LoaderModule["locateCursorSdk"]>> {
  try {
    const loader: LoaderModule = await import(pathToFileURL(join(root, "dist/cursor-sdk-loader.js")).href);
    return loader.locateCursorSdk();
  } catch { return err("sdk_missing"); }
}

/** Consume the exact file that passed preflight before the first SDK send. */
export function takeGo(scratchRoot: string, expected: GoStat): boolean {
  try {
    const path = join(scratchRoot, GO_FILE);
    const used = join(scratchRoot, `${GO_FILE}.used-${randomUUID()}`);
    const found = goContents(path, Date.now());
    if (!found.ok || !sameGo(expected, found.value)) return false;
    renameSync(path, used);
    const renamed = goContents(used, Date.now());
    return renamed.ok && sameGo(expected, renamed.value);
  } catch { return false; }
}

async function readBounded(path: string, max: number): Promise<Buffer | undefined> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > max) return undefined;
      const buffer = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      return bytesRead === stat.size ? buffer.subarray(0, bytesRead) : undefined;
    } finally { await file.close(); }
  } catch { return undefined; }
}

async function checkFakeSdk(root: string): Promise<boolean> {
  if (!root.endsWith("/lib/node_modules/subswitch") || !await privateFolder(root)) return false;
  const installed = await locate(root);
  if (!installed.ok) return false;
  const [actual, fixture] = await Promise.all([
    readBounded(fileURLToPath(installed.value.entryUrl), 256 * 1024), readBounded(FAKE_SDK, 256 * 1024),
  ]);
  return actual !== undefined && fixture !== undefined && actual.equals(fixture);
}

const counter = z.int().nonnegative();
const observationSchema = z.strictObject({
  final: z.boolean(), connections: z.strictObject({ "api2.cursor.sh": counter.optional() }), refusedHosts: z.strictObject({ other: counter.optional() }),
  programStarts: counter, programsRefusedByHost: counter, heapPeakBytes: counter, rssPeakBytes: counter,
  loopDelayMaxMs: counter, loopDelayP99Ms: counter,
});
const observationOf = async (path: string) => {
  const source = await readBounded(path, MAX_RECORD_BYTES);
  const parsed = observationSchema.safeParse(objectFromJson(source?.toString("utf8")));
  if (!parsed.success) return null;
  const { connections, refusedHosts, ...metrics } = parsed.data;
  return { ...metrics, connections: connections["api2.cursor.sh"] ?? 0, refusedHosts: refusedHosts.other ?? 0 };
};
type Observation = NonNullable<Awaited<ReturnType<typeof observationOf>>>;
const observationFault = (seen: Observation): CheckCode | undefined =>
  seen.refusedHosts !== 0 ? "refused_host" : seen.programStarts !== 0 ? "program_start" : undefined;

const tokensOf = ({ input, output, cacheRead, cacheWrite }: TokenCounts): string => `${input}:${output}:${cacheRead}:${cacheWrite}`;
async function checkUsage(stateDir: string, port: number, id: ScenarioId, totals: readonly TokenCounts[]): Promise<number> {
  const folder = join(stateDir, "cursor-usage", String(port));
  const files = await readdir(folder).catch(() => [] as string[]);
  if (totals.length === 0 || files.length !== 1 || files[0] !== "cursor-usage.jsonl") return 0;
  const source = await readBounded(join(folder, files[0]), MAX_RECORD_BYTES);
  if (source === undefined) return 0;
  const lines = source.toString("utf8").trimEnd().split("\n");
  if (lines.length > totals.length + (id === "L2" ? 1 : 0)) return 0;
  const actual: string[] = [];
  let searchStopped = false;
  for (const line of lines) {
    const row = cursorUsageRecordSchema.safeParse(objectFromJson(line));
    if (!row.success || row.data.model !== LIVE_USAGE_MODEL) return 0;
    // The relay can end the held search run when the client's tool list grows.
    if (id === "L2" && !searchStopped && row.data.outcome === "stopped") {
      searchStopped = true;
      if (row.data.source === "estimate") continue;
    } else if (row.data.outcome !== "end_turn") return 0;
    if (row.data.source !== "result") return 0;
    const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = row.data;
    actual.push(tokensOf({ input: inputTokens + cacheReadTokens + cacheWriteTokens, output: outputTokens,
      cacheRead: cacheReadTokens, cacheWrite: cacheWriteTokens }));
  }
  return JSON.stringify(actual.sort()) === JSON.stringify(totals.map(tokensOf).sort()) ? lines.length : 0;
}

function clientStream(scenario: Scenario, stop: (code: CheckCode) => void) {
  let send: ((line: string) => boolean) | undefined;
  let finish: (() => void) | undefined;
  let pending = "";
  let passed = false;
  let ended = false;
  const decoder = new StringDecoder("utf8");
  const user = (content: string) => {
    if (send?.(JSON.stringify({ type: "user", message: { role: "user", content } })) !== true) stop("client_input");
  };
  const line = (raw: string): void => {
    if (raw.trim() === "") return;
    const row = objectFromJson(raw, MAX_CLIENT_BYTES);
    if (row === undefined || typeof row["type"] !== "string" || ended) { stop("client_output"); return; }
    if (row["type"] !== "result") return;
    ended = true;
    const text = row["result"];
    passed = row["subtype"] === "success" && row["is_error"] === false && typeof text === "string"
      && scenario.answer.every((part) => answerAccepted(answerFit(text, part)));
    finish?.();
  };
  return {
    later: () => user(scenario.laterAsk),
    passed() { line(pending + decoder.end()); return passed; },
    streamInput: {
      attach(write: NonNullable<typeof send>, end: () => void) { send = write; finish = end; user(scenario.ask); },
      stdout(chunk: Buffer) {
        const rows = (pending + decoder.write(chunk)).split("\n");
        pending = rows.pop() ?? "";
        for (const raw of rows) line(raw);
      },
    },
  };
}

const clientEndpoint = (url: string | undefined): "/v1/messages" | "/v1/messages/count_tokens" | undefined => {
  if (url === "/v1/messages" || url === "/v1/messages?beta=true") return "/v1/messages";
  if (url === "/v1/messages/count_tokens" || url === "/v1/messages/count_tokens?beta=true") return "/v1/messages/count_tokens";
  return undefined;
};

function admitClient(relay: ReturnType<ServerModule["createProxyServer"]>, key: string, signal: AbortSignal,
  stop: (code: CheckCode) => void): boolean {
  const [dispatch] = relay.listeners("request");
  if (dispatch === undefined) return false;
  let requests = 0;
  relay.removeListener("request", dispatch as (req: IncomingMessage, res: ServerResponse) => void);
  relay.on("request", (req: IncomingMessage, res: ServerResponse) => {
    const fail = (code: CheckCode) => {
      res.writeHead(403, { connection: "close", "x-should-retry": "false" }).end();
      stop(code);
    };
    if (signal.aborted) { fail("request_refused"); return; }
    if (req.headers.authorization !== `Bearer ${key}`) { fail("auth"); return; }
    if (++requests > MAX_REQUESTS) { fail("request_cap"); return; }
    if (req.method !== "POST" || clientEndpoint(req.url) === undefined) { fail("endpoint"); return; }
    res.once("finish", () => { if (res.statusCode >= 400) stop("request_refused"); });
    dispatch.call(relay, req, res);
  });
  return true;
}

interface Exercise {
  readonly options: CheckOptions;
  readonly server: ServerModule;
  readonly host: HostModule;
  readonly budget: Budget;
  readonly signal: AbortSignal;
  readonly words: readonly string[];
  readonly admitSend: () => boolean;
}

async function exercise(run: Exercise, id: ScenarioId, folder: string): Promise<ScenarioReport> {
  const { options, server, host, budget, words } = run;
  const cancel = new AbortController();
  const signal = AbortSignal.any([run.signal, cancel.signal, AbortSignal.timeout(SCENARIO_TIMEOUT_MS)]);
  let failure: CheckCode | undefined;
  const stop = (code: CheckCode): void => { failure ??= code; cancel.abort(); };
  const empty = (code: CheckCode): ScenarioReport => ({ id, code, guard: null, observation: null, usageRecords: 0 });
  if (signal.aborted) return empty(statusOf(signal));
  const scenario = await prepareScenario(id, folder);
  const clientHome = join(folder, "home");
  const clientConfig = join(folder, "claude-config");
  const stateDir = join(folder, "state");
  for (const dir of [clientHome, clientConfig, stateDir]) await mkdir(dir, { mode: 0o700 });
  const home = join(options.scratchRoot, "home");
  const env = { HOME: home, XDG_CACHE_HOME: join(options.scratchRoot, "cache"), TMPDIR: folder, LANG: "C" };
  const record = join(folder, "host.json");
  const session = { key: randomUUID() };
  const stream = clientStream(scenario, stop);
  const isolated = loadConfig({ configPath: join(folder, "probe.json"), globalConfigPath: false, env: {},
    readFile: () => JSON.stringify({ anthropic: { baseUrl: "http://127.0.0.1:1" }, providers: {
      cursor: { allowPaidModels: false, requestTimeoutMs: SCENARIO_TIMEOUT_MS, maxRunOutputTokens: MAX_OUTPUT_TOKENS },
      codex: { authFile: join(folder, "absent.json") },
    } }) });
  if (!isolated.ok) return empty("config_failed");
  const clock = (options.mode === "dry-run" ? options.clock : undefined) ?? {
    now: () => performance.now(), after: (ms: number, use: () => void) => { const timer = setTimeout(use, ms); return () => clearTimeout(timer); },
  };
  let guard: Guard | undefined;
  let childHost: ReturnType<typeof spawn> | undefined;
  let hostClosed: Promise<void> | undefined;
  const deps = server.buildDeps(isolated.value.config, { log: () => undefined }, { liveKeyEnv: {}, providerDeps: {
    cursor: { stateDir, clock, createHost: (input) => {
      const inner = host.createCursorHost({ ...server.liveCursorHostDeps({ ...input, env, home, clock }),
        spawn: (folders) => {
          if (signal.aborted || childHost !== undefined) throw new Error("host_start_refused");
          const child = spawn(process.execPath, ["--import", OBSERVER, join(options.root, "dist/cursor-sdk-host.js")], {
            cwd: folders.cwd, env: { ...cursorHostEnv(env, folders, input.modelCatalog), SUBSWITCH_LIVE_RECORD: record,
              SUBSWITCH_LIVE_SIMULATED: options.mode === "dry-run" ? "1" : "0" },
            shell: false, stdio: ["ignore", "ignore", "ignore", "pipe"],
          });
          childHost = child;
          hostClosed = new Promise((resolve) => child.once("close", () => resolve()));
          return child;
        },
      });
      guard = guardHost({ inner: { ...inner,
        send: (chat, prompt, limits) => signal.aborted ? Promise.resolve(err("relay_shutting_down")) : inner.send(chat, prompt, limits),
        answer: (chat, call, result) => signal.aborted ? Promise.resolve(err("relay_shutting_down")) : inner.answer(chat, call, result),
      }, scenario, budget, words, onFirstSend: () => {
        if (!signal.aborted && !run.admitSend()) stop("go_consume_failed");
        if (!signal.aborted) stream.later();
        // The host guard calls this before the SDK send. Do not return to that send after a refusal.
        if (signal.aborted) throw new Error("cursor_check_stopped");
      }, onStop: () => cancel.abort() });
      return guard.host;
    } },
  } });
  if (!deps.ok) return empty("config_failed");
  deps.value.forwardAnthropic.close?.();
  let relay: ReturnType<ServerModule["createProxyServer"]> | undefined;
  let port: number | undefined;
  let watch: ReturnType<typeof setInterval> | undefined;
  let observing = false;
  try {
    relay = server.createProxyServer({ ...deps.value,
      resolve: (model) => model === LIVE_MODEL ? deps.value.resolve(model) : { kind: "invalid_qualified" },
      forwardAnthropic: (req, res) => {
        req.resume();
        if (clientEndpoint(req.url) === "/v1/messages/count_tokens") res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":1}');
        else res.writeHead(400, { "x-should-retry": "false" }).end();
      },
    });
    if (!admitClient(relay, session.key, signal, stop)) return empty("config_failed");
    const listening = await server.listenServer(relay, 0, "127.0.0.1");
    const address = relay.address();
    if (!listening.ok || address === null || typeof address === "string") return empty("listen_failed");
    if (signal.aborted) return empty(statusOf(signal));
    port = address.port;
    watch = setInterval(() => {
      if (observing || signal.aborted) return;
      observing = true;
      void observationOf(record).then((seen) => {
        const code = seen === null ? undefined : observationFault(seen);
        if (code !== undefined) stop(code);
      }).finally(() => { observing = false; });
    }, 500);
    const client = options.mode === "dry-run" ? options.client : { command: "claude" };
    const child = await nativeProcess(client.command, [...(client.args ?? []), "--print", "--verbose", "--input-format", "stream-json",
      "--output-format", "stream-json", "--setting-sources", "project", "--no-session-persistence", "--permission-mode", "dontAsk",
      "--settings", '{"disableAllHooks":true}', "--allowedTools", `Read,${LOOKUP_TOOL}`, "--model", LIVE_MODEL, "--effort", "low", ...scenario.args], {
      cwd: scenario.work, signal, maxBytes: MAX_CLIENT_BYTES, timeoutMs: SCENARIO_TIMEOUT_MS, streamInput: stream.streamInput,
      env: { PATH: process.env["PATH"], HOME: clientHome, CLAUDE_CONFIG_DIR: clientConfig,
        ...claudeClientEnv(MAX_OUTPUT_TOKENS), ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
        ANTHROPIC_AUTH_TOKEN: session.key },
    });
    if (failure === undefined && guard?.facts().stopped == null) {
      const code = signal.aborted ? statusOf(signal) : child.failure === "timeout" ? "timeout" :
        child.failure !== undefined || child.code !== 0 ? "client_failed" : !stream.passed() ? "answer" : undefined;
      if (code !== undefined) stop(code);
    }
  } catch { stop(signal.aborted ? statusOf(signal) : "check_failed"); }
  finally {
    clearInterval(watch);
    cancel.abort();
    const hardStop = setTimeout(() => childHost?.kill("SIGKILL"), 3_000);
    try {
      const cleanup = await Promise.allSettled([
        ...(relay === undefined ? [] : [close(relay)]), deps.value.shutdownProviders(), guard?.host.stop() ?? Promise.resolve(),
        hostClosed ?? Promise.resolve(),
      ]);
      if (cleanup.some(({ status }) => status !== "fulfilled")) stop("cleanup_failed");
    } finally { clearTimeout(hardStop); }
  }
  const facts = guard?.facts() ?? null;
  const observation = await observationOf(record);
  const usageRecords = port === undefined ? 0 : await checkUsage(stateDir, port, id, guard?.totals() ?? []);
  const laterTextOK = facts?.laterText === "after_result" || (id === "L2" && facts?.laterText === "in_history");
  let code = facts?.stopped ?? (observation === null ? undefined : observationFault(observation)) ?? failure;
  if (code === undefined) {
    if (observation?.final !== true) code = "observer_missing";
    else if (facts === null || !scenario.needed.every((tool) => facts.toolsUsed.includes(tool))) code = "tools_missing";
    else if (!laterTextOK) code = "later_text";
    else if (usageRecords === 0 || facts.modelCalls === 0 || usageRecords !== facts.sends) code = "usage_mismatch";
  }
  return { id, code: code ?? null, guard: facts, observation, usageRecords };
}

/** Use a populated install tree, and a scratch home and cache. This function never installs or signs in. */
export async function runCheck(options: CheckOptions): Promise<CheckReport> {
  const mode = options.mode === "live" ? "live" : "simulated";
  const signal = AbortSignal.any([options.signal ?? new AbortController().signal, AbortSignal.timeout(CHECK_TIMEOUT_MS)]);
  const budget = createBudget();
  const scenarios: ScenarioReport[] = [];
  const report = (code: CheckCode | null): CheckReport => ({ mode, success: code === null, code, budget: budget.totals(), scenarios });
  let scratch: string | undefined;
  let evidence: string | undefined;
  let code: CheckCode | null = null;
  try {
    if (signal.aborted) return report(statusOf(signal));
    let admitSend = () => true;
    if (options.mode === "live") {
      const ready = await preflightLive(options);
      if (!ready.ok) return report(ready.error);
      let used = false;
      admitSend = () => used ||= takeGo(options.scratchRoot, ready.value);
      await delay(COOLDOWN_MS, undefined, { signal });
    } else {
      if (!plainAbsolute(options.scratchRoot) || !await ownFolder(options.scratchRoot)) return report("scratch_root_invalid");
      if (!plainAbsolute(options.evidenceRoot) || !await privateFolder(options.evidenceRoot)) return report("evidence_root_invalid");
      if (!await checkFakeSdk(options.root)) return report("fake_sdk_required");
    }
    if (signal.aborted) return report(statusOf(signal));
    if (!await prepareHostPaths(options.scratchRoot)) return report("scratch_root_invalid");
    evidence = await mkdtemp(join(options.evidenceRoot, "cursor-check-"));
    scratch = await mkdtemp(join(options.scratchRoot, "cursor-run-"));
    const account = userInfo();
    const words = [account.username, account.homedir, process.env["USER"] ?? "", process.env["LOGNAME"] ?? ""];
    const moduleAt = (name: string) => pathToFileURL(join(options.root, "dist", `${name}.js`)).href;
    const server: ServerModule = await import(moduleAt("server"));
    const host: HostModule = await import(moduleAt("cursor-host"));
    const run = { options, server, host, budget, signal, words, admitSend };
    for (const id of SCENARIO_IDS) {
      if (signal.aborted) { code = statusOf(signal); break; }
      const folder = await mkdtemp(join(scratch, `${id}-`));
      const step = await exercise(run, id, folder);
      scenarios.push(step);
      if (step.code !== null) { code = step.code; break; }
    }
  } catch { code = signal.aborted ? statusOf(signal) : "check_failed"; }
  finally {
    if (scratch !== undefined) {
      if (!await rm(scratch, { recursive: true, force: true }).then(() => true, () => false)) code = "cleanup_failed";
    }
  }
  if (code === null && signal.aborted) code = statusOf(signal);
  const result = report(code);
  if (evidence !== undefined) {
    try { await writeFile(join(evidence, "report.json"), `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600, flag: "wx" }); }
    catch { return report("report_failed"); }
  }
  return result;
}

function parseArgs(args: readonly string[], signal: AbortSignal): CheckOptions | undefined {
  const [mode, ...pairs] = args;
  if (mode !== "--live" && mode !== "--dry-run") return undefined;
  if (pairs.length !== (mode === "--live" ? 6 : 8)) return undefined;
  const values = new Map<string, string>();
  for (let index = 0; index < pairs.length; index += 2) {
    const key = pairs[index], value = pairs[index + 1];
    if (key === undefined || value === undefined || !plainAbsolute(value) || values.has(key)) return undefined;
    values.set(key, value);
  }
  const root = values.get("--root"), scratchRoot = values.get("--scratch-root"), evidenceRoot = values.get("--evidence-root");
  if (root === undefined || scratchRoot === undefined || evidenceRoot === undefined) return undefined;
  const folders = { root, scratchRoot, evidenceRoot, signal };
  if (mode === "--live") return { ...folders, mode: "live" };
  const command = values.get("--client");
  return command === undefined ? undefined : { ...folders, mode: "dry-run", client: { command } };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cancel = new AbortController();
  const stop = () => cancel.abort();
  for (const name of SIGNALS) process.on(name, stop);
  try {
    const options = parseArgs(process.argv.slice(2), cancel.signal);
    const { success, code } = options === undefined ? { success: false, code: "invalid_input" } : await runCheck(options);
    process.stdout.write(`${JSON.stringify({ success, code })}\n`);
    process.exitCode = success ? 0 : options === undefined ? 2 : 1;
  } finally { for (const name of SIGNALS) process.off(name, stop); }
}
