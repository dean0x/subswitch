import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, it } from "node:test";
import {
  assistantMessage, CHANNEL_COUNTS, customToolMessage, foreignToolEvent, modelCallCompleted, otherServerTool, REFUSAL_TEXT,
  SDK_CALL, summaryStarted, textDelta, thinkingDelta, toolEvent, toolMessage, toolRequestsListed,
} from "../fixtures/cursor-sdk-events.js";
import { installCursorHost, type FakeSdkInstall } from "../helpers/cursor-fake-sdk.js";
import { MODEL, READ_TOOL, startHost, type HostChild } from "../helpers/cursor-host-child.js";

// One host serves all tests of this file, as in the relay. Each test has its own chat.
let install: FakeSdkInstall;
let host: HostChild;
before(async () => {
  install = installCursorHost();
  host = startHost(undefined, install, { sdk: { models: [
    { id: "grok-4.7", displayName: "Grok 4.7", account: "private" }, { id: "bad id", displayName: "Bad" }, { id: "x" },
  ] } });
  await host.ready();
});
after(() => {
  host.kill("SIGKILL");
  install.remove();
});

const REFUSED_CALL = { content: [{ type: "text", text: "This tool call did not complete." }], isError: true };
const answerOf = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], isError });
const call = (id = SDK_CALL, input: object = { path: "a.txt" }) => ["call", "read", input, { toolCallId: id }] as const;
const kinds = (run: number) => host.events(run).map(({ kind }) => kind);

it("sends the text and the counts of a run in numbered events after the ack", async () => {
  const run = host.run(await host.chat(), ["update", textDelta("hel")], ["update", textDelta("lo")], ["message", assistantMessage("hello")],
    ["update", modelCallCompleted()], ["update", modelCallCompleted()], ["update", textDelta("!")]);
  assert.deepEqual(await host.end(run), { generation: 1, operationId: run, chat: 1, event: 5, kind: "run_end", outcome: "completed", counts: CHANNEL_COUNTS });
  assert.equal(host.text(run), "hello!");
  assert.deepEqual(kinds(run), ["text_delta", "text_delta", "usage", "text_delta", "run_end"]);
  assert.deepEqual(host.messages.filter(({ operationId }) => operationId === run).map((message) => "event" in message ? message.event : message.kind),
    ["ack", 1, 2, 3, 4, 5]);
});

it("holds a tool call until the native result comes, and keeps its error mark", async () => {
  const chat = await host.chat();
  const run = host.run(chat, ["update", textDelta("before")], ["update", toolEvent("read")], ["message", customToolMessage("read")], call(),
    ["results"], ["update", toolEvent("read", SDK_CALL, "m", "tool-call-completed")]);
  const { call: handle, modelStep, name, input, event } = await host.wait(run, "tool_call");
  assert.deepEqual({ handle, modelStep, name, input, event }, { handle: 1, modelStep: 1, name: "read", input: { path: "a.txt" }, event: 2 });
  const result = answerOf("no such file", true);
  await host.wait(host.send({ kind: "answer", chat, call: handle, result }), "ack");
  assert.equal((await host.end(run)).kind, "run_end");
  assert.equal(host.text(run), `before${JSON.stringify([result])}`);
});

it("binds each call to its model step, also when the call comes before its event", async () => {
  const chat = await host.chat();
  const run = host.run(chat, ["update", modelCallCompleted("first")], call("a"), call("b"),
    ["update", toolEvent("read", "b", "second")], ["update", toolEvent("read", "a", "second")], ["results"]);
  const deadline = host.wait(run, "tool_call");
  await deadline;
  for (const text of ["b", "a"]) {
    const handle = text === "b" ? 1 : 2;
    await host.wait(host.send({ kind: "answer", chat, call: handle, result: answerOf(text) }), "ack");
  }
  await host.end(run);
  const calls = host.events(run).filter((event) => event.kind === "tool_call");
  assert.deepEqual(calls.map(({ modelStep }) => modelStep), [2, 2]);
  assert.equal(host.text(run), JSON.stringify([answerOf("a"), answerOf("b")]));
});

it("refuses an answer for an unknown call, a settled call and a chat with no run", async () => {
  const chat = await host.chat();
  const answer = (handle: number, to = chat) => host.wait(host.send({ kind: "answer", chat: to, call: handle, result: answerOf("x") }), "ack", "operation_fault");
  const run = host.run(chat, ["update", toolEvent("read")], call(), ["results"], ["hang"]);
  await host.wait(run, "tool_call");
  assert.deepEqual([(await answer(2)).kind, (await answer(1)).kind, (await answer(1)).kind, (await answer(1, 9999)).kind],
    ["operation_fault", "ack", "operation_fault", "operation_fault"]);
  await host.wait(host.send({ kind: "cancel", chat, runOperationId: run }), "ack");
});

