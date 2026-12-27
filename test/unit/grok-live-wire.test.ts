import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import { LIMITS, createBudget } from "../../e2e/gates/grok-live-budget.js";
import { wireEvidence } from "../../e2e/gates/grok-live-wire.js";

const frame = (value: object) => `${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`;
const prompt = (id: number) => frame({ id, method: "session/prompt", params: { sessionId: "fake" } });
const update = (status: string, name = "Delete", sessionUpdate = "tool_call") => frame({ method: "session/update",
  params: { sessionId: "fake", update: { sessionUpdate, status, toolCallId: "call", title: name } } });
const end = (id: number) => frame({ id, result: { stopReason: "end_turn", _meta: { usage: { modelCalls: 3, modelUsage: { "grok-4.6": {} } } } } });
const setup = () => {
  const events: string[] = [], stop = (cause: string) => events.push(cause);
  const budget = createBudget(stop), observer = wireEvidence(budget, stop);
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  observer.attach(child as unknown as ChildProcessWithoutNullStreams, 1);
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
  const { child, events } = setup();
  child.stdin.write(prompt(1));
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
