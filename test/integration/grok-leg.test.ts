import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { utimesSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { workspaceClock } from "../../src/acp-workspace.js";
import { GROK_ERRORS } from "../../src/grok-errors.js";
import { grokGuardFiles } from "../../src/grok-guard.js";
import { err } from "../../src/result.js";
import { withChangedInput } from "../fixtures/changed-input.js";
import type { GrokFakeOptions, GrokFakeRecord, GrokFakeStep } from "../helpers/grok-fake-acp.js";
import { callsOf, ended, grokRelay, requestsOf, startsOf, textOf, toolRequest, toolResult, user,
  type Reply } from "../helpers/grok-relay-fixture.js";
import { startFakeUpstream, startSubswitch } from "./fake-upstreams.js";

it("PROVIDER-ISOLATION: a grok: turn goes only to the Grok route and reaches no other provider", async t => {
  const upstream = await startFakeUpstream((_req, res) => res.writeHead(200).end("fixture"));
  t.after(upstream.close);
  let prepared = 0;
  const proxy = await startSubswitch({ anthropic: { baseUrl: upstream.url }, providers: { grok: {} } },
    { providerDeps: { grok: { prepare: async () => { prepared++; return err("binary_missing" as const); } } } });
  t.after(proxy.close);

  const reply = await fetch(`${proxy.url}/v1/messages`, {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer FAKE-CLIENT-SIGN-IN" },
    body: JSON.stringify({ model: "grok:grok", max_tokens: 16,
      messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "private", signature: "fixture" }] },
        { role: "user", content: "private" }] }),
    signal: AbortSignal.timeout(5_000),
  });

  assert.equal(reply.status, 503);
  assert.deepEqual(await reply.json(), { type: "error", error: { type: "api_error", message: GROK_ERRORS.binary_missing.text } });
  assert.equal(prepared, 1);
  assert.equal(upstream.requests.length, 0);
});

