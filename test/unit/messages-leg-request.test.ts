import assert from "node:assert/strict";
import { it } from "node:test";
import type { AnthropicRequest } from "../../src/anthropic-wire-types.js";
import { buildMessagesRequest } from "../../src/messages-leg-request.js";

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

it("replays only the cached thinking for the first assistant tool call", () => {
  const keys: string[] = [];
  const { body } = buildMessagesRequest(request, {
    model: "wire-model", conversationKey: "conversation", effort,
    getThinking: (key) => { keys.push(key); return key === "conversation|tool-first" ? replay : undefined; },
  });

  assert.deepEqual(keys, ["conversation|tool-first"]);
  assert.deepEqual(body.messages[0]?.content, [...replay, firstTool, secondTool]);
});
