import assert from "node:assert/strict";
import { it } from "node:test";
import type { AnthropicRequest } from "../../src/anthropic-wire-types.js";
import { buildMessagesRequest } from "../../src/messages-leg-request.js";
import { CLIENT_TOOLS, clientTool, FOUND_TOOLS, PLACEHOLDER, reference, searchResult, toolCall } from "../fixtures/tool-search.js";

const effort = { ids: { high: "high" }, default: "high" };

const firstTool = { type: "tool_use", id: "tool-first", name: "Read", input: {} };
const secondTool = { ...firstTool, id: "tool-second" };
const replay = [{ type: "thinking", thinking: "upstream thought" }] as const;
const request: AnthropicRequest = {
  model: "client-model", stream: false, metadata: { user_id: "client-account" },
  output_config: { effort: "high", format: { type: "json_schema" } },
  messages: [
    { role: "user", content: [{ type: "redacted_thinking", data: "client redaction" }] },
    { role: "assistant", content: [{ type: "thinking", thinking: "client thought" }, firstTool, secondTool] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-first", content: "file text" }] },
  ],
};

it("sends a stream with no client metadata or thinking", () => {
  const before = structuredClone(request);
  const { body } = buildMessagesRequest(request, { model: "wire-model", effort, getThinking: () => undefined });

  assert.deepEqual(body, {
    model: "wire-model", stream: true, output_config: { effort: "high", format: { type: "json_schema" } },
    messages: [{ role: "assistant", content: [firstTool, secondTool] }, request.messages[2]],
  });
  assert.deepEqual(request, before);
});

it("uses the leg's declared wire effort ID", () => {
  const options = {
    model: "wire-model", getThinking: () => undefined, effort: { ids: { high: "custom-high" }, default: "custom-default" },
  };
  const { body } = buildMessagesRequest(request, options);

  assert.deepEqual(body["output_config"], { format: { type: "json_schema" }, effort: "custom-high" });
});

it("passes output_config unchanged when the leg does not map effort", () => {
  const output_config = { effort: "fixture-effort", format: { type: "json_schema" } };
  const { body, droppedEffort } = buildMessagesRequest({ ...request, output_config }, {
    model: "wire-model", getThinking: () => undefined,
  });

  assert.deepEqual(body["output_config"], output_config);
  assert.equal(droppedEffort, undefined);
});

it("replays only the cached thinking for the first assistant tool call", () => {
  const keys: string[] = [];
  const { body } = buildMessagesRequest(request, {
    model: "wire-model", conversationKey: "conversation", effort,
    getThinking: (key) => { keys.push(key); return key === "conversation|tool-first" ? replay : undefined; },
  });

  assert.deepEqual(keys, ["conversation|tool-first"]);
  assert.deepEqual(body.messages[0]?.content, [...replay, firstTool, secondTool]);
});

const model = "wire-model";
const userTurn = { role: "user", content: "read the file" };
const clientThinking = { type: "thinking", thinking: "client thought", signature: "CLIENT-SIGNATURE-FIXTURE" };
const build = (fields: Partial<AnthropicRequest>) =>
  buildMessagesRequest({ model: "client-model", messages: [userTurn], ...fields }, { model, effort, getThinking: () => undefined }).body;

it("sends the canonical model and always asks upstream for a stream", () => {
  for (const stream of [true, false, undefined]) {
    const body = build({
      max_tokens: 512, system: "be brief", temperature: 0.2,
      tools: [{ name: "Read", input_schema: { type: "object" } }],
      ...(stream === undefined ? {} : { stream }),
    });
    assert.deepEqual(body, {
      model, max_tokens: 512, system: "be brief", temperature: 0.2,
      tools: [{ name: "Read", input_schema: { type: "object" } }], messages: [userTurn], stream: true,
    });
  }
});

it("keeps output_config without adding a default effort", () => {
  const output_config = { format: { type: "json_schema" } };
  const body = build({ output_config });

  assert.deepEqual(body["output_config"], output_config);
});

it("drops an assistant turn that holds only thinking", () => {
  const body = build({ messages: [userTurn, { role: "assistant", content: [clientThinking] }, { role: "user", content: "go on" }] });
  assert.deepEqual(body.messages, [userTurn, { role: "user", content: "go on" }]);
});

it("does not change the client request", () => {
  const request: AnthropicRequest = {
    model: "client-model", stream: false, metadata: { user_id: "fixture" },
    messages: [userTurn, { role: "assistant", content: [clientThinking, firstTool] }],
  };
  const before = structuredClone(request);
  buildMessagesRequest(request, { model, effort, conversationKey: "fixture-conversation", getThinking: () => [
    { type: "thinking", thinking: "upstream thought", signature: "UPSTREAM-SIGNATURE-FIXTURE" },
    { type: "redacted_thinking", data: "UPSTREAM-REDACTED-FIXTURE" },
  ] });
  assert.deepEqual(request, before);
});

// The request forms of Claude Code 2.1.355. A provider gets only plain forms.
const system = (content: AnthropicRequest["messages"][number]["content"]) => ({ role: "system", content });
const text = (value: string) => ({ type: "text", text: value });
const reminder = (value: string) => text(`<system-reminder>\n${value}\n</system-reminder>`);
const answer = { role: "assistant", content: "answer" };

it("offers a deferred tool only after a search found it, without the deferred mark", () => {
  const searched = [userTurn, { role: "assistant", content: [toolCall("search", "ToolSearch")] },
    { role: "user", content: [searchResult("search", "WebFetch")] }];
  assert.deepEqual(build({ tools: CLIENT_TOOLS })["tools"], [clientTool("Read"), clientTool("ToolSearch")]);
  assert.deepEqual(build({ tools: FOUND_TOOLS })["tools"], [clientTool("Read"), clientTool("ToolSearch")]);
  assert.deepEqual(build({ tools: FOUND_TOOLS, messages: searched })["tools"],
    [clientTool("Read"), clientTool("ToolSearch"), clientTool("WebFetch")]);
});

it("omits tools and tool_choice if no tool stays", () => {
  const body = build({ tools: [PLACEHOLDER], tool_choice: { type: "auto" } });
  assert.deepEqual(body, { model, messages: [userTurn], stream: true });
});

it("sends each tool reference as text and keeps the other blocks of the result", () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } };
  const mark = { is_error: false, cache_control: { type: "ephemeral" } };
  const result = { ...searchResult("search", "WebFetch"), ...mark };
  const { messages } = build({ tools: FOUND_TOOLS, messages: [userTurn, { role: "user", content: [
    { ...result, content: [image, reference("WebFetch"), text("page"), reference("Gone")] }, text("next")] }] });
  assert.deepEqual(messages[1]?.content, [{ type: "tool_result", tool_use_id: "search", ...mark, content: [image,
    text("Tool found: WebFetch"), text("page"), text("Tool not available: Gone. It is not in the tool list.")] }, text("next")]);
});

