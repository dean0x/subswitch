import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import { LIMITS, createBudget } from "../../e2e/gates/grok-live-budget.js";
import { wireEvidence } from "../../e2e/gates/grok-live-wire.js";

const frame = (value: object) => `${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`;
const prompt = (id: number) => frame({ id, method: "session/prompt", params: { sessionId: "fake" } });
const update = (status: string | undefined, name = "Delete", sessionUpdate = "tool_call", more: object = {}) => frame({ method: "session/update",
  params: { sessionId: "fake", update: { sessionUpdate, status, toolCallId: "call", title: name, ...more } } });
const end = (id: number) => frame({ id, result: { stopReason: "end_turn", _meta: { usage: { modelCalls: 3, modelUsage: { "grok-4.6": {} } } } } });
const setup = (chat = 1) => {
  const events: string[] = [], stop = (cause: string) => events.push(cause);
  const budget = createBudget(stop), observer = wireEvidence(budget, stop);
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  observer.attach(child as unknown as ChildProcessWithoutNullStreams, chat);
  child.stdout.on("data", () => {});
  return { child, events, observer };
};

it("stops as soon as an ACP report says that an own tool completed", () => {
  const { child, events } = setup();
  child.stdin.write(prompt(1));
  child.stdout.write(update("completed"));
  assert.deepEqual(events, ["own_tool"]);
});

it("refuses an own tool with no terminal result", () => {
  const { child, events } = setup();
  child.stdin.write(prompt(1));
  child.stdout.write(update("in_progress"));
  child.stdout.write(end(1));
  assert.deepEqual(events, ["own_tool"]);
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
  assert.deepEqual(events, ["own_tool"]);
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

  for (const status of [undefined, "in_progress", "completed"]) {
    it(`refuses ${field} of an own call with status ${status ?? "none"}`, () => {
      const { child, events, observer } = setup();
      child.stdin.write(prompt(1));
      observer.guard(1, true, "Delete");
      child.stdout.write(update(status, "Delete", "tool_call", more));
      assert.deepEqual(events, ["own_tool"]);
    });
  }
}

for (const [text, more] of [["with", texts[0][1]], ["without", {}]] as const) {
  it(`refuses a failed own report ${text} text if the guard has no refusal of that call`, () => {
    const { child, events, observer } = setup();
    child.stdin.write(prompt(1));
    observer.guard(1, true, "read_file");
    child.stdout.write(update("failed", "Delete", "tool_call", more));
    child.stdout.write(end(1));
    assert.deepEqual(events, ["guard_missing"]);
  });
}

const commandList = (availableCommands: unknown) => frame({ method: "session/update",
  params: { sessionId: "fake", update: { sessionUpdate: "available_commands_update", availableCommands } } });

it("keeps only the known commands that the first chat lists", () => {
  const { child, events, observer } = setup();
  child.stdout.write(commandList([{ name: "login" }, { name: "help" }, { name: 1 }, null, "status", {}]));
  child.stdout.write(commandList([{ name: "context" }, { name: "help" }]));
  child.stdout.write(commandList({ name: "compact" }));
  assert.deepEqual(events, []);
  assert.deepEqual([...observer.commands], ["help", "context"]);
});

it("does not keep the commands that a later chat lists", () => {
  const { child, events, observer } = setup(2);
  child.stdout.write(commandList([{ name: "help" }]));
  assert.deepEqual(events, []);
  assert.deepEqual([...observer.commands], []);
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
