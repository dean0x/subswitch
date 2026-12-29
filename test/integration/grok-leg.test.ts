import assert from "node:assert/strict";
import { join } from "node:path";
import { it } from "node:test";
import { GROK_ERRORS } from "../../src/grok-errors.js";
import { err } from "../../src/result.js";
import { withChangedInput } from "../fixtures/changed-input.js";
import { callsOf, failedWith, grokRelay, hooks, idOf, next, read, relay, requestsOf, results, run, startsOf, textOf, toolRequest,
  toolResult, user, type GrokRelay, type Reply } from "../helpers/grok-relay-fixture.js";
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

for (const [label, options] of [
    ["accepts the model request with no name", {}], ["names it in the reply metadata", { confirmModel: true }],
] as const) {
  it(`serves a model that is not the current one when the program ${label}`, async t => {
    const f = await relay(t, [[{ do: "say", text: "Selected model reply" }]], options);
    const reply = await f.post({}, { id: "grok:grok-4.6" });
    assert.deepEqual([reply.status, textOf(reply)], [200, "Selected model reply"]);
  });
}

it("sends no prompt for a model that the program refuses, and names the other listed models", async t => {
  const f = await relay(t, [[{ do: "say", text: "no" }]], { modelError: -32_602 });
  const reply = await f.post({}, { id: "grok:grok-4.6" });
  assert.deepEqual([reply.status, reply.error], [409,
    "Grok did not confirm the model grok-4.6 for this chat. Listed models: grok:grok-4.7."]);
  const records = await f.records();
  assert.equal(requestsOf(records, "session/prompt").length, 0);
  assert.deepEqual(requestsOf(records, "session/set_model").map(record => (record["params"] as { modelId: string }).modelId),
    ["grok-4.6"]);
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

const onePlace = { fake: { turns: [[read, { do: "say", text: " done" }]] }, settings: { maxActivePrompts: 1, maxLiveProcesses: 1 } } as const;
const counts = async (f: GrokRelay) => {
  const records = await f.records();
  return [startsOf(records).length, requestsOf(records, "session/prompt").length, results(records).length];
};

it("starts nothing for a refused chat, and the same request works one time when a place is free", async t => {
  const f = await grokRelay(t, onePlace);
  const first = await f.post(toolRequest);
  const second = { ...toolRequest, messages: [user("second chat")] };
  for (let i = 0; i < 2; i++) failedWith(await f.post(second), "process_cap");
  assert.deepEqual(await counts(f), [1, 1, 0]);
  assert.equal(textOf(await f.post({ ...toolRequest, messages: next([user("hello")], first, [toolResult(idOf(first))]) })), "answer done");
  assert.deepEqual(await counts(f), [1, 1, 1]);
  const retry = await f.post(second);
  assert.deepEqual([retry.status, callsOf(retry).length], [200, 1]);
  assert.deepEqual(await counts(f), [2, 2, 1]);
});

it("keeps the tool result of a refused return, and the same request uses it one time", async t => {
  const f = await grokRelay(t, onePlace);
  const first = await f.post(toolRequest);
  f.advance(120_000);
  const other = await f.post({ ...toolRequest, messages: [user("other chat")] });
  const back = { ...toolRequest, messages: next([user("hello")], first, [toolResult(idOf(first))]) };
  for (let i = 0; i < 2; i++) failedWith(await f.post(back), "process_cap");
  assert.deepEqual(await counts(f), [2, 2, 0]);
  await f.post({ ...toolRequest, messages: next([user("other chat")], other, [toolResult(idOf(other))]) });
  assert.equal((await f.post(back)).status, 200);
  assert.deepEqual(await counts(f), [3, 3, 1]);
  const prompt = JSON.stringify(requestsOf(await f.records(), "session/prompt").at(-1));
  assert.equal(prompt.split("tool_result").length - 1, 1);
  // The result is used, so a copy of the request can not run it again.
  assert.notEqual((await f.post(back)).status, 200);
  assert.deepEqual(await counts(f), [3, 3, 1]);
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