it("puts each system message at its place as user text in the reminder tag", () => {
  const result = { type: "tool_result", tool_use_id: "tool-first", content: "file text" };
  const { messages } = build({ messages: [userTurn, system([text("one"), text("two")]), { role: "assistant", content: [firstTool] },
    { role: "user", content: [result] }, system("three"), system("four"), answer, system("five")] });
  assert.deepEqual(messages, [
    { role: "user", content: [text("read the file"), reminder("one\n\ntwo")] },
    { role: "assistant", content: [firstTool] },
    { role: "user", content: [result, reminder("three"), reminder("four")] },
    answer, { role: "user", content: [reminder("five")] },
  ]);
});

it("leaves out an empty system message and keeps the last cache mark of a system message", () => {
  for (const content of ["", [], [text("")]]) assert.deepEqual(build({ messages: [userTurn, system(content)] }).messages, [userTurn]);
  const cache_control = { type: "ephemeral", ttl: "1h" };
  const first = { ...text("one"), cache_control: { type: "ephemeral" } };
  assert.deepEqual(build({ messages: [userTurn, system([first, { ...text("two"), cache_control }])] }).messages,
    [{ role: "user", content: [text("read the file"), { ...reminder("one\n\ntwo"), cache_control }] }]);
});

it("sends thinking without the display field", () => {
  for (const display of ["updates", "omitted", "summarized"]) {
    assert.deepEqual(build({ thinking: { type: "adaptive", display } })["thinking"], { type: "adaptive" });
  }
  assert.deepEqual(build({ thinking: { type: "enabled", budget_tokens: 2048 } })["thinking"], { type: "enabled", budget_tokens: 2048 });
  assert.equal(Object.hasOwn(build({}), "thinking"), false);
});

it("does not send context management, because its beta header stays local", () => {
  const context_management = { edits: [{ type: "clear_thinking_20251015", keep: "all" }] };
  assert.deepEqual(build({ context_management, temperature: 1 }), { model, messages: [userTurn], stream: true, temperature: 1 });
});

it("does not change a client request that holds the new forms", () => {
  const request: AnthropicRequest = { model: "client-model", tools: FOUND_TOOLS, thinking: { type: "adaptive", display: "updates" },
    messages: [{ role: "user", content: [searchResult("search", "WebFetch")] }, system("note")] };
  const before = structuredClone(request);
  buildMessagesRequest(request, { model, effort, getThinking: () => undefined });
  assert.deepEqual(request, before);
});
