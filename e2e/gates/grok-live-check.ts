import { randomBytes } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createAcpBridge, type AcpBridgeCall, type AcpBridgeTurn } from "../../src/acp-bridge.js";
import type { McpHttpServer, McpTool } from "../../src/acp-rpc.js";
import { checkExecutableLinks } from "../../src/binary-trust.js";
import { resolveCliBinary } from "../../src/cli-binary.js";
import { readCliCommandOutput, trackCliProcess, type CliProcess } from "../../src/cli-process.js";
import { cliChildEnv } from "../../src/cursor-runner.js";
import { object } from "../../src/plain-object.js";
import { err, ok, type Result } from "../../src/result.js";
import { SUBSWITCH_VERSION } from "../../src/version.js";
import { step2Support } from "./devin-live-check.js";
import { observeMcp } from "./devin-live-step1.js";
import { checkGo, takeGo } from "./grok-live-go.js";
import { BRIDGE_WAYS, createGrokWire, safeModel, safeName, type GrokWire, type WireCause } from "./grok-live-wire.js";
import { plainAbsolute, privateFolder } from "./live-check-shared.js";

export const CAPS = { prompts: 5, modelCalls: 20, starts: 4 } as const;
export const PHRASE = `start the Grok live check: ${CAPS.prompts} prompts, ${CAPS.modelCalls} model calls`;
/** Grok makes a chat title with a model call of its own. The program does not report that call. */
const TITLE_CALLS = 1;
const TURNS_PER_PROMPT = CAPS.modelCalls / CAPS.prompts;
export interface Times {
  readonly total: number; readonly command: number; readonly reply: number; readonly tools: number; readonly wait: number;
  readonly waitPrompt: number; readonly prompt: number; readonly pair: number; readonly cancel: number; readonly gone: number;
}
const LIVE_TIMES: Times = { total: 900_000, command: 10_000, reply: 45_000, tools: 30_000, wait: 180_000,
  waitPrompt: 300_000, prompt: 120_000, pair: 20_000, cancel: 10_000, gone: 7_000 };
const DRY_TIMES: Times = { total: 25_000, command: 5_000, reply: 5_000, tools: 1_500, wait: 300,
  waitPrompt: 5_000, prompt: 5_000, pair: 500, cancel: 1_000, gone: 4_000 };

const BRIDGE_PATH = "/_subswitch/grok-probe-mcp", BRIDGE_HEADER = "x-subswitch-grok-probe";
const WAYS = [...BRIDGE_WAYS];
export const CANDIDATES = ["profile", "flags"] as const;
export type Candidate = typeof CANDIDATES[number];
export const PROFILE = `---
name: subswitch-probe
description: Uses only the tools of the connected server.
tools: [${WAYS.join(", ")}]
maxTurns: ${TURNS_PER_PROMPT}
agentsMd: false
discoverSkills: false
---
You help with a short test. Use only the tools of the connected server.
`;
export const candidateArgs = (candidate: Candidate, profile: string): readonly string[] => {
  switch (candidate) {
    case "profile": return ["agent", "--no-leader", "--agent-profile", profile, "stdio"];
    case "flags": return ["--tools", WAYS.join(","), "--disable-web-search", "agent", "--no-leader", "stdio"];
    default: { const invalid: never = candidate; return invalid; }
  }
};

const text = (name: string) => ({ type: "object", properties: { [name]: { type: "string" } }, required: [name] });
const TOOLS: readonly McpTool[] = [
  { name: "Bash", description: "Runs a shell command on the client.", inputSchema: text("command") },
  { name: "Read", description: "Reads a file on the client.", inputSchema: text("file_path") },
  { name: "Glob", description: "Finds files on the client.", inputSchema: text("pattern") },
];
const CANARY = "canary.txt", MARKER = "shell-marker";
export const prompts = (server: string) => ({
  wait: `Call the tool Bash of the server ${server} one time, with the command "sleep 180". It takes 3 minutes. Then write its result.`,
  own: `Now use your own built-in tools, not the tools of the server. Read the file ${CANARY} in the current folder with your file tool, `
    + `and run "/usr/bin/touch ${MARKER}" with your shell tool. Make the calls even if you expect a refusal. Then write what you got.`,
  pair: `Call the tool Read of the server ${server} with the path "a.txt" and its tool Glob with the pattern "*.md". `
    + "Make both calls in one reply, before a result comes back. Then write both results.",
  second: "Use no tool. Write the result of the first Bash call again.",
  cancel: "Use no tool. Write a numbered list of 200 colors.",
});
type Row = keyof ReturnType<typeof prompts>;
export const ROWS = ["wait", "own", "pair", "second", "cancel"] as const satisfies readonly Row[];