it("cancels a run on each tool event that is not a custom tool, and forwards nothing", async () => {
  const taskUpdate = { type: "tool-call-delta", callId: "c", modelCallId: "m", taskUpdate: textDelta("child") };
  const samples: readonly (readonly [string, object])[] = [
    ["update", foreignToolEvent({ type: "shell", args: { command: "ls" } })], ["update", foreignToolEvent({ type: "task", args: {} })],
    ["update", foreignToolEvent({ type: "read", args: {} })], ["update", foreignToolEvent({ name: "GetDynamicTools", type: "mcp", args: {} })],
    ["update", foreignToolEvent({ type: "shell", args: {} }, "partial-tool-call")], ["update", foreignToolEvent({ type: "mcp", args: 1 })],
    ["update", foreignToolEvent(otherServerTool("read"))], ["update", toolEvent("write")], ["update", toolEvent("Read")],
    ["update", toolEvent(undefined, SDK_CALL, "m", "tool-call-completed")], ["update", taskUpdate],
    ["message", toolMessage("shell")], ["message", toolMessage("task")], ["message", customToolMessage("write")], ["message", { type: "task" }],
  ];
  const chat = await host.chat();
  for (const [index, [step, event]] of samples.entries()) {
    const cancels = host.records("cancel").length;
    const run = host.run(chat, ["update", thinkingDelta("x")], ["update", textDelta("not sent")], [step, event], ["update", textDelta("late")], ["hang"]);
    const end = await host.end(run);
    assert.equal(end.kind === "run_fault" ? end.code : end.kind, "foreign_tool", `sample ${index}`);
    assert.equal(host.text(run).includes("late"), false);
    assert.equal(host.records("cancel").length, cancels + 1);
  }
});

it("never permits a tool with the name task, also as a custom tool", async () => {
  const run = host.run(await host.chat([{ ...READ_TOOL, name: "task" }]), ["update", toolEvent("task")], ["hang"]);
  const end = await host.end(run);
  assert.equal(end.kind === "run_fault" && end.code, "foreign_tool");
});

it("does not show the tool-form read of the SDK, and does not fault on it", async () => {
  const run = host.run(await host.chat(), ["update", toolRequestsListed()], ["update", modelCallCompleted()]);
  assert.equal((await host.end(run)).kind, "run_end");
  assert.deepEqual(kinds(run), ["usage", "run_end"]);
});

it("cancels a run with a call of a foreign session, with no call ID or with an aborted signal", async () => {
  const chat = await host.chat();
  for (const [step, code] of [
    [["call", "read", {}, { toolCallId: SDK_CALL, sessionId: "child" }], "foreign_session"],
    [["call", "read", {}, { toolCallId: SDK_CALL, sessionId: null }], "foreign_session"],
    [["call", "read", {}, {}], "tool_event_timeout"],
    [["abortedCall", "read", { toolCallId: SDK_CALL }], "tool_call_lost"],
  ] as const) {
    const run = host.run(chat, ["update", toolEvent("read")], step, ["results"], ["hang"]);
    const end = await host.end(run);
    assert.equal(end.kind === "run_fault" && end.code, code);
    assert.equal(kinds(run).includes("tool_call"), false);
  }
});

it("cancels a run with a tool input over the limit or with too many open calls", async () => {
  const chat = await host.chat();
  const large = host.run(chat, ["update", toolEvent("read")], call(SDK_CALL, { text: "a".repeat(256 * 1024) }), ["hang"]);
  const largeEnd = await host.end(large);
  assert.equal(largeEnd.kind === "run_fault" && largeEnd.code, "tool_input_too_large");
  const calls = (total: number) => Array.from({ length: total }, (_, index) => [["update", toolEvent("read", `c${index}`)], call(`c${index}`)] as const).flat();
  const full = host.run(chat, ...calls(32), ["hang"]);
  await host.wait(host.send({ kind: "heartbeat" }), "heartbeat");
  const many = await host.wait(host.send({ kind: "cancel", chat, runOperationId: full }), "ack").then(() => host.end(full));
  assert.equal(many.kind, "run_end");
  assert.equal(kinds(full).filter((kind) => kind === "tool_call").length, 32);
  const over = await host.end(host.run(chat, ...calls(33), ["hang"]));
  assert.equal(over.kind === "run_fault" && over.code, "too_many_tool_calls");
});

it("cancels a run one time, settles its held call and gives the counts", async () => {
  const chat = await host.chat();
  const run = host.run(chat, ["update", toolEvent("read")], call(), ["results"], ["update", textDelta("late")], ["hang"]);
  await host.wait(run, "tool_call");
  const [results, cancelled] = [host.records("results").length, host.records("cancel").length];
  const cancels = [1, 2].map(() => host.wait(host.send({ kind: "cancel", chat, runOperationId: run }), "ack"));
  await Promise.all(cancels);
  const end = await host.end(run);
  assert.deepEqual(end.kind === "run_end" && [end.outcome, end.counts], ["cancelled", CHANNEL_COUNTS]);
  assert.deepEqual(host.records("results").slice(results), [[REFUSED_CALL]]);
  assert.equal(host.records("cancel").length, cancelled + 1);
  assert.equal(host.text(run), "");
  // An old run ID does not stop the next run.
  const next = host.run(chat, ["update", textDelta("next")], ["sleep", 30]);
  await host.wait(host.send({ kind: "cancel", chat, runOperationId: run }), "ack");
  const nextEnd = await host.end(next);
  assert.equal(nextEnd.kind === "run_end" && nextEnd.outcome, "completed");
});

