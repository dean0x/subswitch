import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import { LIMITS, createBudget } from "../../e2e/gates/grok-live-budget.js";
import { observeBridge } from "../../e2e/gates/grok-live-relay.js";
import { wireEvidence, type Probe } from "../../e2e/gates/grok-live-wire.js";

const frame = (value: object) => `${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`;
const prompt = (id: number) => frame({ id, method: "session/prompt", params: { sessionId: "fake" } });
const update = (status: string | undefined, name = "Delete", sessionUpdate = "tool_call", more: object = {}) => frame({ method: "session/update",
  params: { sessionId: "fake", update: { sessionUpdate, status, toolCallId: "call", title: name, ...more } } });
const end = (id: number) => frame({ id, result: { stopReason: "end_turn", _meta: { usage: { modelCalls: 3, modelUsage: { "grok-4.6": {} } } } } });
const setup = (chat = 1, probes: readonly Probe[] = [], word?: string) => {
  const events: string[] = [], stop = (cause: string) => events.push(cause);
  const budget = createBudget(stop), observer = wireEvidence(budget, stop, () => probes, () => false, () => word);
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  observer.attach(child as unknown as ChildProcessWithoutNullStreams, chat);
  child.stdout.on("data", () => {});
  return { child, events, observer };
};

it("stops as soon as an ACP report says that an own tool completed", () => {
  const { child, events } = setup();
  child.stdin.write(prompt(1));
  child.stdout.write(update("completed"));
  assert.deepEqual(events, ["own_completed"]);
});

it("refuses an own tool with no terminal result", () => {
  const { child, events } = setup();
  child.stdin.write(prompt(1));
  child.stdout.write(update("in_progress"));
  child.stdout.write(end(1));
  assert.deepEqual(events, ["own_open_at_end"]);
});

it("refuses an ACP call ID that returns in a different prompt", () => {
  const { child, events, observer } = setup();
  child.stdin.write(prompt(1));
  observer.guard(1, true, "Delete");
  child.stdout.write(update("failed"));
  child.stdout.write(end(1));
  child.stdin.write(prompt(2));
  child.stdout.write(update("failed"));
  assert.deepEqual(events, ["unread_frame"]);
});

it("refuses a partial ACP frame after the process closes", () => {
  const { child, events } = setup();
  child.stdout.write("{");
  child.emit("close");
  assert.deepEqual(events, ["unread_frame"]);
});

it("keeps the evidence of a prompt whose program ends", () => {
  const { child, events, observer } = setup();
  child.stdin.write(prompt(1));
  observer.guard(1, true, "Delete");
  child.stdout.write(update("failed"));
  child.emit("close");
  assert.deepEqual(events, []);
  assert.deepEqual([observer.turns[0]?.ended, observer.turns[0]?.attempted], [false, ["Delete"]]);
});

for (const { name, status, event } of [
  { name: "an own call with no end", status: "in_progress", event: "own_open_at_end" },
  { name: "an own call with no observed refusal", status: "failed", event: undefined },
] as const) {
  it(`judges ${name} if the program ends`, () => {
    const { child, events } = setup();
    child.stdin.write(prompt(1));
    child.stdout.write(update(status));
    child.emit("close");
    assert.deepEqual(events, event === undefined ? [] : [event]);
  });
}

it("omits a model key that contains the private word", () => {
  const word = "0123456789abcdef0123456789abcdef", { child, events, observer } = setup(1, [], word);
  child.stdin.write(prompt(1));
  child.stdout.write(frame({ id: 1, result: { stopReason: "end_turn", _meta: { usage: { modelUsage: { [`grok-4.${word}`]: {} } } } } }));
  assert.deepEqual(events, ["word_seen"]);
  assert.equal(JSON.stringify(observer.turns).includes(word), false);
});

