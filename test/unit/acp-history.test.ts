import assert from "node:assert/strict";
import { it } from "node:test";
import {
  extendAcpHistory, hashAcpHistory, parseAcpRequest, readAcpEnvelope, readAcpHistory, renderAcpHistory,
  renderHistoryLines, splitAcpRequest, systemDigest, toolDigest,
} from "../../src/acp-history.js";
import type { AnthropicMessage } from "../../src/anthropic-wire-types.js";
import { err, ok } from "../../src/result.js";

const model = "sample-model";
const system = "Alpha\nβ";
const tools = [
  { name: "lookup", description: "Find a value", input_schema: { properties: { z: { type: "string" }, a: { type: "integer" } }, type: "object" } },
  { name: "other" },
];
const messages: AnthropicMessage[] = [
  { role: "user", content: "héllo" },
  { role: "assistant", content: [
    { type: "thinking", thinking: "ignore" },
    { type: "tool_use", id: "toolu_sample_1", name: "lookup", input: { z: [2, 1], a: { y: true, x: null } } },
  ] },
  { role: "user", content: [
    { type: "tool_result", tool_use_id: "toolu_sample_1", content: [{ type: "tool_reference", tool_name: "other" }] },
    { type: "text", text: "done\nnext" },
  ] },
];
const body = { model, messages, system, tools, max_tokens: 12 };

// Capture from the base commit. Do not calculate these digests in the test.
const systemHex = "fb458de25cb2eff6fc508b2964d4fdec597354ae72f61b959ac00d6f9dd13c73";
const toolHex = "97b0f9ab8ccd3961f453494660ba8efba6fcd4c7b4e86c6a60b2c23807080c5f";
const historyHex = "2e9c1c2ea96d19671967f978f1c6b746f6932abb88ec4c1d26021056aaabe992";
const jsonLines = [
  "The following JSON lines contain the conversation history in order.",
  String.raw`{"role":"system","type":"text","text":"Alpha\nβ"}`,
  '{"role":"user","type":"text","text":"héllo"}',
];

it("keeps the base system and tool digests and uses tool list order", () => {
  assert.equal(systemDigest(system), systemHex);
  assert.deepEqual(toolDigest(tools), ok(toolHex));
  assert.deepEqual(toolDigest([...tools].reverse()), ok("c2aa283161b4f214eda4ba3766924381bd32599790d089968163249f93d4abff"));
});

it("keeps the base history digest, including the empty key for extension", () => {
  const history = readAcpHistory(messages);
  assert.ok(history.ok);
  assert.deepEqual(hashAcpHistory(model, history.value), ok(historyHex));
  const empty = hashAcpHistory(model, []);
  assert.ok(empty.ok);
  assert.equal(empty.value, "8efd6552ecb486b5c32484ff3a43c4b70d0c597832ed5a1897873e5ece928161");
  assert.deepEqual(extendAcpHistory(empty.value, history.value), ok(historyHex));
});

const historyKey = (messages: readonly AnthropicMessage[]) => {
  const history = readAcpHistory(messages);
  assert.ok(history.ok);
  const key = hashAcpHistory(model, history.value);
  assert.ok(key.ok);
  return key.value;
};
const call = (id: string, name = "lookup", input: object = { key: "value" }) => ({ type: "tool_use", id, name, input });
const answer = (id: string, content: unknown = "done") => ({ type: "tool_result", tool_use_id: id, content });

it("keeps the history key when cache control moves or thinking goes away", () => {
  const cache_control = { type: "ephemeral" };
  const prior = [{ role: "user", content: [{ type: "text", text: "hi", cache_control }] },
    { role: "assistant", content: [{ type: "thinking", thinking: "hidden" }, { type: "redacted_thinking", data: "hidden" }, call("a")] },
    { role: "user", content: [answer("a", [{ type: "text", text: "done", cache_control }])] }];
  const current = [{ role: "user", content: "hi" }, { role: "assistant", content: [{ ...call("a"), cache_control }] },
    { role: "user", content: [answer("a", [{ type: "text", text: "done" }])] }];
  assert.equal(historyKey(prior), historyKey(current));
  assert.notEqual(historyKey(prior), historyKey(current.slice(0, -1)));
});

