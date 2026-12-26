import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { withChangedInput } from "../fixtures/changed-input.js";
import { CLIENT_TOOLS, FOUND_TOOLS, searchResult } from "../fixtures/tool-search.js";
import { agyRelayFixture, agyRequest } from "../helpers/agy-relay-fixture.js";

const tools = [{ name: "Read", input_schema: { type: "object" } }];
const opening = { ...agyRequest("read", false), tools };
const resultOf = (id: string) => ({ type: "tool_result", tool_use_id: id, content: "fixture" });
const hookEntry = realpathSync(fileURLToPath(new URL("../../dist/agy-deny-hook.js", import.meta.url)));

it("PROVIDER-ISOLATION: keeps client headers and private blocks out of a real relay prompt", async (t) => {
  const prompts: unknown[] = [];
  const relay = await agyRelayFixture(t, { observePrompt: prompt => prompts.push(prompt), prompts: [[{ kind: "text", deltas: ["answer"] }]] });
  const response = await fetch(`http://127.0.0.1:${relay.port}/v1/messages`, {
    method: "POST", signal: AbortSignal.timeout(3000), headers: { authorization: "FAKE-AGY", "anthropic-beta": "FAKE-AGY" },
    body: JSON.stringify({ ...opening, messages: [
      { role: "user", content: "first" },
      { role: "assistant", content: [{ type: "thinking", thinking: "FAKE-AGY" },
        { type: "redacted_thinking", data: "FAKE-AGY" }, { type: "text", text: "visible" }] },
      ...opening.messages,
    ] }),
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /"id":"msg_agy_/);
  assert.deepEqual(prompts, [[{ type: "text", text: [
    "The following JSON lines contain the conversation history in order.",
    '{"role":"user","type":"text","text":"first"}',
    '{"role":"assistant","type":"text","text":"visible"}',
    '{"role":"user","type":"text","text":"read"}',
  ].join("\n") }]]);
});

it("answers two held POSTs on one new reply and refuses concurrent retries", async (t) => {
  let prompts = 0;
  const relay = await agyRelayFixture(t, { observePrompt: () => { prompts++; }, prompts: [[
    { kind: "mcp", tools: ["Read", "Read"], duplicate: "after", keepSession: true },
    { kind: "text", deltas: ["continued"] },
  ]] });
  const reply = await relay.post(opening);
  assert.equal(reply.status, 200);
  const assistant = await reply.json() as { content: { id: string; type: string }[] };
  assert.deepEqual(assistant.content.map(item => item.type), ["tool_use", "tool_use"]);
  const ids = assistant.content.map(({ id }) => id);
  assert.equal(new Set(ids).size, 2);
  const retry = await relay.post(opening);
  assert.equal(retry.status, 429);
  assert.match(await retry.text(), /already has a request in progress/);
  const continuation = { ...opening, stream: true, messages: [...opening.messages, assistant, { role: "user", content: ids.map(resultOf) }] };
  const replies = await Promise.all([relay.post(continuation), relay.post(continuation)]);
  const success = replies.find(r => r.status === 200);
  const refused = replies.find(r => r.status === 429);
  assert.ok(success && refused);
  const wire = await success.text();
  assert.match(wire, /"text":"continued"/);
  assert.match(wire, /event: message_stop/);
  assert.doesNotMatch(wire, /tool_use/);
  assert.match(await refused.text(), /already has a request in progress/);
  const consumed = await relay.post(continuation);
  assert.equal(consumed.status, 409);
  assert.match(await consumed.text(), /can not use this tool result/);
  assert.equal((await relay.trace()).match(/"kind":"mcp_result","isError":false/g)?.length, 2);
  assert.equal(prompts, 1);
  assert.equal(relay.starts, 1);
});

for (const form of ["direct", "wrapper"] as const) it(`completes a tool round trip through the real hook in the ${form} form`, async (t) => {
  const relay = await agyRelayFixture(t, { hookEntry, prompts: [[
    { kind: "mcp", tools: ["Read", "Read"], form, keepSession: true }, { kind: "text", deltas: ["continued"] },
  ]] });
  const reply = await relay.post(opening);
  assert.equal(reply.status, 200);
  const assistant = await reply.json() as { content: { id: string; type: string }[] };
  assert.deepEqual(assistant.content.map(({ type }) => type), ["tool_use", "tool_use"]);
  const next = await relay.post({ ...opening, messages: [...opening.messages, assistant,
    { role: "user", content: assistant.content.map(({ id }) => resultOf(id)) }] });
  assert.equal(next.status, 200);
  assert.match(await next.text(), /"text":"continued"/);
});

for (const [outcome, refusal] of [["obey", true], ["obey", false], ["ignore", false], ["unloaded", false]] as const) {
  it(`rejects a built-in with hook outcome ${outcome} and refusal update ${refusal}`, async t => {
    const relay = await agyRelayFixture(t, { hookEntry, prompts: [[
      { kind: "built-in", id: "FAKE-AGY", tool: "search_web", outcome, refusal },
    ]] });
    const response = await relay.post(opening);
    assert.equal(response.status, 409);
    assert.equal(response.headers.get("x-should-retry"), "false");
    const body = await response.text();
    assert.match(body, /Subswitch stopped the turn/);
    assert.doesNotMatch(body, /FAKE-AGY|search_web/);
    await relay.shutdown();
    const events = relay.events.filter(event => event === "agy_refused_by_agy" || event === "agy_prevention_unknown");
    // The stop comes at the first report, before agy can report the refusal.
    assert.deepEqual(events, ["agy_prevention_unknown"]);
  });
}

it("does not report success after it rejects a permission request", async t => {
  const relay = await agyRelayFixture(t, { prompts: [[{ kind: "request", method: "session/request_permission", params: {
    toolCall: { toolCallId: "fixture", name: "run_command" }, options: [{ kind: "reject_once", optionId: "no" }],
  } }]] });
  const response = await relay.post(opening);
  assert.equal(response.status, 409);
  assert.match(await response.text(), /Subswitch stopped the turn/);
  await relay.shutdown();
  assert.ok(relay.events.includes("agy_prevention_unknown"));
});

it("continues after a tool search in a new session, where the real hook accepts the found tool", async (t) => {
  const prompts: string[] = [];
  const call = (tool: string) => [[{ kind: "mcp" as const, tools: [tool], keepSession: true }, { kind: "text" as const, deltas: ["continued"] }]];
  const scenario = { hookEntry, prompts: call("ToolSearch"), observePrompt: (prompt: unknown) => {
    prompts.push(JSON.stringify(prompt));
    if (prompts.length === 2) scenario.prompts = call("WebFetch");
  } };
  const relay = await agyRelayFixture(t, scenario);
  type Reply = { content: { id: string; type: string; name: string }[] };
  const first = { ...opening, tools: CLIENT_TOOLS };
  const search = await (await relay.post(first)).json() as Reply;
  assert.deepEqual(search.content.map(({ name }) => name), ["ToolSearch"]);
  const found = { ...first, tools: FOUND_TOOLS, messages: [...first.messages, search,
    { role: "user", content: [searchResult(search.content[0]?.id ?? "", "WebFetch")] }] };
  const fetch = await (await relay.post(found)).json() as Reply;
  assert.deepEqual(fetch.content.map(({ name }) => name), ["WebFetch"]);
  const last = await relay.post({ ...found, messages: [...found.messages, fetch, { role: "user", content: [resultOf(fetch.content[0]?.id ?? "")] }] });
  assert.equal(last.status, 200);
  assert.match(await last.text(), /"text":"continued"/);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1] ?? "", /Tool found: WebFetch/);
  assert.equal(relay.starts, 2);
  assert.equal((await relay.trace()).match(/"kind":"mcp_result","isError":false/g)?.length, 1);
});

it("continues a waiting chat when the history has a changed tool input for the same call ID", async (t) => {
  const relay = await agyRelayFixture(t, { prompts: [[
    { kind: "mcp", tools: ["Read"], keepSession: true }, { kind: "text", deltas: ["continued"] },
  ]] });
  const assistant = await (await relay.post(opening)).json() as { role: string; content: { id: string }[] };
  const results = { role: "user", content: assistant.content.map(({ id }) => resultOf(id)) };
  const next = await relay.post({ ...opening, messages: withChangedInput([...opening.messages, assistant, results]) });
  assert.equal(next.status, 200, await next.clone().text());
  assert.match(await next.text(), /"text":"continued"/);
  assert.equal(relay.starts, 1);
});
