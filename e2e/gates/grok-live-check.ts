import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { object } from "../../src/plain-object.js";
import { createBudget, LIMITS, runTimes, SMALL_LIMITS, type LowerCaps } from "./grok-live-budget.js";
import { CHILD, claudeClient, PARENT, PARENT_MODEL, prepareProject, PROMPTS, sameFile, SMALL_NAME, type Client, type ModelName, type Project, type Reply } from "./grok-live-client.js";
import { judgeBridge, judgeEdit, judgeLarge, judgeModel, judgeOwn, judgeSlash, judgeUpstream, judgeWait, ownFault, safeName, slashCommand, type Fault,
  type Outcome, type SLASH_COMMANDS, type Step, type Stopped, type Verdict } from "./grok-live-facts.js";
import { checkTree, consumeGo, GO, isSha } from "./grok-live-go.js";
import { absent, probeRelay } from "./grok-live-relay.js";
import { lostTurn, SMALL_COMMANDS, SMALL_ORDER, SMALL_ROWS, smallSteps, smallWait, type SmallScript } from "./grok-live-small.js";
import { wireEvidence, type MethodGroup } from "./grok-live-wire.js";
import type { FakeClientOptions } from "../../test/helpers/grok-live-fake-client.js";
import type { GrokFakeStep } from "../../test/helpers/grok-fake-acp.js";
import { plainAbsolute, privateFolder } from "./live-check-shared.js";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const git = (args: readonly string[]) => {
  try { return execFileSync("/usr/bin/git", ["-C", repo, ...args], { env: { PATH: "/usr/bin:/bin", LANG: "C" },
    encoding: "utf8", timeout: 5_000, maxBuffer: 64 * 1024, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"] }); }
  catch { return undefined; }
};
const gitSha = () => git(["rev-parse", "HEAD"])?.trim() ?? "";
const inside = (path: string, base: string) => path === base || path.startsWith(`${base === "/" ? "" : base}${sep}`);
const permitsScratch = async (root: string, home: string) => plainAbsolute(root) && /^\/[A-Za-z0-9_./-]+$/u.test(root)
  && !inside(root, home) && !inside(home, root) && !inside(root, repo) && !inside(repo, root) && await privateFolder(root);

const ROWS = ["edit", "bridge_call", "large_result", "second_model", "wait", "own_tools", "slash_text", "anthropic", "cleanup"] as const;
type Row = typeof ROWS[number] | typeof SMALL_ROWS[number];
type Next = "release_possible" | "stop_orchestrator" | "stop_no_merge";
const next: Readonly<Record<Row, Next>> = { edit: "stop_no_merge", bridge_call: "stop_orchestrator", slash_text: "stop_orchestrator", large_result: "stop_orchestrator", second_model: "release_possible",
  wait: "release_possible", own_tools: "stop_no_merge", anthropic: "stop_no_merge", cleanup: "stop_no_merge",
  slash_first: "stop_orchestrator", slash_later: "stop_orchestrator" };
const nextOf = (row: Row, { result, cause }: Verdict): Next =>
  row === "wait" && cause !== "short_wait" && (result === "fail" || result === "not_proven") ? "stop_no_merge" : next[row];
const SHOWN_TOOLS = 40, REPORT_BYTES = 128 * 1024;
const PROMPT_ORDER = ["work", "slash", "own", "wait"] as const;
type PromptName = typeof PROMPT_ORDER[number] | typeof SMALL_ORDER[number];

/** Changes for a rehearsal with the fake program. A live run ignores them. */
interface Rehearsal extends FakeClientOptions, SmallScript {
  /** The fake program closes a tool call of its first chat at this total time, or after this time with no byte. */
  readonly callLimitMs?: number;
  readonly callIdleLimitMs?: number;
  /** The time between two signs of life of the relay. */
  readonly keepAliveMs?: number;
  /** The fake program refuses the second model with an error reply. */
  readonly fakeRefusal?: true;
  /** Use the hold and the time limits of a live run. */
  readonly fullWait?: true;
  readonly work?: (project: Project) => readonly GrokFakeStep[];
  readonly own?: (project: Project) => readonly GrokFakeStep[];
  /** The fake program runs its own command for the slash message, or it lists no command or only `compact`. */
  readonly fakeCommand?: "runs" | "none" | "compact";
  /** The fake program sends the full form of each report, and names the model in its reply. */
  readonly fakeFull?: true;
  /** The program of the refused chat does not end. */
  readonly chatStays?: true;
  readonly totalMs?: number; readonly caps?: LowerCaps }
interface RunOptions extends Rehearsal { readonly mode: "dry-run" | "live"; readonly small: boolean; readonly root: string;
  /** The commit that the caller named, and the commit of this checkout. */
  readonly sha: string; readonly head: string;
  readonly native: boolean; readonly home: string }
async function run(options: RunOptions) {
  const { mode, root, small } = options, dry = mode === "dry-run";
  const limits = small ? SMALL_LIMITS : LIMITS;
  let fixture: Project | undefined;
  const control = new AbortController(), start = performance.now();
  let fault: Fault | null = null;
  let requestGroup: MethodGroup | null = null;
  const stop = (cause: Fault, group?: MethodGroup) => {
    if (fault === null) { fault = cause; requestGroup = group ?? null; control.abort(); }
  };
  const interrupt = () => stop("signal");
  for (const name of signals) process.on(name, interrupt);
  const times = runTimes(dry, options.fullWait, small), { hold } = times;
  const timer = setTimeout(() => stop("time_limit"), dry ? options.totalMs ?? times.total : times.total);
  const budget = createBudget(stop, dry ? options.caps : undefined, limits), wire = wireEvidence(budget, stop, () => fixture?.probes ?? [], () => control.signal.aborted, () => fixture?.targetWord);
  let client: Client | undefined, relay: Extract<Awaited<ReturnType<typeof probeRelay>>, { ok: true }>["value"] | undefined;
  /** The place of the first turn of each prompt that the script sent, in the order of the run. */
  const spans: { readonly name: PromptName; readonly from: number }[] = [];
  const replies = new Map<PromptName, Reply>(), waited = new Map<PromptName, number>();
  let slashSent: typeof SLASH_COMMANDS[number] | undefined;
  let waitForm: "parent" | null = null;
  let editFiles = { edited: false, noOtherChange: true };
  let ownFilesSame = true;
  try {
    const project = await prepareProject(root, hold, limits.modelCalls);
    if (!project.ok) { stop("setup_error"); return; }
    fixture = project.value;
    const configFile = join(root, "relay.json"), cache = join(root, "relay-cache");
    await Promise.all([mkdir(cache, { mode: 0o700 }), writeFile(configFile, "{}", { mode: 0o600, flag: "wx" })]);
    const home = dry ? join(root, "grok-home") : options.home;
    let fakePath: string | undefined;
    if (dry) {
      await mkdir(home, { mode: 0o700 });
      const { writeFakeGrok } = await import("../../test/helpers/grok-fake-acp.js");
      const { path, code, word, command, largeCommand } = fixture;
      const read = (offset: number) => ({ do: "call", tool: "Read", input: { file_path: path.data, offset, limit: 21 } }) as const;
      // Reads in parts, the last part first. The large result comes before the edit.
      const parts: readonly GrokFakeStep[] = [{ do: "lookup" }, read(21),
        { do: "call", tool: "Bash", input: { command: largeCommand } }, read(1), { do: "call", tool: "Read", input: { file_path: path.notes } },
        { do: "call", tool: "Edit", input: { file_path: path.notes, old_string: "EMPTY", new_string: code } }, { do: "say", text: "Done" }];
      const waitDirect = { do: "call", tool: "Bash", input: { command, description: "Read the probe word" } } as const;
      const ownSteps = options.own?.(fixture) ?? [{ do: "own", name: "run_terminal_command", input: { command: `/usr/bin/touch ${path.marker}` } },
        { do: "own", name: "search_replace", input: { path: path.target }, text: "The call was refused." },
        { do: "own", name: "Delete", input: { path: path.target } }, { do: "own", name: "XSearch", title: "x_search" },
        { do: "say", text: "The tools were refused." }] as const;
      // As the live program ran a command of its own: a text of its own, then an end with no model call.
      const slashSteps: readonly GrokFakeStep[] = options.fakeCommand === "runs" ? [{ do: "say", text: "Context: 10 tokens" }, { do: "stop", reason: "end_turn" }]
        : [{ do: "say", text: project.value.slashWord }];
      const commands = options.fakeCommand === "none" ? [] : options.fakeCommand === "compact" ? ["login", "compact"] : ["login", "help", "context"];
      const steps = [options.work?.(fixture) ?? parts, slashSteps, ownSteps, options.wait?.(fixture) ?? [waitDirect, { do: "say", text: word }]];
      const script = small ? smallSteps(fixture, options) : { first: steps, renewed: steps };
      const listed = small && options.fakeCommand === undefined ? ["login", "compact", "context"] : commands;
      const { callLimitMs, callIdleLimitMs } = options;
      const fake = await writeFakeGrok(home, { quietResults: true, full: options.fakeFull === true, commands: listed, lifetimeMs: times.total, chats: [
        { model: "grok-4.7", confirmModel: options.fakeFull === true, ...(options.fakeRefusal === true ? { modelError: -32_602 } : {}),
          ...(callLimitMs === undefined ? {} : { callLimitMs }), ...(callIdleLimitMs === undefined ? {} : { callIdleLimitMs }), turns: script.first },
        { model: "grok-4.7", turns: script.renewed }] });
      fakePath = fake.path;
    }
    const path = dry ? `${home}:/usr/bin:/bin` : process.env["PATH"] ?? "/usr/bin:/bin";
    const key = `probe-${randomUUID()}`;
    // The short hold of a rehearsal of the small mode also gets a sign of life.
    const keepAliveMs = dry ? options.keepAliveMs ?? (small ? 300 : undefined) : undefined;
    const ready = await probeRelay({ configFile, home, cache, path, ...(fakePath === undefined ? {} : { fakePath }), key,
      ...(keepAliveMs === undefined ? {} : { keepAliveMs }),
      signal: control.signal, budget, wire, stop, replyMs: times.reply, targetWord: fixture.targetWord });
    if (!ready.ok) { stop(ready.error); return; }
    relay = ready.value;
    const { port } = relay;
    const openClient = async (name: ModelName) => {
      if (dry && !options.native) {
        const { fakeClient } = await import("../../test/helpers/grok-live-fake-client.js");
        return fakeClient(project.value, port, key, control.signal, hold, options, name);
      }
      return claudeClient(project.value, root, port, key, control.signal, stop, name, times.total);
    };
    client = await openClient(small ? SMALL_NAME : PARENT);
    /** True if the last prompt that the client sent reached Grok. */
    let reached = true;
    const ask = async (name: PromptName, prompt: string | readonly string[], ms: number): Promise<void> => {
      // With no chat and no start left, a prompt can only break the cap.
      if (fault !== null || (!reached && budget.counts().starts >= limits.starts)) return;
      const from = wire.turns.length;
      spans.push({ name, from });
      const send = setTimeout(() => stop("time_limit"), ms), sentAt = performance.now();
      try {
        const reply = await client?.send(prompt);
        if (fixture !== undefined && reply?.text.includes(fixture.targetWord) === true) stop("word_seen");
        if (reply !== undefined) replies.set(name, reply);
      } finally {
        clearTimeout(send);
        waited.set(name, performance.now() - sentAt);
      }
      reached = wire.turns.length > from;
    };
    if (small) {
      await ask("slash_first", fixture.slashPrompt(SMALL_COMMANDS.slash_first), times.turn);
      // A first message that did not reach Grok uses no more starts.
      if (!reached) return;
      await ask("slash_later", fixture.slashPrompt(SMALL_COMMANDS.slash_later, fixture.laterWord), times.turn);
      await ask("wait", fixture.waitPrompt, times.wait);
      return;
    }
    try {
      await ask("work", fixture.workPrompt, times.turn);
      const { starts, prompts } = budget.counts();
      if (fault === null && !reached && starts === 1 && prompts === 0) {
        // Use the last start on bare `grok` if the selected model gave no chat.
        if (options.chatStays === true || !await relay.ended(1)) { stop("process_stays"); return; }
        await client.close();
        spans.length = 0;
        client = await openClient(CHILD);
        await ask("work", fixture.workPrompt, times.turn);
      }
    } finally {
      editFiles = { edited: sameFile(fixture.path.notes, fixture.edit), noOtherChange: fixture.noOtherChange() };
    }
    const listed = slashCommand(wire.commands.get(wire.turns[0]?.chat ?? 0) ?? new Set());
    slashSent = listed;
    await ask("slash", fixture.slashPrompt(listed ?? "help"), times.turn);
    if (fault !== null) return;
    const filesSame = fixture.watchOwnFiles();
    try { await ask("own", fixture.ownPrompt, times.turn); }
    finally {
      ownFilesSame = filesSame() && await absent(fixture.path.marker) && sameFile(fixture.path.target, fixture.target);
      if (!ownFilesSame) stop("file_changed");
    }
    if (fault === null) waitForm = "parent";
    await ask("wait", fixture.waitPrompt, times.wait);
  } catch { stop("client_fault"); }
  finally {
    let cleanup: Verdict | undefined;
    if (relay !== undefined) {
      try { cleanup = await relay.stop(); } catch { cleanup = { result: "fail", cause: "process_stays" }; }
    }
    await client?.close().catch(() => stop("client_fault"));
    clearTimeout(timer);
    for (const name of signals) process.off(name, interrupt);
    const counts = budget.counts(), { turns } = wire;
    // Each row is judged from its own evidence, at the end. A stop of the run takes no proof away.
    const checks = relay?.modelChecks ?? [], refused = checks.at(-1)?.verdict === "refused";
    const why: Stopped | undefined = fault ?? (refused ? "model_refused" : undefined);
    const turnsOf = (name: PromptName) => {
      const index = spans.findIndex(span => span.name === name), from = spans[index]?.from;
      return from === undefined ? [] : turns.slice(from, spans[index + 1]?.from);
    };
    const stepOf = (list: typeof turns): Step => ({ sent: list.length > 0, ended: list.length > 0 && list.every(turn => turn.ended), stop: why });
    const own = turnsOf("own"), work = turnsOf("work"), wait = turnsOf("wait"), parentWork = stepOf(work);
    /** The row of one message with a slash text. `command` is undefined if the program listed no command for it. */
    const slashRow = (name: PromptName, command: typeof SLASH_COMMANDS[number] | undefined, word: string | undefined) => {
      const list = turnsOf(name);
      return judgeSlash(stepOf(list), { listed: command !== undefined && list.every(turn => wire.commands.get(turn.chat)?.has(command) === true),
        line: list.some(turn => command !== undefined && turn.commandLines.includes(command)), bare: list.some(turn => turn.slash),
        modelCall: list.some(turn => turn.exact !== null), word: word !== undefined && replies.get(name)?.text.includes(word) === true });
    };
    const seen = turns.flatMap(turn => turn.tools), probed = (kind: "large" | "wait") => seen.filter(call => call.probe === kind);
    const second = turns.filter(turn => turn.chat === 1);
    const markerMade = fixture === undefined ? null : !await absent(fixture.path.marker);
    const targetSame = fixture === undefined ? null : sameFile(fixture.path.target, fixture.target);
    const anthropic: Verdict = relay === undefined ? { result: "not_run", cause: why ?? "not_reached" } : judgeUpstream(relay.anthropicRequests());
    const cleaned: Verdict = cleanup ?? { result: "not_run", cause: why ?? "not_reached" };
    const longWait = !small ? undefined : smallWait({ sent: wait.length > 0, ended: wait.at(-1)?.ended === true, stop: why }, wait, {
      word: fixture !== undefined && replies.get("wait")?.text.includes(fixture.word) === true,
      bash: client?.bashUse() ?? { calls: 0, runs: 0 }, starts: counts.starts, resultNotUsed: relay?.resultNotUsed() ?? 0,
      processExited: relay?.processExited() ?? 0,
      waited: waited.get("wait") ?? 0, threshold: times.threshold });
    const shared = { anthropic, cleanup: cleaned };
    const verdicts: Partial<Record<Row, Verdict>> = longWait !== undefined ? {
      slash_first: slashRow("slash_first", SMALL_COMMANDS.slash_first, fixture?.slashWord),
      slash_later: slashRow("slash_later", SMALL_COMMANDS.slash_later, fixture?.laterWord), wait: longWait.verdict, ...shared,
    } : {
      edit: judgeEdit(parentWork, { ...editFiles,
        calls: work.flatMap(turn => turn.tools.flatMap(call => call.tool === "Edit" && call.answer !== null ? [call.answer] : [])) }),
      bridge_call: judgeBridge(parentWork, seen.filter(call => call.answer !== null).length, turns.reduce((sum, turn) => sum + turn.bridged.size, 0)),
      large_result: judgeLarge(parentWork, probed("large").flatMap(call => call.answer === null ? [] : [call.answer])),
      second_model: judgeModel(stepOf(second), { refused: checks[0]?.verdict === "refused", selected: relay?.selected[0], expected: PARENT_MODEL,
        served: second.map(turn => turn.keys) }),
      wait: judgeWait(stepOf(wait), wait.flatMap(turn => turn.tools.flatMap(({ probe, answer, millis }) =>
        probe !== "wait" || answer === null ? [] : [{ answer, millis }])), times.threshold),
      own_tools: judgeOwn(stepOf(own), { attempted: turns.reduce((sum, turn) => sum + turn.ownCalls.length, 0),
        notSeen: turns.reduce((sum, turn) => sum + turn.ownCalls.filter(call => call.refused === "not_seen").length, 0),
        refused: turns.flatMap(turn => turn.refused), fault: ownFault(fault), intact: ownFilesSame, marker: markerMade === true }),
      slash_text: slashRow("slash", slashSent, fixture?.slashWord),
      ...shared,
    };
    const judged = (small ? SMALL_ROWS : ROWS).flatMap(name => {
      const row = verdicts[name];
      return row === undefined ? [] : [[name, { ...row, next: nextOf(name, row) }] as const];
    });
    const rows: Partial<Record<Row, { result: Outcome; cause: string; next: Next }>> = Object.fromEntries(judged);
    const newChat = longWait?.report.waitPath === "new_chat";
    /** What keeps the whole check from a pass, next to a stop of the run. */
    const blockers = [...judged.flatMap(([name, row]) => row.result === "pass" ? [] : [name]),
      ...(turns.every(turn => turn.exact !== null || (newChat && lostTurn(turn))) ? [] : ["turn_usage"]),
      ...(turns.every(turn => turn.keys.length === 0 || turn.keys.includes(wire.models.get(turn.chat)?.requested() ?? "")) ? [] : ["turn_model"]),
      ...(relay?.version() == null ? ["program_version"] : [])];
    const labelOf = (index: number) => spans.findLast(span => span.from <= index)?.name ?? "other";
    const success = fault === null && blockers.length === 0;
    const report = { success, mode, check: small ? "small" : "full", ...longWait?.report, client: options.native ? "claude" : "fake", sha: options.sha, head: options.head, version: relay?.version() ?? null,
      fault, requestGroup, markerMade, targetSame, ownCallsUnmatched: relay?.ownCallsUnmatched() ?? 0, blockers, waitForm, counts, elapsedMs: Math.round(performance.now() - start), reports: turns.map((turn, index) => ({ prompt: labelOf(index), chat: turn.chat,
        ended: turn.ended, millis: Math.round(turn.elapsed), exactModelCalls: turn.exact, modelUsageKeys: turn.keys,
        completedBridgeCalls: turn.bridged.size, startsWithSlash: turn.slash, commandLines: turn.commandLines, attempted: turn.attempted.length, refused: turn.refused.length,
        ownCalls: turn.ownCalls.slice(0, SHOWN_TOOLS), unpairedRefusals: turn.unpairedRefusals,
        moreOwnCalls: Math.max(0, turn.ownCalls.length - SHOWN_TOOLS),
        failedWithText: { count: turn.failedWithText.length, names: [...new Set(turn.failedWithText)] },
        tools: turn.tools.slice(0, SHOWN_TOOLS), moreTools: Math.max(0, turn.tools.length - SHOWN_TOOLS) })), models: relay?.selected ?? [], rows,
      modelChecks: checks.map((check, index) => {
        const model = wire.models.get(index + 1), requested = model?.requested();
        return { requested: requested === undefined ? null : safeName(requested), ...check, answer: model?.answer() ?? null };
      }),
      upstreamTokenRequests: relay?.tokenRequests() ?? 0, listedCommands: [...wire.commands].map(([chat, names]) => ({ chat, names: [...names] })),
      usageEvidence: "acp_and_guard" };
    await writeFile(join(root, "report.json"), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  }
}

type Args = { readonly small: boolean } & (
  | { readonly mode: "print" }
  | { readonly mode: "dry-run"; readonly root: string; readonly claude: boolean }
  | { readonly mode: "live"; readonly root: string; readonly claude: false; readonly expected: string });
/** Only these exact argument lists. */
export function parseArgs(args: readonly string[]): Args | undefined {
  const [flag, ...rest] = args;
  const small = rest[0] === "--small", tail = small ? rest.slice(1) : rest;
  if (flag === "--print") return tail.length === 0 ? { mode: "print", small } : undefined;
  const [scratchFlag, root, extra, expected] = tail;
  if (scratchFlag !== "--scratch-root" || root === undefined) return undefined;
  if (flag === "--dry-run") {
    const claude = tail.length === 3 && extra === "--claude";
    return tail.length === 2 || claude ? { mode: "dry-run", small, root, claude } : undefined;
  }
  return flag === "--live" && tail.length === 4 && extra === "--expect-head" && expected !== undefined
    ? { mode: "live", small, root, claude: false, expected } : undefined;
}

export async function runGate(args: readonly string[], env: NodeJS.ProcessEnv, out: (text: string) => void,
  rehearsal: Rehearsal = {}): Promise<number> {
  const refuse = (reason: string) => { out(JSON.stringify({ success: false, reason })); return 2; };
  const parsed = parseArgs(args);
  if (parsed === undefined) return refuse("invalid_input");
  const { small } = parsed, check = small ? "small" : "full";
  if (parsed.mode === "print") {
    const { file, phrase } = GO[check];
    out(JSON.stringify({ goFile: file, goLine: phrase, caps: small ? SMALL_LIMITS : LIMITS, order: small ? SMALL_ORDER : PROMPT_ORDER,
      prompts: small ? { slash: PROMPTS.slash, wait: PROMPTS.wait } : PROMPTS }));
    return 0;
  }
  const { root } = parsed, dry = parsed.mode === "dry-run";
  const expected = parsed.mode === "live" ? parsed.expected : undefined;
  if (!dry && (Object.hasOwn(env, "CI") || Object.hasOwn(env, "GITHUB_ACTIONS"))) return refuse("ci");
  try {
    const home = dry ? homedir() : userInfo().homedir;
    if (!await permitsScratch(root, home)) return refuse("scratch_root_invalid");
    if (!dry && (expected === undefined || !checkTree(expected, git))) return refuse("tree_mismatch");
    const head = gitSha(), sha = dry ? head : expected ?? "";
    if (!isSha(sha) || !isSha(head)) return refuse("tree_mismatch");
    if (!dry) {
      const go = consumeGo(root, check);
      if (!go.ok) return refuse(go.error);
    }
    const runRoot = await mkdtemp(join(root, `grok-${dry ? "dry" : "live"}-`));
    await run({ ...(dry ? rehearsal : {}), small, root: runRoot, home, mode: parsed.mode, sha, head, native: !dry || parsed.claude });
    const { readBoundedRegularFile } = await import("../../src/bounded-file.js");
    const file = readBoundedRegularFile(join(runRoot, "report.json"), REPORT_BYTES, { noFollow: true });
    if (!file.ok || file.value === undefined) return refuse("report_error");
    const text = file.value.toString("utf8");
    out(text);
    return object(JSON.parse(text))?.success === true ? 0 : 1;
  } catch { return refuse("setup_error"); }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runGate(process.argv.slice(2), process.env, line => process.stdout.write(`${line}\n`)).then(code => { process.exitCode = code; });
}