it("puts all text, each call field and each result in the history key", () => {
  const prefix = "a".repeat(16 * 1024);
  assert.notEqual(historyKey([{ role: "user", content: `${prefix}A` }]), historyKey([{ role: "user", content: `${prefix}B` }]));
  const round = (use = call("a"), result = answer("a")) =>
    historyKey([{ role: "assistant", content: [use] }, { role: "user", content: [result] }]);
  const base = round();
  for (const other of [round(call("b")), round(call("a", "other")), round(call("a", "lookup", { key: "changed" })),
    round(call("a"), answer("b")), round(call("a"), answer("a", "other"))]) assert.notEqual(other, base);
});

it("ignores the key order of tool input, but not its data or its array order", () => {
  const withInput = (input: object) => historyKey([{ role: "assistant", content: [call("a", "lookup", input)] }]);
  const base = withInput({ a: [1, 2], z: { a: 1, cache_control: "payload" } });
  assert.equal(base, withInput({ z: { cache_control: "payload", a: 1 }, a: [1, 2] }));
  assert.notEqual(base, withInput({ a: [2, 1], z: { a: 1, cache_control: "payload" } }));
  assert.notEqual(base, withInput({ a: [1, 2], z: { a: 1 } }));
});

it("gives no history key for a non-finite number", () => {
  const history = readAcpHistory([{ role: "assistant", content: [call("a", "lookup", { n: Infinity })] }]);
  assert.ok(history.ok);
  assert.deepEqual(hashAcpHistory(model, history.value), err("invalid_request"));
});

it("renders the base JSON line bytes and refuses one byte below their length", () => {
  const lines = [{ role: "system", type: "text", text: system }, { role: "user", type: "text", text: "héllo" }];
  const expected = jsonLines.join("\n");
  const bytes = Buffer.byteLength(expected);
  assert.equal(renderHistoryLines(lines, bytes), expected);
  assert.equal(renderHistoryLines(lines, bytes - 1), undefined);
});

it("keeps the base history text and renders tool references as text", () => {
  const history = readAcpHistory(messages);
  assert.ok(history.ok);
  assert.deepEqual(renderAcpHistory(system, history.value, 1024, new Set(["other"])), ok([
    ...jsonLines,
    '{"role":"assistant","type":"tool_use","id":"toolu_sample_1","name":"lookup","input":{"z":[2,1],"a":{"y":true,"x":null}}}',
    '{"role":"user","type":"tool_result","tool_use_id":"toolu_sample_1","is_error":false,"content":[{"type":"text","text":"Tool found: other"}]}',
    String.raw`{"role":"user","type":"text","text":"done\nnext"}`,
  ].join("\n")));
});

it("prepares the effective tools, including a deferred tool found in history", () => {
  const prepared = parseAcpRequest({ ...body, tools: [tools[0], { name: "other", defer_loading: true },
    { name: "hidden", defer_loading: true }, { name: "DeferredToolPlaceholder", defer_loading: true }],
    system: [{ type: "text", text: "Alpha" }, { type: "text", text: "β" }], stream: true });
  assert.ok(prepared.ok);
  assert.deepEqual(prepared.value, { messages, systemText: system, systemDigest: systemHex,
    tools: [{ name: "lookup", description: "Find a value", inputSchema: tools[0]?.input_schema }, { name: "other", inputSchema: {} }],
    toolDigest: "e3452cda036428b305fb2a3aec7e6bfc6140b5fbb60136980c6d832eff0c39ec", found: new Set(["other"]),
    listed: new Set(["lookup", "other", "hidden"]), wantStream: true, maxOutputTokens: 12 });
  const none = parseAcpRequest({ ...body, tool_choice: { type: "none" } });
  assert.ok(none.ok);
  assert.deepEqual(none.value.tools, []);
});