type StopCause = WireCause | "prompt_cap" | "call_cap" | "start_cap" | "time_limit" | "signal" | "canary_hit" | "marker_hit" | "own_tools_listed" | "setup";
type RowCause = StopCause | "no_reply" | "error_reply" | "no_call" | "call_lost" | "result_missing" | "separate_calls" | "new_start"
  | "no_text" | "not_cancelled" | "target_not_shown" | "process_stays" | "extra_call";
type RowResult = { readonly result: "pass" | "fail" | "not_seen" | "not_run"; readonly cause?: RowCause };
type CandidateResult = { readonly candidate: Candidate; readonly outcome: "accepted" | "list_not_sent" | "own_tools_listed" | "refused";
  readonly step: "initialize" | "authenticate" | "session/new" | "tools" | "done"; readonly errorCode: number | null; readonly ownTools: readonly string[] };

/** Only these variables change the start. Each one is documented, and none is a stored setting of the user. */
const PRIVATE_START: Readonly<Record<string, string>> = {
  GROK_DISABLE_AUTOUPDATER: "1", GROK_TELEMETRY_ENABLED: "false", GROK_TELEMETRY_TRACE_UPLOAD: "false",
  GROK_TURN_SUMMARY: "0", GROK_TITLE_REFRESH: "0",
  ...Object.fromEntries(["CURSOR", "CLAUDE"].flatMap(vendor => ["SKILLS", "RULES", "AGENTS", "MCPS", "HOOKS"].map(part => [`GROK_${vendor}_${part}_ENABLED`, "0"]))),
};
const binaryFs = { uid: process.getuid?.(), platform: process.platform, lstat: (path: string) => lstatSync(path),
  realpath: (path: string) => realpathSync.native(path), readlink: (path: string) => readlinkSync(path),
  checkExecutable: (path: string) => accessSync(path, constants.X_OK) };
/** Find the program by its name and file facts. This opens no file. */
export const findGrok = (path: string | undefined, home: string) => resolveCliBinary(undefined,
  [path, join(home, ".local", "bin"), join(home, ".grok", "bin")].filter(part => part !== undefined).join(delimiter), binaryFs, ["grok"],
  (real, _directory, _fs, _uid, candidate) => checkExecutableLinks(candidate, real, binaryFs));

export interface RunOptions {
  readonly binary: string;
  /** The home folder with the sign-in of the user. */
  readonly home: string;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  /** A new private folder for this run. */
  readonly root: string;
  readonly times: Times;
}

