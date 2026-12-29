import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { utimesSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { workspaceClock } from "../../src/acp-workspace.js";
import { GROK_ERRORS } from "../../src/grok-errors.js";
import { GROK_GUARD_PATH } from "../../src/grok-contract.js";
import { grokGuardFiles, GROK_EVENT_HEADER, GROK_GUARD_HEADER } from "../../src/grok-guard.js";
import type { GrokFakeOptions, GrokFakeRecord, GrokFakeStep } from "../helpers/grok-fake-acp.js";
import { callsOf, ended, failedWith, grokRelay, hooks, idOf, next, read, relay, requestsOf, results, run, startsOf, textOf,
  toolRequest, toolResult, user, type GrokRelay } from "../helpers/grok-relay-fixture.js";

const WAIT_STEPS = 400;
/** Wait for a record of the program. The other side gives the signal, not a fixed delay. */
const until = async (records: () => Promise<readonly GrokFakeRecord[]>, ready: (all: readonly GrokFakeRecord[]) => boolean) => {
  for (let i = 0; i < WAIT_STEPS; i++) {
    if (ready(await records())) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail("The program did not give the signal");
};
const changeControl = async (f: GrokRelay, file: keyof ReturnType<typeof grokGuardFiles>): Promise<void> => {
  await chmod(grokGuardFiles(join(await f.chatDir(), "plugin"))[file], 0o600);
};
const exitsBeforeClose = async (f: GrokRelay, child: ChildProcess | undefined): Promise<void> => {
  assert.ok(child, "No program started");
  if (!ended(child)) await once(child, "exit", { signal: AbortSignal.timeout(4_000) });
  assert.ok(f.server.listening);
};
const startHookRan = (records: readonly GrokFakeRecord[]): boolean =>
  records.some(record => record.kind === "hook" && record["event"] === "SessionStart");
const releaseStartOnWait = (t: TestContext, f: GrokRelay, beforeProof?: () => Promise<void>) =>
  t.mock.method(workspaceClock, "wait", async () => {
    await beforeProof?.();
    await f.release("start");
    await until(f.records, startHookRan);
  }, { times: 1 });

it("waits for the late start proof and serves a full tool report that precedes the hook decision", async t => {
  const f = await relay(t, [[read]], { lateStartHook: true, full: true });
  const waiting = releaseStartOnWait(t, f);
  const first = await f.post(toolRequest);
  assert.deepEqual([first.status, first.stop, callsOf(first).map(call => call.name)], [200, "tool_use", ["Read"]]);
  const reply = await f.post({ ...toolRequest, messages: next([user("hello")], first, [toolResult(idOf(first))]) });
  assert.deepEqual([reply.status, textOf(reply), waiting.mock.callCount()], [200, "answer", 1]);
  const events = (await f.records()).flatMap(record => {
    if (record.kind === "report") return [record["status"]];
    if (record.kind === "hook") return [record["event"], ...(record["event"] === "PreToolUse" ? [record["denied"]] : [])];
    return record.kind === "request" && record["method"] === "session/prompt" ? ["prompt"] : [];
  });
  assert.deepEqual(events, ["SessionStart", "prompt", "pending", "in_progress", "PreToolUse", false, "completed"]);
});

it("ends the chat if a hook file changes while the relay waits for the start proof", async t => {
  const f = await relay(t, [[{ do: "say", text: "no" }]], { lateStartHook: true });
  const waiting = releaseStartOnWait(t, f, () => changeControl(f, "reply"));
  failedWith(await f.post(), "controls_unavailable");
  await exitsBeforeClose(f, f.programs[0]);
  const records = await f.records();
  assert.equal(waiting.mock.callCount(), 1);
  assert.ok(startHookRan(records));
  assert.equal(requestsOf(records, "session/prompt").length, 0);
});

it("goes on after a lookup of tools and after a tool of the program that the guard refused", async t => {
  const f = await relay(t, [[{ do: "lookup" }, { do: "lookup", end: "failed" },
    { do: "own", name: "read_file", input: { path: "a" } }, { do: "say", text: "done" }]]);
  const reply = await f.post(toolRequest);
  assert.deepEqual([reply.status, textOf(reply)], [200, "done"]);
  assert.deepEqual(hooks(await f.records()).map(record => [record["toolName"], record["denied"]]),
    [["GetDynamicTools", false], ["GetDynamicTools", false], ["read_file", true]]);
});

it("goes on if an own call fails before the guard can reply to its hook", { timeout: 12_000 }, async t => {
  const f = await relay(t, [[{ do: "own", name: "read_file", end: "failed", waitToReportFailure: true },
    { do: "say", text: "done" }]], { full: true });
  const posted = f.post(toolRequest);
  await until(f.records, rows => rows.some(row => row.kind === "report" && row["status"] === "in_progress"));
  const [secret] = await f.guardKeys();
  assert.ok(secret !== undefined);
  const arrived = once(f.server, "request", { signal: AbortSignal.timeout(5_000) });
  const upload = request({ host: "127.0.0.1", port: f.port, path: GROK_GUARD_PATH, method: "POST",
    headers: { [GROK_GUARD_HEADER]: secret, [GROK_EVENT_HEADER]: "PreToolUse" } });
  let replied = false;
  upload.on("response", () => { replied = true; });
  upload.on("error", () => {});
  t.after(() => { upload.destroy(); });
  upload.write("{");
  await arrived;
  await f.release("call");
  const reply = await posted;
  assert.deepEqual([reply.status, textOf(reply)], [200, "done"]);
  assert.equal(replied, false, "The hook must not get a reply before the prompt ends");
  assert.equal(f.logs.some(line => line.includes("grok_own_call_unmatched")), false);
});

it("ends the chat if an own call fails after it began and did not ask the guard", async t => {
  const f = await relay(t, [[{ do: "own", name: "read_file", end: "failed" }, { do: "say", text: "done" }]], { full: true });
  failedWith(await f.post(toolRequest), "builtin_tool_blocked");
});

it("gives the client no bridge call or result when the hook refuses an offered tool", async t => {
  const f = await relay(t, [[{ ...read, input: { path: "$file:fixture" } }, { do: "say", text: "done" }]]);
  const reply = await f.post(toolRequest);
  assert.deepEqual([reply.status, textOf(reply), callsOf(reply)], [200, "done", []]);
  const records = await f.records();
  assert.deepEqual(hooks(records).map(record => [String(record["toolName"]).endsWith("__Read"), record["denied"]]),
    [[true, true]]);
  assert.deepEqual(results(records), []);
});

it("does not use a permission from an earlier prompt for a later call", async t => {
  const f = await relay(t, [[{ do: "permit", tool: run.tool, input: run.input }, { do: "say", text: "one" }],
    [{ ...run, hook: false }, { do: "wait" }]]);
  const first = await f.post(toolRequest);
  assert.deepEqual([first.status, textOf(first), callsOf(first)], [200, "one", []]);
  const reply = await f.post({ ...toolRequest, messages: next([user("hello")], first, "again") });
  failedWith(reply, "controls_unavailable");
  assert.deepEqual(callsOf(reply), []);
  const records = await f.records();
  assert.deepEqual(hooks(records).map(record => [String(record["toolName"]).endsWith("__Bash"), record["denied"]]),
    [[true, false]]);
  assert.deepEqual([startsOf(records).length, requestsOf(records, "session/prompt").length], [1, 2]);
});

it("sends no next prompt after a control file changes in an idle chat", async t => {
  const f = await relay(t, [[{ do: "say", text: "one" }]]);
  const first = await f.post();
  assert.equal(first.status, 200);
  await changeControl(f, "reply");
  failedWith(await f.post({ messages: next([user("hello")], first, "again") }), "controls_unavailable");
  await exitsBeforeClose(f, f.programs[0]);
  assert.equal(requestsOf(await f.records(), "session/prompt").length, 1);
});

it("gives the client no tool call after a hook file changes between the hook decision and the call", async t => {
  const f = await relay(t, [[{ ...read, waitToCall: true }]]);
  const posted = f.post(toolRequest);
  await until(f.records, records => hooks(records).length === 1);
  assert.equal(hooks(await f.records())[0]?.["denied"], false);
  await changeControl(f, "hooks");
  await f.release("call");
  const reply = await posted;
  failedWith(reply, "controls_unavailable");
  assert.deepEqual(callsOf(reply), []);
  await exitsBeforeClose(f, f.programs[0]);
});

it("sends no tool result to the program after a control file changes while the call waits", async t => {
  const f = await relay(t, [[read]]);
  const first = await f.post(toolRequest);
  assert.deepEqual([first.status, first.stop, callsOf(first).length], [200, "tool_use", 1]);
  await changeControl(f, "curl");
  const reply = await f.post({ ...toolRequest, messages: next([user("hello")], first, [toolResult(idOf(first))]) });
  failedWith(reply, "controls_unavailable");
  await exitsBeforeClose(f, f.programs[0]);
  assert.deepEqual(results(await f.records()), []);
});

const unguarded: readonly (readonly [string, GrokFakeStep])[] = [
  ["with no record of the guard", { ...read, hook: false }],
  ["with another input than the guard saw", { ...read, sends: { path: "b" } }],
];
for (const [label, step] of unguarded) {
  it(`never gives the client a call ${label} and stops the process before relay shutdown`, { timeout: 12_000 }, async t => {
    const f = await relay(t, [[step, { do: "wait" }]]);
    const reply = await f.post(toolRequest);
    failedWith(reply, "controls_unavailable");
    assert.deepEqual(callsOf(reply), []);
    await exitsBeforeClose(f, f.programs[0]);
  });
}

for (const end of ["completed", "unfinished"] as const) {
  it(`ends the chat for a tool of the program with the end state ${end}`, async t => {
    const f = await relay(t, [[{ do: "own", name: "run_terminal_command", input: { command: "true" }, end }, { do: "say", text: "done" }]]);
    failedWith(await f.post(toolRequest), "builtin_tool_blocked");
  });
}

it("starts no new chat after a tool search if a tool of the program has no end report", async t => {
  const own = { do: "own", name: "run_terminal_command", input: { command: "true" }, end: "unfinished" } as const;
  const f = await relay(t, [[own, { do: "call", tool: "ToolSearch", input: { query: "select:Grep" } }]]);
  const input_schema = { type: "object" };
  const request = { tools: [{ name: "Read", input_schema }, { name: "ToolSearch", input_schema }, { name: "Grep", input_schema, defer_loading: true }] };
  const first = await f.post(request);
  assert.deepEqual([first.status, callsOf(first).map(({ name }) => name)], [200, ["ToolSearch"]]);
  const found = toolResult(idOf(first), [{ type: "tool_reference", tool_name: "Grep" }]);
  failedWith(await f.post({ ...request, messages: next([user("hello")], first, [found]) }), "builtin_tool_blocked");
  assert.equal(startsOf(await f.records()).length, 1);
});

it("ends the stream with an error if the last report names an own tool instead of a lookup", async t => {
  const f = await relay(t, [[{ do: "say", text: "first" }, { do: "lookup", endTitle: "read_file" }, { do: "say", text: "last" }]]);
  const response = await f.fetch("/v1/messages", { method: "POST",
    body: JSON.stringify({ model: "grok:grok", stream: true, max_tokens: 64, messages: [user("hello")] }) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
  const wire = await response.text();
  assert.ok(wire.includes('"text":"first"') && wire.includes("event: error"), "The stream must start and then fail");
  assert.ok(wire.includes(GROK_ERRORS.builtin_tool_blocked.text), "The error must name the tool restriction");
  assert.ok(!wire.includes('"text":"last"') && !wire.includes("event: message_stop"), "No more text or success after a stop");
  assert.deepEqual(hooks(await f.records()).map(record => record["denied"]), [false]);
});

it("gives the blocked-message text for a prompt that the program cancels by itself", async t => {
  const f = await relay(t, [[{ do: "stop", reason: "cancelled" }]]);
  const reply = await f.post();
  failedWith(reply, "prompt_blocked");
  assert.deepEqual(reply.content, []);
});

it("sends no prompt with no start proof or no tool list that passes", async t => {
  let time = 0;
  t.mock.method(workspaceClock, "now", () => time);
  t.mock.method(workspaceClock, "wait", async (ms: number) => { time += ms; });
  const cases: readonly (readonly [GrokFakeOptions, "hooks_unconfirmed" | "tool_list_unknown"])[] = [
    [{ noStartHook: true }, "hooks_unconfirmed"],
    [{ tools: null }, "tool_list_unknown"],
    [{ listBeforeSession: true }, "tool_list_unknown"],
    [{ tools: ["read_file", "new_tool"] }, "tool_list_unknown"],
    [{ tools: ["read_file", "web_search"] }, "tool_list_unknown"],
  ];
  await Promise.all(cases.map(async ([fake, code]) => {
    const f = await relay(t, [[{ do: "say", text: "no" }]], fake);
    failedWith(await f.post(toolRequest), code);
    assert.equal(requestsOf(await f.records(), "session/prompt").length, 0, JSON.stringify(fake));
  }));
});

it("ends a running chat for a later tool list with an unknown name", async t => {
  const f = await relay(t, [[{ do: "list", tools: ["read_file", "new_tool"] }, { do: "say", text: "no" }]]);
  failedWith(await f.post(), "tool_list_changed");
});

it("does not start a program that changed after its check, and checks again for the next request", async t => {
  let touched = 0;
  const f = await grokRelay(t, { fake: { turns: [[{ do: "say", text: "one" }]] }, onSpawn: (file, args) => {
    if (args[0] !== "--version" || touched++ > 0) return;
    utimesSync(file, new Date(1_000), new Date(1_000));
  } });
  failedWith(await f.post(), "program_changed");
  assert.equal(startsOf(await f.records()).length, 0);
  const second = await f.post();
  assert.deepEqual([second.status, textOf(second)], [200, "one"]);
});

it("stops the process when the client leaves, and starts a new chat for the next message", { timeout: 12_000 }, async t => {
  const f = await relay(t, [[{ do: "wait" }]]);
  const abort = new AbortController();
  const left = f.post({}, { signal: abort.signal }).then(() => "answered", () => "left");
  await until(f.records, records => requestsOf(records, "session/prompt").length === 1);
  abort.abort();
  assert.equal(await left, "left");
  await until(f.records, records => records.some(record => record.kind === "cancel"));
  await exitsBeforeClose(f, f.programs[0]);
  const second = f.post({ messages: [user("hello"), user("again")] }).then(() => "answered", () => "left");
  await until(f.records, records => startsOf(records).length === 2 && requestsOf(records, "session/prompt").length === 2);
  await f.close();
  await second;
});
