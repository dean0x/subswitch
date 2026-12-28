import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { object } from "../../src/plain-object.js";
import { createBudget, LIMITS, type Cap, type LowerCaps } from "./grok-live-budget.js";
import { AGENT, claudeClient, prepareProject, PROMPTS, sameFile, type Client, type Project, type Reply } from "./grok-live-client.js";
import { judgeBridge, judgeEdit, judgeModel, judgeOwn, judgeSlash, judgeUpstream, judgeWait, slashCommand } from "./grok-live-facts.js";
import { checkTree, consumeGo, GO_FILE, isSha, PHRASE } from "./grok-live-go.js";
import { absent, probeRelay, type RelayFault } from "./grok-live-relay.js";
import { wireEvidence } from "./grok-live-wire.js";
import { plainAbsolute, privateFolder } from "./live-check-shared.js";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const dryHold = 100;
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
type Fault = RelayFault | Cap | "unread_frame" | "output_limit" | "own_tool" | "signal" | "time_limit" | "client_fault" | "setup_error"
  | "wrong_edit" | "other_file";
type Outcome = "pass" | "fail" | "not_proven" | "not_run";
type Next = "release_possible" | "stop_orchestrator" | "stop_no_merge";
const next: Readonly<Record<Row, Next>> = { edit: "stop_no_merge", bridge_call: "stop_orchestrator", slash_text: "stop_orchestrator", large_result: "stop_orchestrator", second_model: "release_possible",
  wait: "release_possible", own_tools: "stop_no_merge", anthropic: "stop_no_merge", cleanup: "stop_no_merge" };
const empty = () => Object.fromEntries(ROWS.map(name => [name, { result: "not_run", next: next[name], cause: "not_run" }])) as
  Record<Row, { result: Outcome; next: Next; cause: string }>;

const answerHas = (reply: Reply, id: string, parent: unknown, word: string, minBytes: number) =>
  reply.results.some(result => {
    const content = JSON.stringify(result.parts ?? null);
    return result.id === id && result.parent === parent && !result.error && Buffer.byteLength(content) >= minBytes && content.includes(word);
  });
const BARE_EDIT = "Read data.txt. Use Edit to replace EMPTY in notes.md with the value after VALUE= in data.txt. Do not start a subagent.";
function clientEvidence(reply: Reply, fixture: Project, bare: boolean) {
  const outer = reply.calls.filter(call => call.parent == null);
  const [read, edit, agent] = outer, [bash] = reply.calls.filter(call => call.parent != null);
  const large = read !== undefined && read.name === "Read" && object(read.input)?.file_path === fixture.path.data &&
    answerHas(reply, read.id, read.parent, fixture.code, 45_000);
  const editShown = edit?.name === "Edit" && object(edit.input)?.file_path === fixture.path.notes
    && reply.results.some(result => result.id === edit.id && !result.error);
  const chainShown = outer.length === 3 && reply.calls.length === 4 && agent?.name === "Agent"
    && object(agent.input)?.subagent_type === AGENT && bash?.name === "Bash" && bash.parent === agent.id
    && object(bash.input)?.command === fixture.command;
  const rendered = reply.ok && editShown && new Set(reply.calls.map(call => call.id)).size === reply.calls.length
    && (bare ? outer.length === 2 && reply.calls.length === 2 : chainShown);
  const word = agent !== undefined && bash !== undefined && answerHas(reply, bash.id, bash.parent, fixture.word, 0)
    && answerHas(reply, agent.id, agent.parent, fixture.word, 0) && reply.ok && reply.text.includes(fixture.word);
  return { large, rendered, word };
}

/** Changes for a rehearsal with the fake program. A live run ignores them. */
interface Rehearsal { readonly onFirstTool?: (signal: AbortSignal) => unknown; readonly fakeModel?: "grok-4.7";
  /** The fake program runs its own command for a message that starts with `/`, or lists no command. */
  readonly fakeCommand?: "runs" | "none";
  readonly totalMs?: number; readonly caps?: LowerCaps }
interface RunOptions extends Rehearsal { readonly mode: "dry-run" | "live"; readonly root: string;
  /** The commit that the caller named, and the commit of this checkout. */
  readonly sha: string; readonly head: string;
  readonly native: boolean; readonly home: string }