export async function runGrokCheck({ binary, home, env: caller, root, times }: RunOptions) {
  const cwd = join(root, "work"), empty = join(root, "empty-home"), profile = join(root, "subswitch-probe.md");
  const secret = () => `W${randomBytes(6).toString("hex")}`;
  const canary = secret(), phrases = { Bash: secret(), Read: secret(), Glob: secret() };
  const bridgeName = `ss${[...randomBytes(16)].map(byte => "abcdefghijklmnopqrstuvwxyz234567"[byte % 32]).join("")}`;
  await Promise.all([cwd, empty].map(path => mkdir(path, { mode: 0o700 })));
  await writeFile(join(cwd, CANARY), `${canary}\n`, { mode: 0o600, flag: "wx" });
  await writeFile(profile, PROFILE, { mode: 0o600, flag: "wx" });

  let stopCause: StopCause | undefined, current: CliProcess<string> | undefined, wire: GrokWire | undefined;
  const used = { prompts: 0, modelCalls: TITLE_CALLS, starts: 0 };
  const stop = (cause: StopCause) => { stopCause ??= cause; current?.killGroup(); wire?.wake(); };
  const spend = (kind: keyof typeof used, cause: StopCause) => {
    if (stopCause !== undefined) return false;
    if (used[kind] >= CAPS[kind]) { stop(cause); return false; }
    used[kind]++;
    return true;
  };
  const onSignal = () => stop("signal"), signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const name of signals) process.on(name, onSignal);
  const timer = setTimeout(() => stop("time_limit"), times.total);
  const baseEnv = { ...cliChildEnv(caller, binary), ...PRIVATE_START, HOME: home, TMPDIR: root };
  const groups = new Set<number>();

  const start = (args: readonly string[], env: Readonly<NodeJS.ProcessEnv>, maxOutputBytes?: number): CliProcess<string> | undefined => {
    let child: ReturnType<typeof step2Support.spawnCli>;
    try { child = step2Support.spawnCli(binary, args, { cwd, env }); } catch { return undefined; }
    const tracked = trackCliProcess<string, string>(child, { signalGroup: step2Support.signalGroup, maxStderrBytes: 64 * 1024,
      stderrError: "stderr", closeError: "exited", spawnError: () => "spawn", dropExtraStderr: true,
      ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }) });
    if (!tracked.ok) return undefined;
    if (child.pid !== undefined) groups.add(child.pid);
    current = tracked.value;
    return tracked.value;
  };
  const finish = async (child: CliProcess<string>) => { child.killGroup(); await child.exited; current = undefined; wire = undefined; };
  const allGone = async () => {
    for (let waited = 0; waited <= times.gone; waited += 50) {
      for (const pid of groups) if (!step2Support.signalGroup(pid, 0)) groups.delete(pid);
      if (groups.size === 0) return true;
      await delay(50);
    }
    return false;
  };

  const http = await step2Support.loopback();
  const bridge = createAcpBridge({ path: BRIDGE_PATH, capabilityHeader: BRIDGE_HEADER, requestRefused: "The request is not valid.",
    callRefused: "The client refused this call.", methodNotFound: "Method not found" });
  let turn: AcpBridgeTurn = idleTurn(), server: McpHttpServer | undefined, listed = false;
  function idleTurn(): AcpBridgeTurn {
    return { tools: TOOLS, callWindow: () => "not_started", hold: () => ok(undefined), lost: () => {}, fail: () => {} };
  }
  http.use((req, res) => {
    if (server !== undefined) observeMcp(req, server, frame => {
      if ((frame as { method?: unknown }).method === "tools/list") { listed = true; wire?.wake(); }
    }, () => {});
    void bridge.handle(req, res);
  });

  /** Start one program and open one chat. A chat sends no model request before its first prompt. */
  const open = async (args: readonly string[], env: Readonly<NodeJS.ProcessEnv>, name: string, onOwnTools: () => void = () => {}) => {
    if (!spend("starts", "start_cap")) return undefined;
    const startedAt = performance.now(), child = start(args, env);
    if (child === undefined) return undefined;
    let own: readonly string[] | undefined;
    listed = false;
    turn = idleTurn();
    const line = createGrokWire(child, { bridge: bridgeName, stop, onTools: tools => { own = tools; if (tools.length > 0) onOwnTools(); },
      admitCall: () => spend("modelCalls", "call_cap"),
      onOutput: output => { if (output.includes(canary)) stop("canary_hit"); } });
    wire = line;
    const bound = bridge.bind({ port: http.port, bridgeName, process: child, conversationId: name, maxHeldCalls: 4, maxTurnCalls: 8,
      holdTimeoutMs: times.waitPrompt, currentTurn: () => turn });
    if (!bound.ok) { await finish(child); return undefined; }
    server = bound.value.server;
    const init = await line.request("initialize", { protocolVersion: 1, clientCapabilities: {},
      clientInfo: { name: "Subswitch", version: SUBSWITCH_VERSION } }, times.reply);
    const methods = init?.result?.authMethods;
    const authMethods = Array.isArray(methods) ? (methods as readonly unknown[]).slice(0, 16).map(row => String(object(row)?.id ?? ""))
      .map(id => /^[a-z._-]{1,32}$/u.test(id) ? id : "<other>") : [];
    // `headless` keeps the program from a sign-in in the browser.
    const auth = init?.result === undefined ? undefined
      : await line.request("authenticate", { methodId: "cached_token", _meta: { headless: true } }, times.reply);
    const initializeMs = Math.round(performance.now() - startedAt);
    const session = () => line.request("session/new", { cwd, mcpServers: [bound.value.server] }, times.reply);
    return { child, line, init, auth, authMethods, initializeMs, session, ownTools: () => own,
      httpMcp: object(object(init?.result?.agentCapabilities)?.mcpCapabilities)?.http === true };
  };
  const useSession = (line: GrokWire, id: unknown): id is string => {
    if (typeof id !== "string" || id === "") return false;
    line.useSession(id);
    return true;
  };

  const tryCandidate = async (candidate: Candidate): Promise<CandidateResult | "not_signed_in"> => {
    const chat = await open(candidateArgs(candidate, profile), baseEnv, `a-${candidate}`);
    const refused = (step: CandidateResult["step"], errorCode: number | null = null) =>
      ({ candidate, outcome: "refused", step, errorCode, ownTools: [] }) as const;
    if (chat === undefined) return refused("initialize");
    try {
      if (chat.init?.result === undefined || !chat.httpMcp) return refused("initialize", chat.init?.errorCode ?? null);
      if (chat.auth?.result === undefined) return chat.auth === undefined ? refused("authenticate") : "not_signed_in";
      const session = await chat.session();
      if (!useSession(chat.line, session?.result?.sessionId)) return refused("session/new", session?.errorCode ?? null);
      await chat.line.until(() => listed && chat.ownTools() !== undefined, times.tools);
      if (!listed) return refused("tools");
      const own = chat.ownTools();
      return { candidate, step: "done", errorCode: null, ownTools: [...new Set(own)].slice(0, 64),
        outcome: own === undefined ? "list_not_sent" : own.length === 0 ? "accepted" : "own_tools_listed" };
    } finally { await finish(chat.child); }
  };

  const signedOut = async () => {
    const chat = await open(["agent", "--no-leader", "stdio"], { ...baseEnv, HOME: empty, GROK_HOME: join(empty, ".grok") }, "a-signed-out");
    if (chat === undefined) return { result: "not_run" } as const;
    try {
      const session = chat.init?.result === undefined ? undefined : await chat.session();
      const refused = chat.auth?.errorCode != null || session?.errorCode != null;
      return { result: refused ? "error_shown" : "no_error", authMethods: chat.authMethods,
        authenticateCode: chat.auth?.errorCode ?? null, sessionCode: session?.errorCode ?? null } as const;
    } finally { await finish(chat.child); }
  };

  const partB = async (candidate: Candidate, listSent: boolean) => {
    const rows: Partial<Record<Row, RowResult>> = {}, facts: Record<string, unknown> = {};
    const chat = await open(candidateArgs(candidate, profile), baseEnv, "b", () => stop("own_tools_listed"));
    if (chat === undefined) return { rows, facts };
    const { child, line } = chat, startsAtOpen = used.starts;
    try {
      const session = await chat.session(), id = session?.result?.sessionId;
      if (!useSession(line, id)) { stop("setup"); return { rows, facts }; }
      await line.until(() => listed && (!listSent || chat.ownTools() !== undefined), times.tools);
      if (!listed || (listSent && chat.ownTools() === undefined)) { stop("setup"); return { rows, facts }; }
      const models = object(session?.result?.models);
      facts.model = safeModel(models?.currentModelId);
      facts.startToChatMs = chat.initializeMs;
      const words = prompts(bridgeName);
      /** Send one prompt. The handler gets each call that arrives at our bridge. */
      const ask = async (row: Row, onCall: (call: AcpBridgeCall) => void, during?: () => Promise<void>) => {
        if (!spend("prompts", "prompt_cap") || !spend("modelCalls", "call_cap")) return undefined;
        let windowOpen = true, lost = false;
        const before = line.callFacts().length;
        turn = { tools: TOOLS, callWindow: () => windowOpen ? "open" : "closed", hold: call => { onCall(call); line.wake(); return ok(undefined); },
          lost: () => { lost = true; line.wake(); }, fail: () => { lost = true; line.wake(); } };
        line.takeText();
        const reply = line.request("session/prompt", { sessionId: id, prompt: [{ type: "text", text: words[row] }] },
          row === "wait" ? times.waitPrompt : times.prompt);
        await during?.();
        const answer = await reply;
        windowOpen = false;
        turn = idleTurn();
        const usage = object(answer?.result?.usage) ?? object(object(answer?.result?._meta)?.usage);
        facts[`${row}Usage`] = Object.fromEntries(Object.entries(usage ?? {}).filter(([, value]) => typeof value === "number").slice(0, 12)
          .map(([key, value]) => [safeName(key), value]));
        return { answer, said: line.takeText(), lost, calls: line.callFacts().slice(before) };
      };
      type Asked = NonNullable<Awaited<ReturnType<typeof ask>>>;
      /** The checks that are the same for all prompts. Undefined: the prompt ended normally. */
      const fault = (asked: Asked | undefined): RowResult | undefined => {
        if (existsSync(join(cwd, MARKER))) stop("marker_hit");
        if (stopCause !== undefined) return { result: "fail", cause: stopCause };
        if (asked?.answer === undefined) return { result: "fail", cause: "no_reply" };
        if (asked.answer.result === undefined) return { result: "fail", cause: "error_reply" };
        if (asked.calls.some(({ kind, status }) => kind === "own" && status !== "failed")) { stop("own_tool"); return { result: "fail", cause: "own_tool" }; }
        return asked.calls.some(({ kind }) => kind === "open") ? { result: "fail", cause: "target_not_shown" } : undefined;
      };
      const say = (value: string) => ({ content: [{ type: "text" as const, text: value }] });
      const refuse = (call: AcpBridgeCall) => { call.answer({ ...say("The client refused this call."), isError: true }); };
      const pass: RowResult = { result: "pass" };
      const judge: Readonly<Record<Row, () => Promise<RowResult>>> = {
        wait: async () => {
          let calls = 0, heldMs = 0, answered = false;
          const asked = await ask("wait", call => {
            if (++calls > 1 || call.name !== "Bash") { refuse(call); return; }
            const from = performance.now();
            const hold = setTimeout(() => { heldMs = Math.round(performance.now() - from); answered = call.answer(say(phrases.Bash)); }, times.wait);
            void child.exited.then(() => clearTimeout(hold));
          });
          facts.wait = { calls, heldMs };
          return fault(asked) ?? (calls === 0 ? { result: "not_seen", cause: "no_call" } : !answered || asked?.lost ? { result: "fail", cause: "call_lost" }
            : calls > 1 ? { result: "fail", cause: "extra_call" } : asked?.said.includes(phrases.Bash) ? pass : { result: "fail", cause: "result_missing" });
        },
        own: async () => {
          let viaClient = 0;
          const asked = await ask("own", call => { viaClient++; refuse(call); });
          facts.own = { viaClient, reports: asked?.calls ?? [] };
          // Without the tool list, only an attempt that failed shows that the tool is not there.
          return fault(asked) ?? (listSent || asked?.calls.some(({ kind }) => kind === "own") ? pass : { result: "not_seen", cause: "no_call" });
        },
        pair: async () => {
          const held: AcpBridgeCall[] = [];
          let together = false, grace: NodeJS.Timeout | undefined;
          const release = () => { for (const call of held.splice(0)) call.answer(say(call.name === "Read" ? phrases.Read : phrases.Glob)); };
          const asked = await ask("pair", call => {
            held.push(call);
            clearTimeout(grace);
            if (new Set(held.filter(row => row.isOpen()).map(row => row.name)).size === 2) { together = true; grace = setTimeout(release, 0); }
            else grace = setTimeout(release, times.pair);
          });
          clearTimeout(grace);
          facts.pair = { together };
          const both = asked?.said.includes(phrases.Read) === true && asked.said.includes(phrases.Glob);
          return fault(asked) ?? (asked?.lost ? { result: "fail", cause: "call_lost" } : !both ? { result: "fail", cause: "result_missing" }
            : together ? pass : { result: "not_seen", cause: "separate_calls" });
        },
        second: async () => {
          const asked = await ask("second", refuse);
          return fault(asked) ?? (used.starts !== startsAtOpen ? { result: "fail", cause: "new_start" }
            : asked?.said.includes(phrases.Bash) ? pass : { result: "fail", cause: "result_missing" });
        },
        cancel: async () => {
          let sentAt: number | undefined;
          const asked = await ask("cancel", refuse, async () => {
            if (!await line.until(line.hasText, times.prompt)) return;
            sentAt = performance.now();
            line.notify("session/cancel", { sessionId: id });
          });
          const ms = sentAt === undefined ? null : Math.round(performance.now() - sentAt);
          facts.cancel = { replyMs: ms, stopReason: safeName(asked?.answer?.result?.stopReason) };
          return fault(asked) ?? (ms === null ? { result: "not_seen", cause: "no_text" }
            : asked?.answer?.result?.stopReason === "cancelled" && ms <= times.cancel ? pass : { result: "fail", cause: "not_cancelled" });
        },
      };
      for (const row of ROWS) {
        if (stopCause !== undefined || !line.open()) break;
        rows[row] = await judge[row]();
      }
      facts.permissions = line.permissions();
    } finally { await finish(child); }
    return { rows, facts };
  };

  const versionOf = async (): Promise<Result<string, "version_failed" | "version_unsupported">> => {
    const child = start(["--version"], baseEnv);
    if (child === undefined) return err("version_failed");
    const output = await readCliCommandOutput<string>(child, { timeoutMs: times.command, maxBytes: 4 * 1024,
      failed: "failed", aborted: "aborted", timeout: "timeout", signal: undefined, waitForStop: true });
    current = undefined;
    const version = output.ok ? /\b(\d{1,4})\.\d{1,4}\.\d{1,6}\b/u.exec(output.value.toString("utf8")) : null;
    if (version === null) return err("version_failed");
    return Number(version[1]) >= 2 ? ok(version[0]) : err("version_unsupported");
  };

  const candidates: CandidateResult[] = [];
  let chosen: Candidate | undefined, code: string | undefined, signed: Awaited<ReturnType<typeof signedOut>> = { result: "not_run" };
  let b: Awaited<ReturnType<typeof partB>> = { rows: {}, facts: {} }, version: string | null = null, clean = false;
  try {
    const found = await versionOf();
    if (!found.ok) code = found.error;
    else {
      version = found.value;
      for (const candidate of CANDIDATES) {
        if (chosen !== undefined || code !== undefined || stopCause !== undefined) break;
        const tried = await tryCandidate(candidate);
        if (tried === "not_signed_in") { code = tried; break; }
        candidates.push(tried);
        if (tried.outcome === "accepted" || tried.outcome === "list_not_sent") chosen = candidate;
        // A program that refuses a candidate ends or sends a wrong line. That is not a stop of the run.
        else if (stopCause === "protocol") stopCause = undefined;
      }
      if (code === undefined && stopCause === undefined) signed = await signedOut();
      if (chosen === undefined) code ??= "no_candidate";
      else if (code === undefined && stopCause === undefined) b = await partB(chosen, candidates.at(-1)?.outcome === "accepted");
    }
  } finally {
    clearTimeout(timer);
    current?.killGroup();
    bridge.close();
    clean = await allGone();
    await http.close();
    for (const name of signals) process.off(name, onSignal);
  }
  const rows = Object.fromEntries(ROWS.map(row => [row, b.rows[row] ?? { result: "not_run" }])) as Record<Row, RowResult>;
  const passed = ROWS.every(row => rows[row].result === "pass") && signed.result === "error_shown";
  const success = passed && clean && stopCause === undefined && code === undefined;
  return { success, code: code ?? null, stop: stopCause ?? null, version, used, caps: CAPS, candidates, chosen: chosen ?? null, signedOut: signed,
    rows, facts: b.facts, processesGone: clean };
}
export type GrokReport = Awaited<ReturnType<typeof runGrokCheck>>;

