/** The pure rules of the small mode of the Grok live check, and the two rules that it shares with the full check. */
import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createBudget, LIMITS, runTimes, SMALL_LIMITS } from "../../e2e/gates/grok-live-budget.js";
import { parseArgs, runGate } from "../../e2e/gates/grok-live-check.js";
import { judgeSlash, judgeSmallWait, type SlashFacts, type Verdict, type WaitFacts } from "../../e2e/gates/grok-live-facts.js";
import { consumeGo, GO } from "../../e2e/gates/grok-live-go.js";
import { observeBridge } from "../../e2e/gates/grok-live-relay.js";
import { wireEvidence, type Probe } from "../../e2e/gates/grok-live-wire.js";

const ended = { sent: true, ended: true }, unsent = { sent: false, ended: false }, open = { sent: true, ended: false };
const late = { ...open, stop: "time_limit" } as const;
const rule = (name: string, verdict: Verdict, result: string, cause: string) =>
  it(`gives ${result} (${cause}) for ${name}`, () => assert.deepEqual(verdict, { result, cause }));

const slash: SlashFacts = { listed: true, line: true, bare: false, modelCall: true, word: true };
rule("a slash text on its own line after a fixed line, with a model call and the word", judgeSlash(ended, slash), "pass", "pass");
rule("a slash text at the start of the prompt, also with a model call and the word", judgeSlash(ended, { ...slash, bare: true }), "fail", "no_fixed_line");
rule("a prompt that the program ran with no model call", judgeSlash(ended, { ...slash, modelCall: false, word: false }), "fail", "own_command");
rule("the word with no model call", judgeSlash(ended, { ...slash, modelCall: false }), "not_proven", "no_usage");
rule("a model call with no word", judgeSlash(ended, { ...slash, word: false }), "fail", "wrong_word");
rule("a prompt with no line of the typed text", judgeSlash(ended, { ...slash, line: false }), "not_proven", "slash_not_sent");
rule("a command that the program does not list", judgeSlash(ended, { ...slash, listed: false }), "not_proven", "no_listed_command");
rule("a slash message that never went out", judgeSlash(unsent, slash), "not_run", "not_reached");
rule("a slash message with no end", judgeSlash(late, slash), "not_proven", "time_limit");

const kept: WaitFacts = { word: true, bashCalls: 1, bashRuns: 1, starts: 1, resultNotUsed: false, processExited: false, waited: 700, threshold: 600,
  calls: [{ answer: "whole", millis: 600 }] };
/** The program closed the call, and the relay then stopped it. */
const renewed: WaitFacts = { ...kept, starts: 2, resultNotUsed: true, calls: [{ answer: "dropped", millis: 300, stillRan: true }] };
const promptEnded: WaitFacts = { ...renewed, calls: [{ answer: "declined", millis: 300, lost: "prompt_ended" }] };
const exited: WaitFacts = { ...renewed, resultNotUsed: false, processExited: true, calls: [{ answer: "dropped", millis: 300, lost: "program_exited" }] };
const wait = (name: string, step: Parameters<typeof judgeSmallWait>[0], facts: WaitFacts, seen: readonly [string | null, string | null],
  result: string, cause: string) =>
  it(`gives ${result} (${cause}, ${seen.join(", ")}) for ${name}`, () =>
    assert.deepEqual(judgeSmallWait(step, facts), { verdict: { result, cause }, path: seen[0], newChatCause: seen[1] }));
const KEPT = ["kept_open", null] as const, CLOSED = ["new_chat", "closed_call"] as const, NONE = [null, null] as const;

wait("an answer after the full wait on the same chat", ended, kept, KEPT, "pass", "pass");
wait("a closed call and a new chat that gave the word", ended, renewed, CLOSED, "pass", "pass");
wait("an ended prompt and a new chat that gave the word", ended, promptEnded, ["new_chat", "prompt_ended"], "pass", "pass");
wait("an exit and a new chat that gave the word", ended, exited, ["new_chat", "program_exited"], "pass", "pass");
wait("an exit that only the log of the relay shows", ended, { ...exited, calls: [{ answer: "declined", millis: 300 }] },
  ["new_chat", "program_exited"], "pass", "pass");
wait("a closed call of a program with no proof that it still ran", ended,
  { ...renewed, calls: [{ answer: "dropped", millis: 300 }] }, ["new_chat", "not_known"], "pass", "pass");
