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

// Fixed values. Do not calculate these digests in the test. The history key omits tool input.
const systemHex = "fb458de25cb2eff6fc508b2964d4fdec597354ae72f61b959ac00d6f9dd13c73";
const toolHex = "97b0f9ab8ccd3961f453494660ba8efba6fcd4c7b4e86c6a60b2c23807080c5f";
const historyHex = "929ea92e9253dce219be601912e520c5034362598a872375b6f981a7bd54b965";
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
    { system: [{ type: "image" }] }, { max_tokens: 0 }]) {
    assert.deepEqual(parseAcpRequest({ ...body, ...patch }), err("invalid_request"));
  }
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

const keyOf = (history: readonly AnthropicMessage[], route = model) => {
  const read = readAcpHistory(history);
  assert.ok(read.ok);
  const key = hashAcpHistory(route, read.value);
  assert.ok(key.ok);
  return key.value;
};
const text = (value: string) => ({ type: "text", text: value });
const call = (id: string, name = "lookup") => ({ type: "tool_use", id, name, input: { key: "value" } });
const answer = (id: string, content = "done", is_error = false) => ({ type: "tool_result", tool_use_id: id, content, is_error });
const turns = (reply: object[], result: object[]): AnthropicMessage[] => [
  { role: "user", content: "hi" }, { role: "assistant", content: reply as never }, { role: "user", content: result as never },
];

it("gives one history key if cache marks move or thinking blocks go away", () => {
  const cache_control = { type: "ephemeral" };
  const prior = turns([
    { type: "thinking", thinking: "hidden", signature: "fixture" }, { type: "redacted_thinking", data: "fixture" },
    text("reply"), call("a"),
  ], [{ ...answer("a"), content: [{ ...text("done"), cache_control }] }]);
  const current = turns([{ ...text("reply"), cache_control }, { ...call("a"), cache_control }],
    [{ ...answer("a"), content: [text("done")], cache_control }]);
  assert.equal(keyOf(prior), keyOf(current));
});

it("gives a different history key for another model, text, tool call or result", () => {
  const base = turns([text("reply"), call("a")], [answer("a")]);
  const others = [
    turns([text("other reply"), call("a")], [answer("a")]),
    turns([text("a".repeat(16 * 1024) + "A"), call("a")], [answer("a")]),
    turns([text("a".repeat(16 * 1024) + "B"), call("a")], [answer("a")]),
    turns([text("reply"), call("b")], [answer("a")]),
    turns([text("reply"), call("a", "other")], [answer("a")]),
    turns([text("reply"), call("a")], [answer("b")]),
    turns([text("reply"), call("a")], [answer("a", "other")]),
    turns([text("reply"), call("a")], [answer("a", "done", true)]),
    base.slice(0, -1),
  ];
  const keys = [keyOf(base), keyOf(base, `${model}-other`), ...others.map((history) => keyOf(history))];
  assert.equal(new Set(keys).size, keys.length);
});

it("refuses unknown history blocks, unknown result content and a tool input number that is not finite", () => {
  for (const content of [[{ type: "image" }], [{ ...answer("a"), content: [{ type: "document" }] }]]) {
    assert.deepEqual(readAcpHistory([{ role: "user", content: content as never }]), err("invalid_request"));
  }
  const history = [{ role: "assistant", blocks: [{ type: "tool_use", id: "a", name: "lookup", input: { n: Infinity } }] }] as const;
  assert.deepEqual(hashAcpHistory(model, history), err("invalid_request"));
});