const WAIT_STEPS = 400;
/** Wait for a record of the program. The other side gives the signal, not a fixed delay. */
const until = async (records: () => Promise<readonly GrokFakeRecord[]>, ready: (all: readonly GrokFakeRecord[]) => boolean) => {
  for (let i = 0; i < WAIT_STEPS; i++) {
    if (ready(await records())) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail("The program did not give the signal");
};
type Relay = Awaited<ReturnType<typeof grokRelay>>;
const relay = (t: TestContext, turns: readonly (readonly GrokFakeStep[])[], fake: GrokFakeOptions = {}) =>
  grokRelay(t, { fake: { turns, ...fake } });
const changeControl = async (f: Relay, file: keyof ReturnType<typeof grokGuardFiles>): Promise<void> => {
  await chmod(grokGuardFiles(join(await f.chatDir(), "plugin"))[file], 0o600);
};
const exitsBeforeClose = async (f: Relay, child: ChildProcess | undefined): Promise<void> => {
  assert.ok(child, "No program started");
  if (!ended(child)) await once(child, "exit", { signal: AbortSignal.timeout(4_000) });
  assert.ok(f.server.listening);
};
const startHookRan = (records: readonly GrokFakeRecord[]): boolean =>
  records.some(record => record.kind === "hook" && record["event"] === "SessionStart");
const releaseStartOnWait = (t: TestContext, f: Relay, beforeProof?: () => Promise<void>) =>
  t.mock.method(workspaceClock, "wait", async () => {
    await beforeProof?.();
    await f.release("start");
    await until(f.records, startHookRan);
  }, { times: 1 });
/** The history of the client after a reply, and then its next message. */
const next = (history: readonly object[], reply: Reply, content: string | readonly object[]): object[] =>
  [...history, { role: "assistant", content: reply.content }, user(content)];
const idOf = (reply: Reply): string => callsOf(reply)[0]?.id ?? "";
const failedWith = (reply: Reply, code: keyof typeof GROK_ERRORS): void => {
  assert.deepEqual([reply.status, reply.error, reply.retry], [GROK_ERRORS[code].status, GROK_ERRORS[code].text, "false"]);
};
const results = (records: readonly GrokFakeRecord[]) => records.filter(record => record.kind === "result");
const hooks = (records: readonly GrokFakeRecord[]) =>
  records.filter(record => record.kind === "hook" && record["event"] === "PreToolUse");
const read = { do: "call", tool: "Read", input: { path: "a" } } as const;
const run = { do: "call", tool: "Bash", input: { command: "b" } } as const;

it("runs the program and the session in the private folder, never in the folder of the project", async t => {
  const f = await relay(t, [[{ do: "say", text: "one" }]]);
  const reply = await f.post(toolRequest);
  assert.deepEqual([reply.status, textOf(reply)], [200, "one"]);
  const records = await f.records();
  const [start] = startsOf(records), [session] = requestsOf(records, "session/new");
  const cwd = (session?.["params"] as { cwd: string }).cwd;
  assert.ok(cwd.startsWith(join(f.state, "grok", String(f.port), "/")) && cwd.endsWith("/work"), cwd);
  assert.equal(start?.["cwd"], cwd);
  assert.equal((start?.["args"] as string[])[0], "--disable-web-search");
});

it("continues the same process and prompt after a tool result, also when the client changed the input", async t => {
  const f = await relay(t, [[read, { do: "say", text: " after" }]]);
  const first = await f.post(toolRequest);
  const [call] = callsOf(first);
  assert.deepEqual([first.stop, call?.name, call?.input], ["tool_use", "Read", { path: "a" }]);
  const history = next([user("hello")], first, [toolResult(idOf(first))]);
  const second = await f.post({ ...toolRequest, messages: withChangedInput(history) });
  assert.deepEqual([second.status, textOf(second)], [200, "answer after"]);
  const records = await f.records();
  assert.deepEqual([startsOf(records).length, requestsOf(records, "session/prompt").length, results(records).length], [1, 1, 1]);
  assert.deepEqual(hooks(records).map(record => record["denied"]), [false]);
});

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

it("uses the same process for a second user turn", async t => {
  const f = await relay(t, [[{ do: "say", text: "one" }], [{ do: "say", text: "two" }]]);
  const first = await f.post();
  const second = await f.post({ messages: next([user("hello")], first, "again") });
  assert.equal(textOf(second), "two");
  const records = await f.records();
  assert.deepEqual([startsOf(records).length, requestsOf(records, "session/prompt").length], [1, 2]);
});

it("gives two calls of one window to the client together, and separate calls one after the other", async t => {
  const together = await relay(t, [[{ do: "calls", calls: [read, run] }]]);
  assert.deepEqual(callsOf(await together.post(toolRequest)).map(call => call.name), ["Read", "Bash"]);

  const apart = await relay(t, [[read, run]]);
  const first = await apart.post(toolRequest);
  assert.deepEqual(callsOf(first).map(call => call.name), ["Read"]);
  const second = await apart.post({ ...toolRequest, messages: next([user("hello")], first, [toolResult(idOf(first))]) });
  assert.deepEqual(callsOf(second).map(call => call.name), ["Bash"]);
});

it("goes on after a lookup of tools and after a tool of the program that the guard refused", async t => {
  const f = await relay(t, [[{ do: "lookup" }, { do: "lookup", end: "failed" },
    { do: "own", name: "read_file", input: { path: "a" } }, { do: "say", text: "done" }]]);
  const reply = await f.post(toolRequest);
  assert.deepEqual([reply.status, textOf(reply)], [200, "done"]);
  assert.deepEqual(hooks(await f.records()).map(record => [record["toolName"], record["denied"]]),
    [["GetDynamicTools", false], ["GetDynamicTools", false], ["read_file", true]]);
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

it("serves the selected model when the program confirms it in the reply metadata", async t => {
  const f = await relay(t, [[{ do: "say", text: "Selected model reply" }]], { confirmModel: true });
  const reply = await f.post({}, { id: "grok:grok-4.6" });
  assert.deepEqual([reply.status, textOf(reply)], [200, "Selected model reply"]);
});

it("sends no prompt for a model that the program does not confirm, and names the other listed models", async t => {
  const f = await relay(t, [[{ do: "say", text: "no" }]]);
  const reply = await f.post({}, { id: "grok:grok-4.6" });
  assert.deepEqual([reply.status, reply.error], [409,
    "Grok did not confirm the model grok-4.6 for this chat. Listed models: grok:grok-4.7."]);
  const records = await f.records();
  assert.equal(requestsOf(records, "session/prompt").length, 0);
  assert.deepEqual(requestsOf(records, "session/set_model").map(record => (record["params"] as { modelId: string }).modelId),
    ["grok-4.6"]);
});

it("sends no prompt with no start proof or no tool list that passes", async t => {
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

it("answers a compaction after an idle chat and in place of a held tool result", async t => {
  const f = await relay(t, [[{ do: "say", text: "one" }]]);
  await f.post();
  const summary = await f.post({ messages: [user("Summary of the chat so far. Go on.")] });
  assert.equal(textOf(summary), "one");
  assert.equal(startsOf(await f.records()).length, 2);

  const held = await relay(t, [[read]]);
  await held.post(toolRequest);
  // After a compaction the client has only the summary, so the held call gets no result.
  const compact = await held.post({ ...toolRequest, messages: [user("Summary of the chat so far. Go on.")] });
  assert.deepEqual([compact.status, callsOf(compact).length], [200, 1]);
  assert.equal(startsOf(await held.records()).length, 2);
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

it("refuses the ninth chat and lets the eight others continue", async t => {
  const f = await relay(t, [[read, { do: "say", text: " done" }]]);
  const chats = Array.from({ length: 8 }, (_, index) => [user(`chat ${index}`)]);
  const first = await Promise.all(chats.map(messages => f.post({ ...toolRequest, messages })));
  assert.deepEqual(first.map(reply => reply.stop), Array<string>(8).fill("tool_use"));
  failedWith(await f.post({ ...toolRequest, messages: [user("chat 9")] }), "busy");
  const second = await Promise.all(chats.map((messages, index) => {
    const reply = first[index] as Reply;
    return f.post({ ...toolRequest, messages: next(messages, reply, [toolResult(idOf(reply))]) });
  }));
  assert.deepEqual(second.map(textOf), Array<string>(8).fill("answer done"));
  assert.equal(startsOf(await f.records()).length, 8);
});

const refusedResults: readonly (readonly [string, string | readonly object[], keyof typeof GROK_ERRORS])[] = [
  ["a result over 1 MiB", "x".repeat(1024 * 1024 + 1), "tool_result_too_large"],
  ["an image in a result", [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } }], "image_unsupported"],
  ["a document in a result", [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: "AA==" } }],
    "document_unsupported"],
];
for (const [label, content, code] of refusedResults) {
  it(`refuses ${label} with its own text and sends nothing of it to the program`, async t => {
    const f = await relay(t, [[read]]);
    const first = await f.post(toolRequest);
    const reply = await f.post({ ...toolRequest, messages: next([user("hello")], first, [toolResult(idOf(first), content)]) });
    assert.deepEqual([reply.status, reply.error], [GROK_ERRORS[code].status, GROK_ERRORS[code].text]);
    await f.close();
    assert.equal(results(await f.records()).filter(record => (record["result"] as { isError?: boolean }).isError !== true).length, 0);
  });
}