wait("an answer that came too soon", ended, { ...kept, calls: [{ answer: "whole", millis: 599 }] }, KEPT, "fail", "short_wait");
wait("a second start with no drop", ended, { ...kept, starts: 2 }, KEPT, "fail", "extra_start");
wait("a new chat with no word", ended, { ...renewed, word: false }, CLOSED, "fail", "no_word_after_drop");
wait("a dropped call with no second start", ended, { ...renewed, word: false, starts: 1 }, CLOSED, "fail", "no_new_chat");
wait("a dropped call that the relay did not log", ended, { ...renewed, resultNotUsed: false }, ["new_chat", "not_known"], "fail", "drop_not_logged");
wait("a word after a drop with one start", ended, { ...renewed, starts: 1 }, CLOSED, "fail", "no_new_chat");
wait("a new chat that answered before the wait was over", ended, { ...renewed, waited: 599 }, CLOSED, "fail", "short_wait");
wait("two Bash calls in the client", ended, { ...kept, bashCalls: 2, bashRuns: 2 }, KEPT, "fail", "bash_repeated");
wait("a second Bash call that did not run", ended, { ...kept, bashCalls: 2 }, KEPT, "fail", "bash_repeated");
wait("a word with no Bash run in the client", ended, { ...kept, bashRuns: 0 }, KEPT, "not_proven", "no_bash_run");
wait("no Bash call", ended, { ...kept, word: false, bashCalls: 0, bashRuns: 0, calls: [] }, NONE, "not_seen", "no_wait_call");
wait("a reply without the word", ended, { ...kept, word: false }, KEPT, "fail", "wrong_word");
wait("a word with no answer of the bridge", ended, { ...kept, calls: [{ answer: "open", millis: null }] }, NONE, "not_proven", "no_bridge_answer");
wait("a call that the relay declined", ended, { ...kept, word: false, calls: [{ answer: "declined", millis: 10 }] }, NONE, "fail", "call_declined");
wait("a drop before a stop of the run", late, { ...renewed, word: false, starts: 1 }, CLOSED, "not_proven", "time_limit");
wait("a message that never went out", unsent, kept, NONE, "not_run", "not_reached");

const frame = (value: object) => `${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`;
const prompt = (text: string) => frame({ id: 1, method: "session/prompt", params: { sessionId: "fake", prompt: [{ type: "text", text }] } });
const WAIT: Probe = { kind: "wait", command: "print the private word", text: "private-word" };
const setup = (probes: readonly Probe[] = []) => {
  const events: string[] = [], stop = (cause: string) => events.push(cause);
  const budget = createBudget(stop), observer = wireEvidence(budget, stop, () => probes);
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  observer.attach(child as unknown as ChildProcessWithoutNullStreams, 1);
  child.stdout.on("data", () => {});
  return { child, events, observer };
};
const line = (text: string, role = "user") => JSON.stringify({ role, type: "text", text });

for (const { name, text, lines, bare } of [
  { name: "a text after a fixed line", text: "The conversation continues with the text below:\n/context\nReply", lines: ["context"], bare: false },
  { name: "a text in the history of a new chat", text: `guide\n\n${line("/compact")}\n${line("Reply")}`, lines: ["compact"], bare: false },
  { name: "a text at the start", text: "/context\nReply", lines: ["context"], bare: true },
  { name: "a changed text", text: "guide\n/context now\n /compact\nUse /help", lines: [], bare: false },
  { name: "a text that another role wrote", text: `guide\n${line("/context", "assistant")}`, lines: [], bare: false },
  { name: "a command that is not on the fixed list", text: "guide\n/login", lines: [], bare: false },
]) {
  it(`reads the command lines of ${name}`, () => {
    const { child, observer } = setup();
    child.stdin.write(prompt(text));
    assert.deepEqual([observer.turns[0]?.commandLines, observer.turns[0]?.slash], [lines, bare]);
  });
}

const newChat = frame({ id: 9, method: "session/new", params: { mcpServers: [{ name: "relay",
  headers: [{ name: "x-subswitch-capability", value: "sample" }] }] } });
const answer = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "private-word" }], isError: false } };
const event = (message: object) => `event: message\ndata: ${JSON.stringify(message)}\n\n`;
const progress = event({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "t", progress: 1 } });

/** One held call of the bridge: the request, the signs of life that the relay writes, then the end or a drop. */
const heldCall = (options: { readonly accept?: string; readonly token?: string; readonly signs?: readonly string[]; readonly end?: string }) => {
  const { child, observer } = setup([WAIT]), control = new AbortController();
  child.stdin.write(newChat);
  child.stdin.write(prompt("Use Bash"));
  const req = Object.assign(new EventEmitter(), { headers: { "x-subswitch-capability": "sample",
    ...(options.accept === undefined ? {} : { accept: options.accept }) } });
  const res = Object.assign(new EventEmitter(), { writableFinished: options.end !== undefined, end: () => {}, write: () => true });
  observeBridge(req as unknown as IncomingMessage, res as unknown as ServerResponse, observer, control.signal);
  req.emit("data", Buffer.from(JSON.stringify({ method: "tools/call", id: 1, params: { name: "Bash", arguments: { command: WAIT.command },
    ...(options.token === undefined ? {} : { _meta: { progressToken: options.token } }) } })));
  req.emit("end");
  for (const sign of options.signs ?? []) Reflect.apply(res.write, res, [sign]);
  if (options.end !== undefined) Reflect.apply(res.end, res, [options.end]);
  res.emit("close");
  return observer.turns[0]?.tools[0];
};