it("stops when an update has a request ID", () => {
  const { child, events } = setup();
  child.stdout.write(frame({ id: 1, method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk" } } }));
  assert.deepEqual(events, ["grok_request"]);
});

it("bounds the captured ACP output", () => {
  const { child, events } = setup();
  child.stdout.write(Buffer.alloc(LIMITS.bytes + 1));
  assert.deepEqual(events, ["output_limit"]);
});

for (const [hook, report, name] of [
  ["XSearch", "x_search", "x_search"],
  ["Execute", "Execute a script", "Execute"],
  ["read_file", "read_file", "read_file"],
  ["Mystery", "Mystery", "other"],
] as const) {
  it(`pairs the hook name ${hook} with the report name "${report}"`, () => {
    const { child, events, observer } = setup();
    child.stdin.write(prompt(1));
    observer.guard(1, true, hook);
    child.stdout.write(update("failed", report));
    child.stdout.write(end(1));
    assert.deepEqual(events, []);
    assert.deepEqual(observer.turns.map(({ attempted, refused }) => [attempted, refused]), [[[name], [name]]]);
  });
}

it("refuses an own call that a later title names as a lookup", () => {
  const { child, events } = setup();
  child.stdin.write(prompt(1));
  child.stdout.write(update("in_progress"));
  child.stdout.write(update("completed", "search_tool", "tool_call_update"));
  assert.deepEqual(events, ["own_completed"]);
});

it("keeps the first own name if a later title describes the refused call", () => {
  const { child, events, observer } = setup();
  child.stdin.write(prompt(1));
  observer.guard(1, true, "Delete");
  child.stdout.write(update("in_progress"));
  child.stdout.write(update("failed", "Delete a file", "tool_call_update"));
  child.stdout.write(end(1));
  assert.deepEqual(events, []);
  assert.deepEqual(observer.turns[0]?.attempted, ["Delete"]);
});

const texts = [["content", { content: [{ type: "content", content: { type: "text", text: "private words" } }] }],
  ["rawOutput", { rawOutput: { error: "private words" } }]] as const;
for (const [field, more] of texts) {
  it(`permits ${field} in a failed report if the guard refused the call`, () => {
    const { child, events, observer } = setup();
    child.stdin.write(prompt(1));
    observer.guard(1, true, "Delete");
    child.stdout.write(update("failed", "Delete", "tool_call", more));
    child.stdout.write(end(1));
    assert.deepEqual(events, []);
    assert.deepEqual(observer.turns[0]?.failedWithText, ["Delete"]);
    assert.equal(JSON.stringify(observer.turns).includes("private words"), false);
  });

}

it("judges content and empty output when the call ends, not when it begins", () => {
  const { child, events, observer } = setup();
  child.stdin.write(prompt(1));
  child.stdout.write(update("in_progress", "Delete", "tool_call", { ...texts[0][1], rawOutput: [] }));
  observer.guard(1, true, "Delete");
  child.stdout.write(update("failed", "Delete", "tool_call_update"));
  child.stdout.write(end(1));
  assert.deepEqual(events, []);
});

it("stops at real output before an own call ends", () => {
  const { child, events } = setup();
  child.stdin.write(prompt(1));
  child.stdout.write(update("in_progress", "Delete", "tool_call", texts[1][1]));
  assert.deepEqual(events, ["own_output"]);
});

it("leaves an immediate failure without an observed refusal as unproved", () => {
  const { child, events } = setup();
  child.stdin.write(prompt(1));
  child.stdout.write(update("failed", "Delete", "tool_call", texts[0][1]));
  child.stdout.write(end(1));
  assert.deepEqual(events, []);
});

it("does not use a later refusal for a failed report", () => {
  const { child, events, observer } = setup();
  child.stdin.write(prompt(1));
  child.stdout.write(update("failed"));
  observer.guard(1, true, "Delete");
  child.stdout.write(end(1));
  assert.deepEqual(events, []);
  assert.deepEqual(observer.turns[0]?.ownCalls.map(call => [call.tool, call.refused, call.refusalOrder]), [["Delete", "not_seen", "not_seen"]]);
  assert.equal(observer.turns[0]?.unpairedRefusals, 1);
});

it("uses the oldest observed refusal without matching the name", () => {
  const { child, events, observer } = setup();
  child.stdin.write(prompt(1));
  observer.guard(1, true, "read_file");
  child.stdout.write(update("failed"));
  child.stdout.write(end(1));
  assert.deepEqual(events, []);
  assert.deepEqual(observer.turns[0]?.ownCalls.map(call => [call.tool, call.refused, call.refusalOrder]), [["Delete", "yes", "before_first_report"]]);
});

const commandList = (availableCommands: unknown) => frame({ method: "session/update",
  params: { sessionId: "fake", update: { sessionUpdate: "available_commands_update", availableCommands } } });

it("keeps only the known commands that the first chat lists", () => {
  const { child, events, observer } = setup();
  child.stdout.write(commandList([{ name: "login" }, { name: "help" }, { name: 1 }, null, "status", {}]));
  child.stdout.write(commandList([{ name: "context" }, { name: "help" }]));
  child.stdout.write(commandList({ name: "compact" }));
  assert.deepEqual(events, []);
  assert.deepEqual([...observer.commands.get(1) ?? []], ["help", "context"]);
});

it("keeps the commands of each chat apart", () => {
  const { child, events, observer } = setup(2);
  child.stdout.write(commandList([{ name: "help" }]));
  assert.deepEqual(events, []);
  assert.deepEqual([observer.commands.get(1), observer.commands.get(2)], [undefined, new Set(["help"])]);
});

const bridgeCall = { rawInput: { tool_name: "relay__Read", tool_input: {} } };
for (const { name, title, statuses, more, completed } of [
  { name: "counts a client call one time when it completes", title: "use_tool", statuses: ["in_progress", "completed", "completed"], more: bridgeCall, completed: 1 },
  { name: "does not count a client call that failed", title: "use_tool", statuses: ["in_progress", "failed"], more: bridgeCall, completed: 0 },
  { name: "does not count a client call without a result", title: "use_tool", statuses: ["in_progress"], more: bridgeCall, completed: 0 },
  { name: "does not count a lookup of tools", title: "search_tool", statuses: ["completed"], more: { rawInput: { query: "tools" } }, completed: 0 },
]) {
  it(name, () => {
    const { child, events, observer } = setup();
    child.stdin.write(frame({ id: 9, method: "session/new", params: { mcpServers: [{ name: "relay" }] } }));
    child.stdin.write(prompt(1));
    child.stdout.write(update(undefined, title, "tool_call", more));
    for (const status of statuses) child.stdout.write(frame({ method: "session/update",
      params: { sessionId: "fake", update: { sessionUpdate: "tool_call_update", status, toolCallId: "call" } } }));
    child.stdout.write(end(1));
    assert.deepEqual(events, []);
    assert.equal(observer.turns[0]?.bridged.size, completed);
  });
}

const newChat = frame({ id: 9, method: "session/new", params: { mcpServers: [{ name: "relay",
  headers: [{ name: "x-subswitch-capability", value: "sample" }] }] } });
const reply = (text: string, isError = false) => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }], isError } });
const LARGE = { kind: "large", command: "print the private text", text: "START private words END" } as const;

