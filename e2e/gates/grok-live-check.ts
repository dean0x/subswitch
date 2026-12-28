import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { object } from "../../src/plain-object.js";
import { createBudget, LIMITS, runTimes, type LowerCaps } from "./grok-live-budget.js";
import { claudeClient, PARENT_MODEL, prepareProject, PROMPTS, sameFile, type Client, type Project, type Reply } from "./grok-live-client.js";
import { judgeBridge, judgeEdit, judgeLarge, judgeModel, judgeOwn, judgeSlash, judgeUpstream, judgeWait, ownFault, safeName, slashCommand, type Fault,
  type Outcome, type Step, type Stopped, type Verdict } from "./grok-live-facts.js";
import { checkTree, consumeGo, GO_FILE, isSha, PHRASE } from "./grok-live-go.js";
import { absent, probeRelay } from "./grok-live-relay.js";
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
type Row = typeof ROWS[number];
type Next = "release_possible" | "stop_orchestrator" | "stop_no_merge";
const next: Readonly<Record<Row, Next>> = { edit: "stop_no_merge", bridge_call: "stop_orchestrator", slash_text: "stop_orchestrator", large_result: "stop_orchestrator", second_model: "release_possible",
  wait: "release_possible", own_tools: "stop_no_merge", anthropic: "stop_no_merge", cleanup: "stop_no_merge" };
const nextOf = (row: Row, { result, cause }: Verdict): Next =>
  row === "wait" && cause !== "short_wait" && (result === "fail" || result === "not_proven") ? "stop_no_merge" : next[row];
const SHOWN_TOOLS = 40, REPORT_BYTES = 128 * 1024;
const PROMPT_ORDER = ["work", "slash", "own", "wait"] as const;
type PromptName = typeof PROMPT_ORDER[number];

/** Changes for a rehearsal with the fake program. A live run ignores them. */
interface Rehearsal extends FakeClientOptions {
  /** The fake program refuses the second model with an error reply. */
  readonly fakeRefusal?: true;
  /** Use the hold and the time limits of a live run. */
  readonly fullWait?: true;
  readonly work?: (project: Project) => readonly GrokFakeStep[];
  readonly own?: (project: Project) => readonly GrokFakeStep[];
  readonly wait?: (project: Project) => readonly GrokFakeStep[];
  /** The fake program runs its own command for a message that starts with `/`, or it lists no command or only `compact`. */
  readonly fakeCommand?: "runs" | "none" | "compact";
  /** The fake program sends the full form of each report, and names the model in its reply. */
  readonly fakeFull?: true;
  /** The program of the refused chat does not end. */
  readonly chatStays?: true;
  readonly totalMs?: number; readonly caps?: LowerCaps }
interface RunOptions extends Rehearsal { readonly mode: "dry-run" | "live"; readonly root: string;
  /** The commit that the caller named, and the commit of this checkout. */
  readonly sha: string; readonly head: string;
  readonly native: boolean; readonly home: string }