it("reads an answer that is the last event of an event stream", () => {
  const seen = heldCall({ accept: "application/json, text/event-stream", signs: [": wait\n\n", ": wait\n\n"], end: event(answer) });
  assert.deepEqual([seen?.answer, seen?.bytes], ["whole", Buffer.byteLength("private-word")]);
  assert.deepEqual(seen?.signs, { eventStream: true, progressToken: false, progress: 0, comment: 2 });
  assert.equal(JSON.stringify(seen).includes("private"), false);
});

it("counts the progress signs of a call that has a token", () => {
  const seen = heldCall({ accept: "text/event-stream", token: "private-token", signs: [progress, progress, progress], end: event(answer) });
  assert.deepEqual(seen?.signs, { eventStream: true, progressToken: true, progress: 3, comment: 0 });
  assert.equal(JSON.stringify(seen).includes("private"), false);
});

it("gives the time of a drop, and no event stream for a plain call", () => {
  const seen = heldCall({});
  assert.equal(seen?.answer, "dropped");
  assert.ok(Number.isInteger(seen?.millis));
  assert.deepEqual(seen?.signs, { eventStream: false, progressToken: false, progress: 0, comment: 0 });
});

const reply = frame({ id: 1, result: { stopReason: "end_turn" } });
const cancel = frame({ method: "session/cancel", params: { sessionId: "fake" } });
const notice = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true,
  content: [{ type: "text", text: "Subswitch did not accept this tool call. It did not run." }] } });

/** One held wait call, then the events of its end in the order of the wire. */
for (const { name, events: order, lost, stillRan } of [
  { name: "a prompt that ends before the relay stops the program", events: ["reply", "notice", "stdinEnd", "SIGTERM"], lost: "prompt_ended", stillRan: true },
  { name: "a program that exits before the relay stops it", events: ["exit", "notice"], lost: "program_exited", stillRan: false },
  { name: "a call that the program closes, then the signal of the relay", events: ["close", "cancel", "stdinEnd", "SIGTERM"], lost: undefined, stillRan: true },
  { name: "an answer of the program to the cancel of the relay", events: ["close", "cancel", "reply", "stdinEnd", "exit"], lost: undefined, stillRan: true },
  { name: "a call that closes, then an exit that no signal of the relay made", events: ["close", "cancel", "stdinEnd", "exit"], lost: undefined, stillRan: false },
]) {
  it(`shows what ended the wait call for ${name}`, () => {
    const { child, observer } = setup([WAIT]);
    child.stdin.write(newChat);
    child.stdin.write(prompt("Use Bash"));
    const call = observer.bridgeCall("sample", "Bash", { command: WAIT.command });
    for (const step of order) {
      if (step === "reply") child.stdout.write(reply);
      else if (step === "cancel") child.stdin.write(cancel);
      else if (step === "stdinEnd") child.stdin.end();
      else if (step === "notice") call?.answered(notice);
      else if (step === "close") call?.dropped();
      else if (step === "exit") child.emit("exit", 1, null);
      else child.emit("exit", null, step);
    }
    const seen = observer.turns[0]?.tools[0];
    assert.deepEqual([seen?.lost, seen?.stillRan === true], [lost, stillRan]);
    assert.ok(Number.isInteger(seen?.millis));
  });
}

for (const end of ["reply", "exit"] as const) {
  it(`counts the time of a loss by ${end} from the arrival of the call`, async () => {
    const { child, observer } = setup([WAIT]);
    child.stdin.write(newChat);
    child.stdin.write(prompt("Use Bash"));
    await delay(300);
    observer.bridgeCall("sample", "Bash", { command: WAIT.command });
    if (end === "reply") child.stdout.write(reply);
    else child.emit("exit", 1, null);
    const millis = observer.turns[0]?.tools[0]?.millis;
    assert.ok(typeof millis === "number" && millis < 250, String(millis));
  });
}

const scratch = async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), "grok-live-small-go-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
};

it("gives the small mode its own go file and line", () => {
  assert.equal(GO.small.file, "grok-live-small.go");
  assert.equal(GO.small.phrase, "start Grok live check small: 2 starts, 4 prompts, 12 model calls, 960 seconds");
  assert.notEqual(GO.small.file, GO.full.file);
});