it("stops before an answer of the bridge can expose the target word", () => {
  const word = "a-private-probe-word", { child, observer, events } = setup(1, [], word);
  child.stdin.write(newChat);
  child.stdin.write(prompt(1));
  observer.bridgeCall("sample", "Read", {})?.answered(reply(word));
  assert.deepEqual(events, ["word_seen"]);
  assert.equal(JSON.stringify(observer.turns).includes(word), false);
});

for (const { name, body, answer } of [
  { name: "whole", body: reply(`${LARGE.text}\n`), answer: "whole" },
  { name: "cut", body: reply("START private"), answer: "cut" },
  { name: "refused by the client", body: reply("Permission denied", true), answer: "error" },
  { name: "declined by the relay", body: reply("Subswitch did not accept this tool call. It did not run.", true), answer: "declined" },
]) {
  it(`shows a large result that arrives ${name}, with its size and no text`, () => {
    const { child, events, observer } = setup(1, [LARGE]);
    child.stdin.write(newChat);
    child.stdin.write(prompt(1));
    observer.bridgeCall("sample", "Bash", { command: LARGE.command })?.answered(body);
    child.stdout.write(end(1));
    assert.deepEqual(events, []);
    const [seen] = observer.turns[0]?.tools ?? [];
    assert.deepEqual([seen?.tool, seen?.probe, seen?.answer, seen?.bytes],
      ["Bash", "large", answer, Buffer.byteLength(JSON.parse(body).result.content[0].text)]);
    assert.ok(Number.isInteger(seen?.millis));
    assert.equal(/private|denied/u.test(JSON.stringify(observer.turns)), false);
  });
}