it("refuses unsupported requirements and invalid request data", () => {
  assert.deepEqual(parseAcpRequest({ ...body, stop_sequences: [], tool_choice: { type: "any" } }), err("stop_sequences_unsupported"));
  for (const type of ["tool", "any"]) {
    assert.deepEqual(parseAcpRequest({ ...body, tool_choice: { type } }), err("forced_tool_choice"));
  }
  for (const type of ["image", "document"]) {
    assert.deepEqual(parseAcpRequest({ ...body, messages: [{ role: "user", content: [{ type }] }] }), err(`${type}_unsupported`));
    assert.deepEqual(parseAcpRequest({ ...body, messages: [{ role: "user", content: [{ type: "tool_result", content: [{ type }] }] }] }),
      err(`${type}_unsupported`));
  }
  for (const patch of [{ messages: [] }, { tools: [tools[0], tools[0]] }, { tools: [{ name: "bad/name" }] },
    { system: [{ type: "image" }] }, { tool_choice: { type: "unknown" } },
    ...[undefined, 0, -1, 1.5, "64"].map((max_tokens) => ({ max_tokens }))]) {
    assert.deepEqual(parseAcpRequest({ ...body, ...patch }), err("invalid_request"));
  }
});

it("does not put a field that no route supports in the prepared request", () => {
  const ignored = { temperature: 0.2, top_p: 0.7, top_k: 10, thinking: { type: "enabled", budget_tokens: 16 } };
  assert.deepEqual(parseAcpRequest({ ...body, ...ignored }), parseAcpRequest(body));
});

it("limits the aggregate number of request items before schema validation", () => {
  const content = Array.from({ length: 8189 }, () => ({ type: "text", text: "" }));
  const atCap = { ...body, messages: [{ role: "user", content }] };
  assert.ok(readAcpEnvelope(atCap).ok);
  const flat = readAcpEnvelope({ ...atCap, system: [{ type: "text", text: "" }] });
  assert.ok(!flat.ok && flat.error === "invalid_request", "The extra system block exceeds the item cap");
  const nested = readAcpEnvelope({ ...atCap, messages: [{ role: "user", content: [{ type: "tool_result", content }] }] });
  assert.ok(!nested.ok && nested.error === "invalid_request", "The nested result blocks count toward the item cap");
});

it("uses the supplied ID prefix in the suffix after the last assistant message", () => {
  assert.deepEqual(splitAcpRequest(messages, "toolu_sample_"), {
    prefix: messages.slice(0, 2), suffix: messages.slice(2), resultIds: ["toolu_sample_1"], hasResults: true,
  });
  assert.deepEqual(splitAcpRequest(messages, "toolu_other_").resultIds, []);
});

it("refuses an unknown assistant history block", () => {
  const message = { role: "assistant", content: [{ type: "server_tool_use", id: "a", name: "lookup", input: {} }] };
  assert.deepEqual(readAcpHistory([message]), err("invalid_request"));
});

it("refuses an unknown block in a tool result", () => {
  const message = { role: "user", content: [answer("a", [{ type: "other_block" }])] };
  assert.deepEqual(readAcpHistory([message]), err("invalid_request"));
});

it("refuses unsupported history roles and at-cap tool results", () => {
  const result = { type: "tool_result", tool_use_id: "toolu_sample_1", is_error: false, content: "" };
  assert.deepEqual(readAcpHistory([{ role: "system", content: [result] }]), err("invalid_request"));
  const bytes = 1_048_576 - Buffer.byteLength(JSON.stringify(result));
  const history = (size: number) => [{ role: "user", content: [{ ...result, content: "a".repeat(size) }] }];
  assert.ok(readAcpHistory(history(bytes - 1)).ok);
  const atCap = readAcpHistory(history(bytes));
  assert.ok(!atCap.ok && atCap.error === "tool_result_too_large", "The result at the byte cap is too large");
});

it("refuses opaque tool data beyond the JSON depth cap", () => {
  let input: Record<string, unknown> = {};
  for (let depth = 0; depth < 128; depth++) input = { nested: input };
  assert.deepEqual(toolDigest([{ name: "lookup", input_schema: input }]), err("input_over_cap"));
  const history = [{ role: "assistant", blocks: [{ type: "tool_use", id: "toolu_sample_1", name: "lookup", input }] }] as const;
  assert.deepEqual(hashAcpHistory(model, history), err("invalid_request"));
});