it("cancels a send before the SDK has a run", async () => {
  const chat = await host.chat();
  const run = host.run(chat, ["slowSend"]);
  await host.wait(run, "ack");
  await host.wait(host.send({ kind: "cancel", chat, runOperationId: run }), "ack");
  const end = await host.end(run);
  assert.equal(end.kind === "run_end" && end.outcome, "cancelled");
});

it("permits one run for each chat", async () => {
  const chat = await host.chat();
  const run = host.run(chat, ["hang"]);
  assert.equal((await host.wait(host.run(chat, ["hang"]), "operation_fault")).code, "run_failed");
  assert.equal((await host.wait(host.run(9999, ["hang"]), "operation_fault")).code, "run_failed");
  assert.equal((await host.wait(host.send({ kind: "create", chat, model: MODEL, tools: [] }), "operation_fault")).code, "run_failed");
  await host.wait(host.send({ kind: "cancel", chat, runOperationId: run }), "ack");
});

it("removes the store of a closed chat, stops its run and permits the handle again", async () => {
  const chat = 5000;
  const create = () => host.wait(host.send({ kind: "create", chat, model: MODEL, tools: [READ_TOOL] }), "ack");
  await create();
  const store = join(host.folders.store, String(chat));
  assert.equal(existsSync(join(store, "agents.ndjson")), true);
  const run = host.run(chat, ["hang"]);
  await host.wait(run, "ack");
  await host.wait(host.send({ kind: "close", chat }), "ack");
  const end = await host.end(run);
  assert.equal(end.kind === "run_end" && end.outcome, "cancelled");
  assert.equal(existsSync(store), false);
  assert.equal(host.records("close").includes(store), true);
  await create();
  await host.wait(host.send({ kind: "close", chat }), "ack");
  await host.wait(host.send({ kind: "close", chat }), "ack");
});

it("maps the faults of a run only to closed codes", async () => {
  const chat = await host.chat();
  for (const [step, code] of [
    [["end", { status: "error", error: { code: "OPENAI", message: REFUSAL_TEXT } }], "provider_refusal"],
    [["end", { status: "error", error: { code: "OPENAI", message: "other" } }], "provider_error"],
    [["end", { status: "error", error: { code: "NEW_CODE", message: REFUSAL_TEXT } }], "run_failed"],
    [["reject", { name: "AuthenticationError" }], "key_refused"],
    [["rejectSend", { code: "PRO_USER_USAGE_LIMIT" }], "usage_limit"],
    [["end", { status: "unknown" }], "run_failed"],
    [["update", { type: "text-delta", text: 1 }], "run_failed"],
  ] as const) {
    const end = await host.end(host.run(chat, step));
    assert.equal(end.kind === "run_fault" && end.code, code);
  }
});

it("reports a refused create and removes its store", async () => {
  const before = readdirSync(host.folders.store).length;
  const create = (fault: object) => host.wait(host.send({
    kind: "create", chat: 6000, model: { id: "m", params: [{ id: "fail", value: JSON.stringify(fault) }] }, tools: [] }), "operation_fault");
  assert.equal((await create({ code: "FREE_TIER_UPGRADE_REQUIRED" })).code, "plan_no_sdk");
  assert.equal((await create({ code: "OPENAI" })).code, "run_failed");
  assert.equal(readdirSync(host.folders.store).length, before);
});

it("gives hidden thinking as a byte count and names a summary with no text", async () => {
  const run = host.run(await host.chat(), ["update", thinkingDelta("secret é")], ["update", summaryStarted]);
  await host.end(run);
  assert.deepEqual(kinds(run), ["hidden_usage", "summary_started", "run_end"]);
  const [hidden] = host.events(run);
  assert.equal(hidden?.kind === "hidden_usage" && hidden.bytes, 9);
});

it("joins small text parts, so that a long reply stays in the event limit", async () => {
  const run = host.run(await host.chat(), ["repeat", 70_000, textDelta("parts é ")]);
  assert.equal((await host.end(run)).kind, "run_end");
  const sha = (value: string) => createHash("sha256").update(value).digest("hex");
  assert.equal(sha(host.text(run)), sha("parts é ".repeat(70_000)));
  assert.ok(host.events(run).length < 100);
});

it("answers a heartbeat, the sign-in source and the account models", async () => {
  await host.wait(host.send({ kind: "heartbeat" }), "heartbeat");
  assert.deepEqual((await host.wait(host.send({ kind: "sign_in_state" }), "sign_in_state")).state, { source: "env" });
  assert.deepEqual((await host.wait(host.send({ kind: "model_list" }), "model_list")).models, [{ id: "grok-4.7", name: "Grok 4.7" }]);
});