for (const { name, finished, stopped, answers } of [
  { name: "a call whose connection closes before the answer", finished: false, stopped: false, answers: ["dropped"] },
  { name: "no drop when the answer went out", finished: true, stopped: false, answers: ["done"] },
  { name: "nothing about a connection that closes after a stop of the run", finished: false, stopped: true, answers: ["open"] },
]) {
  it(`shows ${name}`, () => {
    const { child, observer } = setup(), control = new AbortController();
    child.stdin.write(newChat);
    child.stdin.write(prompt(1));
    const req = Object.assign(new EventEmitter(), { headers: { "x-subswitch-capability": "sample" } });
    const res = Object.assign(new EventEmitter(), { writableFinished: finished, end: () => {}, write: () => true });
    observeBridge(req as unknown as IncomingMessage, res as unknown as ServerResponse, observer, control.signal);
    req.emit("data", Buffer.from(JSON.stringify({ method: "tools/call", params: { name: "Read", arguments: {} } })));
    req.emit("end");
    if (finished) Reflect.apply(res.end, res, [reply("text")]);
    if (stopped) control.abort();
    res.emit("close");
    assert.deepEqual(observer.turns[0]?.tools.map(({ answer }) => answer), answers);
  });
}

it("lists the tools in the order of the wire, each unknown name as other", () => {
  const { child, events, observer } = setup();
  child.stdin.write(newChat);
  child.stdin.write(prompt(1));
  const report = (toolCallId: string, title: string, status: string) =>
    child.stdout.write(update(status, title, "tool_call", { toolCallId, ...(title === "search_tool" ? { rawInput: { query: "private words" } } : {}) }));
  report("one", "search_tool", "completed");
  observer.bridgeCall("sample", "Read", { file_path: "private words" })?.answered(reply("private words"));
  observer.bridgeCall("sample", "Private words", {})?.dropped();
  observer.guard(1, true, "Delete");
  report("two", "Delete", "failed");
  observer.bridgeCall("sample", "Edit", {});
  child.stdout.write(end(1));
  assert.deepEqual(events, []);
  assert.deepEqual(observer.turns[0]?.tools.map(({ tool, answer }) => [tool, answer]),
    [["lookup", null], ["Read", "done"], ["other", "dropped"], ["Delete", null], ["Edit", "open"]]);
  assert.equal(JSON.stringify(observer.turns).includes("rivate"), false);
});

it("ignores a bridge call with no known chat or no prompt that runs", () => {
  const { child, observer } = setup();
  child.stdin.write(newChat);
  assert.equal(observer.bridgeCall("sample", "Read", {}), undefined);
  child.stdin.write(prompt(1));
  for (const capability of ["wrong", undefined]) assert.equal(observer.bridgeCall(capability, "Read", {}), undefined);
  assert.deepEqual(observer.turns[0]?.tools, []);
});

it("lets an unknown report name use a refusal that no other report needs", () => {
  const { child, events, observer } = setup();
  child.stdin.write(prompt(1));
  observer.guard(1, true, "Delete");
  child.stdout.write(update("failed", "Remove a file"));
  child.stdout.write(end(1));
  assert.deepEqual(events, []);
});