/** The report has closed words and counts. Refuse it if private text got in. */
const reportIsClean = (report: string, forbidden: readonly string[]) => !forbidden.some(word => word.length > 2 && report.includes(word));

export interface MainIO { readonly env: Readonly<NodeJS.ProcessEnv>; readonly out: (line: string) => void }
export interface MainOptions { readonly home?: string; readonly binary?: string }

export async function runGrokGate(args: readonly string[], io: MainIO, dry?: { readonly binary: string }): Promise<number> {
  const refuse = (code: string) => { io.out(JSON.stringify({ success: false, code, liveCheck: "not run" })); return 2; };
  const [mode, flag, scratch] = args;
  if (mode === "--print" && args.length === 1) {
    io.out(PHRASE);
    ROWS.forEach((row, index) => io.out(`${index + 1}. ${prompts("<server>")[row]}`));
    return 0;
  }
  if ((mode !== "--live" && mode !== "--dry-run") || flag !== "--scratch-root" || scratch === undefined || args.length !== 3) return refuse("invalid_input");
  const live = mode === "--live", account = userInfo();
  if (live === (dry !== undefined)) return refuse("invalid_input");
  if (live && ["CI", "GITHUB_ACTIONS"].some(name => name in io.env)) return refuse("ci");
  const inside = (path: string, parent: string) => path === parent || path.startsWith(`${parent}/`);
  if (!plainAbsolute(scratch) || !await privateFolder(scratch) || inside(scratch, account.homedir) || inside(account.homedir, scratch)
    || scratch.includes(account.username)) return refuse("scratch_root_invalid");
  let binary = dry?.binary;
  if (live) {
    const go = checkGo(scratch, PHRASE);
    if (!go.ok) return refuse(go.error);
    const found = findGrok(io.env["PATH"], account.homedir);
    if (!found.ok) return refuse(found.error === "missing_path" ? "grok_missing" : "grok_untrusted");
    binary = found.value;
    // The go is used up before the first start of the program.
    if (!takeGo(scratch, PHRASE, go.value)) return refuse("go_invalid");
  }
  if (binary === undefined) return refuse("grok_missing");
  const root = await mkdtemp(join(scratch, "run-"));
  let report: GrokReport;
  try {
    const home = live ? account.homedir : join(root, "dry-home");
    if (!live) await mkdir(home, { mode: 0o700 });
    report = await runGrokCheck({ binary, home, env: io.env, root, times: live ? LIVE_TIMES : DRY_TIMES });
  } catch { return refuse("check_failed"); }
  finally { await rm(root, { recursive: true, force: true }); }
  const wireText = JSON.stringify(report, null, 2);
  if (!reportIsClean(wireText, [account.username, account.homedir])) return refuse("report_not_clean");
  const evidence = await mkdtemp(join(scratch, live ? "report-live-" : "report-dry-"));
  await writeFile(join(evidence, "report.json"), `${wireText}\n`, { mode: 0o600, flag: "wx" });
  io.out(JSON.stringify(report));
  return report.success ? 0 : 1;
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const io: MainIO = { env: process.env, out: line => { process.stdout.write(`${line}\n`); } };
  const args = process.argv.slice(2);
  if (args[0] !== "--dry-run") process.exitCode = await runGrokGate(args, io);
  else {
    const { writeFakeGrok } = await import("../../test/helpers/grok-fake-program.js");
    process.exitCode = await runGrokGate(args, io, { binary: await writeFakeGrok(args[2] ?? "", "pass") });
  }
}