for (const [mode, other] of [["small", "full"], ["full", "small"]] as const) {
  it(`starts no ${mode} run from a go file of the ${other} mode`, async t => {
    const root = await scratch(t);
    await writeFile(join(root, GO[other].file), `${GO[other].phrase}\n`, { mode: 0o600 });
    assert.deepEqual(consumeGo(root, mode), { ok: false, error: "go_missing" });
    await writeFile(join(root, GO[mode].file), `${GO[other].phrase}\n`, { mode: 0o600 });
    assert.deepEqual(consumeGo(root, mode), { ok: false, error: "phrase_mismatch" });
    assert.equal(consumeGo(root, other).ok, true);
  });
}

it("has the small caps, and time limits of the parts that fit in the total", () => {
  assert.deepEqual([SMALL_LIMITS.starts, SMALL_LIMITS.prompts, SMALL_LIMITS.modelCalls, SMALL_LIMITS.totalMs], [2, 4, 12, 960_000]);
  const live = runTimes(false, false, true);
  assert.deepEqual([live.hold, live.threshold, live.total, live.turn, live.wait, live.reply], [605_000, 600_000, 960_000, 90_000, 750_000, 750_000]);
  // Two slash messages, then the long wait with time for a new chat.
  assert.ok(2 * live.turn + live.wait <= live.total && live.hold + 120_000 <= live.wait);
  assert.ok(live.hold < LIMITS.hookSeconds * 1_000);
  assert.deepEqual(runTimes(true, true, true), live);
  const short = runTimes(true, false, true);
  assert.ok(short.threshold < short.hold && short.total < 30_000);
});

it("stops the small run at its own model call cap", () => {
  const stops: string[] = [], budget = createBudget(reason => stops.push(reason), SMALL_LIMITS);
  budget.finish(budget.begin(), SMALL_LIMITS.modelCalls - 1);
  assert.deepEqual(stops, []);
  budget.begin();
  assert.deepEqual(stops, ["model_calls_cap"]);
});

const SHA = "a".repeat(40), ROOT = "/scratch";
for (const { args, parsed } of [
  { args: ["--live", "--small", "--scratch-root", ROOT, "--expect-head", SHA], parsed: { mode: "live", small: true, root: ROOT, expected: SHA, claude: false } },
  { args: ["--live", "--scratch-root", ROOT, "--expect-head", SHA], parsed: { mode: "live", small: false, root: ROOT, expected: SHA, claude: false } },
  { args: ["--dry-run", "--small", "--scratch-root", ROOT], parsed: { mode: "dry-run", small: true, root: ROOT, claude: false } },
  { args: ["--dry-run", "--small", "--scratch-root", ROOT, "--claude"], parsed: { mode: "dry-run", small: true, root: ROOT, claude: true } },
  { args: ["--print", "--small"], parsed: { mode: "print", small: true } },
  { args: ["--print"], parsed: { mode: "print", small: false } },
]) {
  it(`takes the arguments ${args.filter(arg => arg.startsWith("--")).join(" ")}`, () => assert.deepEqual(parseArgs(args), parsed));
}

for (const [name, args] of [
  ["no commit", ["--live", "--small", "--scratch-root", ROOT]],
  ["the mode word after the folder", ["--live", "--scratch-root", ROOT, "--small", "--expect-head", SHA]],
  ["the mode word first", ["--small", "--dry-run", "--scratch-root", ROOT]],
  ["the mode word two times", ["--dry-run", "--small", "--small", "--scratch-root", ROOT]],
  ["a client choice for a live run", ["--live", "--small", "--scratch-root", ROOT, "--expect-head", SHA, "--claude"]],
  ["one more word", ["--print", "--small", "--claude"]],
  ["no folder", ["--dry-run", "--small", "--scratch-root"]],
] as const) {
  it(`refuses ${name}`, () => assert.equal(parseArgs(args), undefined));
}

it("prints the go line, caps and prompts of the small mode without setup", async () => {
  const lines: string[] = [];
  assert.equal(await runGate(["--print", "--small"], {}, text => lines.push(text)), 0);
  const printed = JSON.parse(lines[0] ?? "null");
  assert.deepEqual([printed.goFile, printed.goLine], [GO.small.file, GO.small.phrase]);
  assert.deepEqual([printed.caps.starts, printed.caps.prompts, printed.caps.modelCalls, printed.caps.totalMs], [2, 4, 12, 960_000]);
  assert.deepEqual(printed.order, ["slash_first", "slash_later", "wait"]);
  assert.match(printed.prompts.slash, /word/u);
});