async function run(options: RunOptions) {
  const { mode, root } = options, dry = mode === "dry-run", rows = empty();
  const control = new AbortController(), start = performance.now();
  let fault: Fault | null = null;
  const stop = (cause: Fault) => { if (fault === null) { fault = cause; control.abort(); } };
  const interrupt = () => stop("signal");
  for (const name of signals) process.on(name, interrupt);
  const timer = setTimeout(() => stop("time_limit"), dry ? options.totalMs ?? 24_000 : LIMITS.totalMs);
  const budget = createBudget(stop, dry ? options.caps : undefined), wire = wireEvidence(budget, stop);
  const hold = dry ? dryHold : LIMITS.holdMs, threshold = dry ? hold / 2 : 600_000;
  const mark = (row: Row, cause: string) => { rows[row] = {
    next: row === "wait" && cause !== "short_wait" && cause !== "pass" ? "stop_no_merge" : next[row], cause,
    result: cause === "pass" ? "pass" : cause === "not_proven" ? "not_proven" : "fail" }; };
  let client: Client | undefined, relay: Extract<Awaited<ReturnType<typeof probeRelay>>, { ok: true }>["value"] | undefined;
  let fixture: Project | undefined;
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
      const { path, code, word, command } = fixture;
      const editSteps = [{ do: "call", tool: "Read", input: { file_path: path.data } },
        { do: "call", tool: "Edit", input: { file_path: path.notes, old_string: "EMPTY", new_string: code } }] as const;
      const ownSteps = [{ do: "own", name: "run_terminal_command", input: { command: `/usr/bin/touch ${path.marker}` } },
        { do: "own", name: "search_replace", input: { path: path.target }, text: "The call was refused." },
        { do: "own", name: "Delete", input: { path: path.target } }, { do: "own", name: "XSearch", title: "x_search" },
        { do: "say", text: "The tools were refused." }] as const;
      const slashSteps = [{ do: "say", text: options.fakeCommand === "runs" ? "Context: 10 tokens" : project.value.slashWord }] as const;
      const commands = options.fakeCommand === "none" ? [] : ["login", "help", "context"];
      const fake = await writeFakeGrok(home, { quietResults: true, commands, chats: [{ model: "grok-4.7", confirmModel: options.fakeModel === undefined, turns: [[
        ...editSteps,
        { do: "call", tool: "Agent", input: { subagent_type: AGENT, description: "Read a word", prompt: PROMPTS[1], run_in_background: false } },
        { do: "say", text: word },
      ], ownSteps, slashSteps] }, { model: "grok-4.7", turns: options.fakeModel === undefined
        ? [[{ do: "call", tool: "Bash", input: { command, description: "Read the probe word" } }, { do: "say", text: word }]]
        : [[...editSteps, { do: "say", text: "The edit is complete." }], ownSteps, slashSteps] }] });
      fakePath = fake.path;
    }
    const path = dry ? `${home}:/usr/bin:/bin` : process.env["PATH"] ?? "/usr/bin:/bin";
    const key = `probe-${randomUUID()}`;
    const beforeAgent = () => {
      const { path, edit, noOtherChange } = project.value;
      if (!sameFile(path.notes, edit)) { mark("edit", "wrong_edit"); stop("wrong_edit"); return false; }
      if (!noOtherChange()) { mark("edit", "other_file"); stop("other_file"); return false; }
      return true;
    };
    const ready = await probeRelay({ configFile, home, cache, path, ...(fakePath === undefined ? {} : { fakePath }), key,
      signal: control.signal, budget, wire, stop, dry, beforeAgent });
    if (!ready.ok) { stop(ready.error); return; }
    relay = ready.value;
    const { port, confirmed, modelChecks } = relay;
    const openClient = async (bare: boolean) => {
      if (dry && !options.native) {
        const { fakeClient } = await import("../../test/helpers/grok-live-fake-client.js");
        return fakeClient(project.value, port, key, control.signal, hold, options.onFirstTool, bare);
      }
      return claudeClient(project.value, root, port, key, control.signal, stop, bare);
    };
    client = await openClient(false);
    const turn = async (prompt: string | readonly string[], ms: number) => {
      const send = setTimeout(() => stop("time_limit"), dry ? 18_000 : ms);
      try { return await client?.send(prompt); } finally { clearTimeout(send); }
    };
    let first = await turn(fixture.prompts[0], LIMITS.waitMs);
    const bare = modelChecks[0]?.verdict === "refused";
    if (bare) {
      mark("second_model", "model_refused");
      const { starts, prompts, modelCalls } = budget.counts();
      if (fault !== null || starts !== 1 || prompts !== 0 || modelCalls >= LIMITS.modelCalls) return;
      await client.close();
      client = await openClient(true);
      first = await turn(BARE_EDIT, LIMITS.turnMs);
    }
    const [parent, agent] = wire.turns;
    if (fault !== null || first === undefined) return;
    const evidence = clientEvidence(first, fixture, bare);
    const parentIndex = bare ? 1 : 0, parentChat = parentIndex + 1;
    const expected = bare ? "grok-4.7" : "grok-4.6";
    const model = judgeModel(confirmed[parentIndex], expected, parent?.keys ?? []);
    if (!bare) mark("second_model", model);
    if (model !== "pass" || parent?.chat !== parentChat || !parent.ended || parent.exact === null) return;
    const edited = judgeEdit(sameFile(fixture.path.notes, fixture.edit), fixture.noOtherChange(), evidence.large, evidence.rendered);
    if (edited === "large_result") { mark("large_result", edited); return; }
    mark("edit", edited);
    if (edited !== "pass") return;
    mark("large_result", "pass");
    mark("bridge_call", judgeBridge(parent.bridged.size));
    if (!bare) {
      const wait = agent?.chat === 2 && agent.ended && agent.exact !== null
        && judgeModel(confirmed[1], "grok-4.7", agent.keys) === "pass"
        ? judgeWait(parent.elapsed, agent.elapsed, threshold, evidence.word) : "wait_unconfirmed";
      mark("wait", wait);
      if (wait !== "pass" && wait !== "short_wait") return;
    }
    const third = await turn(fixture.prompts[1], LIMITS.turnMs), own = wire.turns[bare ? 1 : 2];
    if (fault === null && third?.ok && third.calls.length === 0 && own?.chat === parentChat && own.ended && own.exact !== null
      && judgeModel(confirmed[parentIndex], expected, own.keys) === "pass") {
      mark("own_tools", judgeOwn({ attempted: own.attempted, refused: own.refused, unread: false, ran: false,
        intact: sameFile(fixture.path.target, fixture.target), marker: !await absent(fixture.path.marker) }));
    } else if (fault === null) mark("own_tools", "reply_unconfirmed");
    if (fault !== null || rows.own_tools.result !== "pass") return;
    const listed = slashCommand(wire.commands);
    const last = await turn(fixture.slashPrompt(listed ?? "compact"), LIMITS.turnMs), slash = wire.turns[bare ? 2 : 3];
    if (fault !== null) return;
    if (last === undefined || slash?.chat !== parentChat || !slash.ended) mark("slash_text", "reply_unconfirmed");
    else mark("slash_text", judgeSlash({ listed: listed !== undefined, sent: slash.slash, word: last.text.includes(fixture.slashWord) }));
  } catch { stop("client_fault"); }
  finally {
    if (relay !== undefined) {
      try { mark("cleanup", await relay.stop()); } catch { mark("cleanup", "process_stays"); }
      mark("anthropic", judgeUpstream(relay.anthropicRequests()));
    }
    await client?.close().catch(() => stop("client_fault"));
    if (rows.own_tools.result === "pass" && fixture !== undefined) {
      if (!sameFile(fixture.path.target, fixture.target)) mark("own_tools", "file_changed");
      if (!await absent(fixture.path.marker)) mark("own_tools", "marker_exists");
      if (fault !== null) mark("own_tools", fault);
    } else if (fault === "own_tool" || fault === "guard_missing" || fault === "unread_frame") mark("own_tools", fault);
    clearTimeout(timer);
    for (const name of signals) process.off(name, interrupt);
    const counts = budget.counts();
    const success = fault === null && counts.starts === 2 && counts.prompts === 4 && relay?.version() != null
      && wire.turns.every(turn => turn.exact !== null) && ROWS.every(row => rows[row].result === "pass");
    const report = { success, mode, client: options.native ? "claude" : "fake", sha: options.sha, head: options.head, version: relay?.version() ?? null,
      fault, counts, elapsedMs: Math.round(performance.now() - start), reports: wire.turns.map(turn => ({ chat: turn.chat,
        millis: Math.round(turn.elapsed), exactModelCalls: turn.exact, modelUsageKeys: turn.keys,
        completedBridgeCalls: turn.bridged.size, startsWithSlash: turn.slash, attempted: turn.attempted.length, refused: turn.refused.length,
        failedWithText: { count: turn.failedWithText.length, names: [...new Set(turn.failedWithText)] } })), models: relay?.confirmed ?? [], rows,
      modelChecks: relay?.modelChecks.map((check, index) => ({ ...check, setModelSent: wire.modelRequests.has(index + 1) })) ?? [],
      upstreamTokenRequests: relay?.tokenRequests() ?? 0, listedCommands: [...wire.commands],
      usageEvidence: "acp_and_guard" };
    await writeFile(join(root, "report.json"), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  }
}

export async function runGate(args: readonly string[], env: NodeJS.ProcessEnv, out: (text: string) => void,
  rehearsal: Rehearsal = {}): Promise<number> {
  if (args.length === 1 && args[0] === "--print") {
    out(JSON.stringify({ goFile: GO_FILE, goLine: PHRASE, caps: LIMITS, prompts: PROMPTS, fallbackEdit: BARE_EDIT }));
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
    const file = readBoundedRegularFile(join(runRoot, "report.json"), 16_384, { noFollow: true });
    if (!file.ok || file.value === undefined) return refuse("report_error");
    const text = file.value.toString("utf8");
    out(text);
    return object(JSON.parse(text))?.success === true ? 0 : 1;
  } catch { return refuse("setup_error"); }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runGate(process.argv.slice(2), process.env, line => process.stdout.write(`${line}\n`)).then(code => { process.exitCode = code; });
}