async function run(options: RunOptions) {
  const { mode, root } = options, dry = mode === "dry-run";
  let fixture: Project | undefined;
  const control = new AbortController(), start = performance.now();
  let fault: Fault | null = null;
  let requestGroup: MethodGroup | null = null;
  const stop = (cause: Fault, group?: MethodGroup) => {
    if (fault === null) { fault = cause; requestGroup = group ?? null; control.abort(); }
  };
  const interrupt = () => stop("signal");
  for (const name of signals) process.on(name, interrupt);
  const times = runTimes(dry, options.fullWait), { hold } = times;
  const timer = setTimeout(() => stop("time_limit"), dry ? options.totalMs ?? times.total : times.total);
  const budget = createBudget(stop, dry ? options.caps : undefined), wire = wireEvidence(budget, stop, () => fixture?.probes ?? [], () => control.signal.aborted, () => fixture?.targetWord);
  let client: Client | undefined, relay: Extract<Awaited<ReturnType<typeof probeRelay>>, { ok: true }>["value"] | undefined;
  /** The place of the first turn of each prompt that the script sent, in the order of the run. */
  const spans: { readonly name: PromptName; readonly from: number }[] = [];
  let slashReply: Reply | undefined, slashListed = false;
  let waitForm: "parent" | null = null;
  let editFiles = { edited: false, noOtherChange: true };
  let ownFilesSame = true;
  try {
    const project = await prepareProject(root, hold);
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
      const slashSteps = [{ do: "say", text: options.fakeCommand === "runs" ? "Context: 10 tokens" : project.value.slashWord }] as const;
      const commands = options.fakeCommand === "none" ? [] : options.fakeCommand === "compact" ? ["login", "compact"] : ["login", "help", "context"];
      const steps = [options.work?.(fixture) ?? parts, slashSteps, ownSteps, options.wait?.(fixture) ?? [waitDirect, { do: "say", text: word }]];
      const fake = await writeFakeGrok(home, { quietResults: true, full: options.fakeFull === true, commands, lifetimeMs: times.total, chats: [
        { model: "grok-4.7", confirmModel: options.fakeFull === true, ...(options.fakeRefusal === true ? { modelError: -32_602 } : {}), turns: steps },
        { model: "grok-4.7", commands, turns: steps }] });
      fakePath = fake.path;
    }
    const path = dry ? `${home}:/usr/bin:/bin` : process.env["PATH"] ?? "/usr/bin:/bin";
    const key = `probe-${randomUUID()}`;
    const ready = await probeRelay({ configFile, home, cache, path, ...(fakePath === undefined ? {} : { fakePath }), key,
      signal: control.signal, budget, wire, stop, replyMs: times.reply, targetWord: fixture.targetWord });
    if (!ready.ok) { stop(ready.error); return; }
    relay = ready.value;
    const { port } = relay;
    const openClient = async (bare: boolean) => {
      if (dry && !options.native) {
        const { fakeClient } = await import("../../test/helpers/grok-live-fake-client.js");
        return fakeClient(project.value, port, key, control.signal, hold, options, bare);
      }
      return claudeClient(project.value, root, port, key, control.signal, stop, bare);
    };
    client = await openClient(false);
    /** True if the last prompt that the client sent reached Grok. */
    let reached = true;
    const ask = async (name: PromptName, prompt: string | readonly string[], ms: number): Promise<void> => {
      // With no chat and no start left, a prompt can only break the cap.
      if (fault !== null || (!reached && budget.counts().starts >= LIMITS.starts)) return;
      const from = wire.turns.length;
      spans.push({ name, from });
      const send = setTimeout(() => stop("time_limit"), ms);
      try {
        const reply = await client?.send(prompt);
        if (fixture !== undefined && reply?.text.includes(fixture.targetWord) === true) stop("word_seen");
        if (name === "slash") slashReply = reply;
      } finally { clearTimeout(send); }
      reached = wire.turns.length > from;
    };
    try {
      await ask("work", fixture.workPrompt, times.turn);
      const { starts, prompts } = budget.counts();
      if (fault === null && !reached && starts === 1 && prompts === 0) {
        // Use the last start on bare `grok` if the selected model gave no chat.
        if (options.chatStays === true || !await relay.ended(1)) { stop("process_stays"); return; }
        await client.close();
        spans.length = 0;
        client = await openClient(true);
        await ask("work", fixture.workPrompt, times.turn);
      }
    } finally {
      editFiles = { edited: sameFile(fixture.path.notes, fixture.edit), noOtherChange: fixture.noOtherChange() };
    }
    const listed = slashCommand(wire.commands.get(wire.turns[0]?.chat ?? 0) ?? new Set());
    slashListed = listed !== undefined;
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
    const own = turnsOf("own"), slash = turnsOf("slash"), work = turnsOf("work"), wait = turnsOf("wait"), parentWork = stepOf(work);
    const seen = turns.flatMap(turn => turn.tools), probed = (kind: "large" | "wait") => seen.filter(call => call.probe === kind);
    const second = turns.filter(turn => turn.chat === 1);
    const markerMade = fixture === undefined ? null : !await absent(fixture.path.marker);
    const targetSame = fixture === undefined ? null : sameFile(fixture.path.target, fixture.target);
    const verdicts: Record<Row, Verdict> = {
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
      slash_text: judgeSlash(stepOf(slash), { listed: slashListed, sent: slash[0]?.slash === true,
        word: fixture !== undefined && slashReply?.text.includes(fixture.slashWord) === true }),
      anthropic: relay === undefined ? { result: "not_run", cause: why ?? "not_reached" } : judgeUpstream(relay.anthropicRequests()),
      cleanup: cleanup ?? { result: "not_run", cause: why ?? "not_reached" },
    };
    const rows = Object.fromEntries(ROWS.map(name => [name, { ...verdicts[name], next: nextOf(name, verdicts[name]) }])) as
      Record<Row, { result: Outcome; cause: string; next: Next }>;
    /** What keeps the whole check from a pass, next to a stop of the run. */
    const blockers = [...ROWS.filter(name => rows[name].result !== "pass"),
      ...(turns.every(turn => turn.exact !== null) ? [] : ["turn_usage"]),
      ...(turns.every(turn => turn.keys.length === 0 || turn.keys.includes(wire.models.get(turn.chat)?.requested() ?? "")) ? [] : ["turn_model"]),
      ...(relay?.version() == null ? ["program_version"] : [])];
    const labelOf = (index: number) => spans.find(span => span.from === index)?.name ?? "other";
    const success = fault === null && blockers.length === 0;
    const report = { success, mode, client: options.native ? "claude" : "fake", sha: options.sha, head: options.head, version: relay?.version() ?? null,
      fault, requestGroup, markerMade, targetSame, ownCallsUnmatched: relay?.ownCallsUnmatched() ?? 0, blockers, waitForm, counts, elapsedMs: Math.round(performance.now() - start), reports: turns.map((turn, index) => ({ prompt: labelOf(index), chat: turn.chat,
        ended: turn.ended, millis: Math.round(turn.elapsed), exactModelCalls: turn.exact, modelUsageKeys: turn.keys,
        completedBridgeCalls: turn.bridged.size, startsWithSlash: turn.slash, attempted: turn.attempted.length, refused: turn.refused.length,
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

export async function runGate(args: readonly string[], env: NodeJS.ProcessEnv, out: (text: string) => void,
  rehearsal: Rehearsal = {}): Promise<number> {
  if (args.length === 1 && args[0] === "--print") {
    out(JSON.stringify({ goFile: GO_FILE, goLine: PHRASE, caps: LIMITS, order: PROMPT_ORDER, prompts: PROMPTS }));
    return 0;
  }
  const [flag, scratchFlag, root, extra, expected] = args;
  const dry = flag === "--dry-run";
  const useClaude = dry && extra === "--claude" && args.length === 4;
  const refuse = (reason: string) => { out(JSON.stringify({ success: false, reason })); return 2; };
  if (scratchFlag !== "--scratch-root" || root === undefined ||
    !(dry ? args.length === 3 || useClaude : flag === "--live" && extra === "--expect-head" && expected !== undefined && args.length === 5)) {
    return refuse("invalid_input");
  }
  if (!dry && (Object.hasOwn(env, "CI") || Object.hasOwn(env, "GITHUB_ACTIONS"))) return refuse("ci");
  try {
    const home = dry ? homedir() : userInfo().homedir;
    if (!await permitsScratch(root, home)) return refuse("scratch_root_invalid");
    if (!dry && (expected === undefined || !checkTree(expected, git))) return refuse("tree_mismatch");
    const head = gitSha(), sha = dry ? head : expected ?? "";
    if (!isSha(sha) || !isSha(head)) return refuse("tree_mismatch");
    if (!dry) {
      const go = consumeGo(root);
      if (!go.ok) return refuse(go.error);
    }
    const runRoot = await mkdtemp(join(root, `grok-${dry ? "dry" : "live"}-`));
    await run({ ...(dry ? rehearsal : {}), root: runRoot, home, mode: dry ? "dry-run" : "live", sha, head, native: !dry || useClaude });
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
