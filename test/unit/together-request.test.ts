import assert from "node:assert/strict";
import { it } from "node:test";
import { TOGETHER_DEFAULT_CAPABILITIES, type TogetherCapabilities } from "../../src/together-models.js";
import type { AnthropicMessage, AnthropicRequest } from "../../src/anthropic-wire-types.js";
import { reasoningKey, translateTogetherRequest, type TogetherRequestOptions } from "../../src/together-request.js";

const model = "org/fixture-model";
const request: AnthropicRequest = { model: "together:fixture", messages: [{ role: "user", content: "hello" }] };

const translate = (fields: Partial<AnthropicRequest> = {}, options: Partial<TogetherRequestOptions> = {}) => {
  const result = translateTogetherRequest({ ...request, ...fields }, { model, ...options });
  assert.ok(result.ok);
  return result.value;
};

it("sends only allowed fields and clamps a large output request", () => {
  const { body, clamp } = translate({
    max_tokens: 10_000_000, context_length_exceeded_behavior: "truncate", n: 50, metadata: { user_id: "not-sent" },
    session_id: "not-sent", prompt_cache_key: "not-sent", stream: true, stream_options: { include_usage: false },
    temperature: 0, top_p: 0.7, stop_sequences: ["done"], stop: ["not-sent"],
  }, { outputCap: 1234 });

  assert.deepEqual(body, {
    model, messages: [{ role: "user", content: "hello" }], max_tokens: 1234, stream: true,
    stream_options: { include_usage: true }, temperature: 0, top_p: 0.7, stop: ["done"],
  });
  assert.deepEqual(clamp, { requested: 10_000_000, applied: 1234 });
});

it("uses the default or configured cap when the client gives no limit", () => {
  const defaults = translate();
  assert.equal(defaults.body.max_tokens, 16_384);
  assert.equal(defaults.clamp, undefined);
  assert.equal(defaults.body.stream, true);
  assert.deepEqual(defaults.body.stream_options, { include_usage: true });
  assert.equal(translate({ stream: false }).body.stream, true);
  assert.equal(translate({}, { outputCap: 32_768 }).body.max_tokens, 32_768);
});

it("uses the lower model cap and returns one clamp record", () => {
  const capabilities = { ...TOGETHER_DEFAULT_CAPABILITIES, maxOutputTokens: 300 };
  const missing = translate({}, { capabilities });
  const lower = translate({ max_tokens: 12 }, { capabilities });
  assert.equal(missing.body.max_tokens, 300);
  assert.deepEqual(missing.clamp, { requested: 16_384, applied: 300 });
  assert.equal(lower.body.max_tokens, 12);
  assert.equal(lower.clamp, undefined);
});

it("converts system instructions and keeps assistant text and calls in one message", () => {
  const { body } = translate({
    system: [{ type: "text", text: "Instructions", cache_control: { type: "ephemeral" } }],
    messages: [
      { role: "system", content: [{ type: "text", text: "Subagent instructions" }] },
      { role: "assistant", content: [
        { type: "text", text: "I will read the file" },
        { type: "tool_use", id: "call_1", name: "Read", input: { path: "sample" }, signature: "not-sent" },
      ] },
    ],
  });

  assert.deepEqual(body.messages, [
    { role: "system", content: "Instructions" },
    { role: "system", content: "Subagent instructions" },
    { role: "assistant", content: "I will read the file", tool_calls: [
      { id: "call_1", type: "function", function: { name: "Read", arguments: '{"path":"sample"}' } },
    ] },
  ]);
});

it("sends tool results in block order before the rest of the user turn", () => {
  const { body, warnings } = translate({ messages: [{ role: "user", content: [
    { type: "text", text: "Reminder" },
    { type: "tool_result", tool_use_id: "call_2", content: "second call finished" },
    { type: "tool_result", tool_use_id: "call_1", is_error: true, content: [
      { type: "text", text: "file missing" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "Zg==" } },
      { type: "text", text: "check path" },
    ] },
  ] }] });

  assert.deepEqual(body.messages, [
    { role: "tool", tool_call_id: "call_2", content: "second call finished" },
    { role: "tool", tool_call_id: "call_1", content: "[Tool error] file missing\npicture not sent: not supported in a tool result\ncheck path" },
    { role: "user", content: "Reminder" },
  ]);
  assert.deepEqual(warnings, ["image_dropped"]);
});

it("maps user images to data URIs and drops documents and server tools with warnings", () => {
  const { body, warnings } = translate({
    messages: [{ role: "user", content: [
      { type: "text", text: "Review" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "Zg==" }, cache_control: {} },
      { type: "document", source: { type: "text", data: "not-sent" } },
    ] }],
    tools: [
      { name: "Read", type: "custom", description: "Read a file", input_schema: { type: "object" } },
      { name: "web_search", type: "web_search_20250305", input_schema: { type: "object" } },
    ],
  });

  assert.deepEqual(body.messages, [{ role: "user", content: [
    { type: "text", text: "Review" },
    { type: "image_url", image_url: { url: "data:image/png;base64,Zg==" } },
  ] }]);
  assert.deepEqual(body.tools, [
    { type: "function", function: { name: "Read", description: "Read a file", parameters: { type: "object" } } },
  ]);
  assert.deepEqual(warnings, ["unsupported_block_dropped", "unsupported_tool_skipped"]);
});

it("does not send an image URL or an unsupported image media type", () => {
  const { body, warnings } = translate({ messages: [{ role: "user", content: [
    { type: "text", text: "hello" },
    { type: "image", source: { type: "url", url: "https://fixture.invalid/file.png" } },
    { type: "text", text: "next" },
    { type: "image", source: { type: "base64", media_type: "text/html", data: "Zg==" } },
  ] }] });
  assert.deepEqual(body.messages, [{ role: "user", content: [
    "hello", "picture not sent: only pictures inside the message are supported", "next", "picture not sent: type not supported",
  ].join("\n") }]);
  assert.deepEqual(warnings, ["image_dropped", "image_dropped"]);
});

it("replaces a picture when its data is a list instead of a base64 string", () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: ["Zg=="] } };
  const { body, warnings } = translate({ messages: [{ role: "user", content: [image] }] });
  assert.deepEqual(body.messages, [{ role: "user", content: "picture not sent: data not valid" }]);
  assert.deepEqual(warnings, ["image_dropped"]);
});

it("keeps refusal text in order with a picture that goes", () => {
  const { body, warnings } = translate({ messages: [{ role: "user", content: [
    { type: "image", source: { type: "base64", media_type: "image/png", data: "not!base64" } },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "Zg==" } },
    { type: "text", text: "Compare" },
  ] }] });
  assert.deepEqual(body.messages, [{ role: "user", content: [
    { type: "text", text: "picture not sent: data not valid" },
    { type: "image_url", image_url: { url: "data:image/png;base64,Zg==" } },
    { type: "text", text: "Compare" },
  ] }]);
  assert.deepEqual(warnings, ["image_dropped"]);
});

const pictureTurns = (userCount: number): AnthropicMessage[] => [
  { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: Array.from({ length: 750 }, () => ({ type: "image" })) }] },
  { role: "user", content: Array.from({ length: userCount }, () => ({ type: "image" })) },
];

it("gives each of 1500 refused pictures its text across two messages", () => {
  const { body, warnings } = translate({ messages: pictureTurns(750) });
  assert.equal(body.messages.length, 2);
  const repeated = (text: string) => Array<string>(750).fill(text).join("\n");
  assert.ok(body.messages[0]?.content === repeated("picture not sent: not supported in a tool result"), "tool result text");
  assert.ok(body.messages[1]?.content === repeated("picture not sent: only pictures inside the message are supported"), "user text");
  assert.equal(warnings.length, 1500);
  assert.ok(warnings.every((warning) => warning === "image_dropped"));
});

it("refuses the request after 1500 replacements across two messages", () => {
  for (const messages of [pictureTurns(751), pictureTurns(750).concat(pictureTurns(0))]) {
    const result = translateTogetherRequest({ ...request, messages }, { model });
    assert.deepEqual(result.ok ? undefined : result.error, {
      kind: "translate", message: "more than 1500 pictures or documents can not be sent; start a new session",
    });
  }
});

it("sends a user picture without the size and length rules of the Codex route", () => {
  const data = "A".repeat(20_971_521);
  const { body } = translate({ messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }] }] });
  const content = body.messages[0]?.content;
  const part = Array.isArray(content) ? content[0] : undefined;
  assert.ok(part?.type === "image_url" && part.image_url.url === `data:image/png;base64,${data}`, "send the data unchanged");
});

it("returns a local translation error when model capabilities exclude images", () => {
  for (const source of [
    { type: "base64", media_type: "image/png", data: "Zg==" },
    { type: "url", url: "https://fixture.invalid/file.png" },
  ]) {
    const result = translateTogetherRequest({ ...request, messages: [{ role: "user", content: [
      { type: "image", source },
    ] }] }, { model, capabilities: { ...TOGETHER_DEFAULT_CAPABILITIES, images: false } });
    assert.deepEqual(result, { ok: false, error: { kind: "translate", message: "Together model does not support images" } });
  }
});

it("rejects incomplete tool calls, unlinked tool results, and unknown roles", () => {
  const cases: readonly [AnthropicRequest["messages"], string][] = [
    [[{ role: "assistant", content: [{ type: "tool_use", id: "call_1" }] }], "Together tool call needs an ID and a name"],
    [[{ role: "user", content: [{ type: "tool_result", content: "done" }] }], "Together tool result needs a tool call ID"],
    [[{ role: "developer", content: "not-sent" }], "Together request has an unsupported message role"],
  ];
  for (const [messages, message] of cases) {
    assert.deepEqual(translateTogetherRequest({ ...request, messages }, { model }), {
      ok: false, error: { kind: "translate", message },
    });
  }
});

it("refuses tool input that cannot form a JSON object", () => {
  const cyclic: Record<string, unknown> = {};
  cyclic["child"] = cyclic;
  for (const input of [null, [], "text", cyclic]) {
    const content = [{ type: "tool_use", id: "call_1", name: "Read", input }];
    assert.deepEqual(translateTogetherRequest({ ...request, messages: [{ role: "assistant", content }] }, { model }), {
      ok: false, error: { kind: "translate", message: "Together tool input must be a JSON object" },
    });
  }
});

it("omits an unknown tool choice with a warning", () => {
  const { body, warnings } = translate({ tool_choice: { type: "unconfirmed" } });
  assert.equal(Object.hasOwn(body, "tool_choice"), false);
  assert.deepEqual(warnings, ["unknown_tool_choice"]);
});

it("maps each tool choice without a parallel tool flag", () => {
  for (const [type, expected] of [
    ["auto", "auto"], ["any", "required"], ["none", "none"],
    ["tool", { type: "function", function: { name: "Read" } }],
  ] as const) {
    const { body } = translate({ tool_choice: { type, name: "Read", disable_parallel_tool_use: true } });
    assert.deepEqual(body.tool_choice, expected);
    assert.equal(Object.hasOwn(body, "parallel_tool_calls"), false);
  }
});

it("drops history thinking and signatures and warns about the top-level thinking field", () => {
  const { body, warnings } = translate({
    thinking: { type: "enabled", budget_tokens: 1024 },
    messages: [{ role: "assistant", signature: "not-sent", content: [
      { type: "thinking", thinking: "not-sent", signature: "not-sent" },
      { type: "redacted_thinking", data: "not-sent" },
      { type: "text", text: "Answer", signature: "not-sent" },
    ] }],
  });
  assert.deepEqual(body, { model, messages: [{ role: "assistant", content: "Answer" }], max_tokens: 16_384,
    stream: true, stream_options: { include_usage: true } });
  assert.deepEqual(warnings, ["thinking_dropped"]);
});

const continuation: AnthropicRequest["messages"] = [{ role: "assistant", content: [
  { type: "tool_use", id: "call_1", name: "Read" }, { type: "tool_use", id: "call_2", name: "Read" },
] }];

it("replays exact cached reasoning only under the first tool ID of the assistant turn", (t) => {
  const getReasoning = t.mock.fn((_key: string) => "  prior reasoning\n");
  const { body } = translate({ messages: continuation }, { conversationKey: "fixture-session", getReasoning });
  assert.deepEqual(getReasoning.mock.calls.map(({ arguments: args }) => args), [["fixture-session|call_1"]]);
  assert.deepEqual(body.messages, [{ role: "assistant", content: null, reasoning_content: "  prior reasoning\n", tool_calls: [
    { id: "call_1", type: "function", function: { name: "Read", arguments: "{}" } },
    { id: "call_2", type: "function", function: { name: "Read", arguments: "{}" } },
  ] }]);
  assert.equal(reasoningKey("fixture-session", "call_1"), "fixture-session|call_1");
  assert.ok(!JSON.stringify(body).includes("fixture-session"));
});

it("omits reasoning when the key is absent, replay is disabled, or the cache misses", (t) => {
  const getReasoning = t.mock.fn((_key: string) => undefined);
  const input = { messages: continuation };
  const disabled: TogetherCapabilities = { ...TOGETHER_DEFAULT_CAPABILITIES, reasoningReplay: "off" };
  for (const options of [{}, { conversationKey: "fixture-session", capabilities: disabled }]) {
    assert.ok(!Object.hasOwn(translate(input, { ...options, getReasoning }).body.messages[0] ?? {}, "reasoning_content"));
  }
  assert.equal(getReasoning.mock.callCount(), 0);
  const miss = translate(input, { conversationKey: "fixture-session", getReasoning });
  assert.equal(getReasoning.mock.callCount(), 1);
  assert.ok(!Object.hasOwn(miss.body.messages[0] ?? {}, "reasoning_content"));
});

it("replays tool-turn reasoning only in the field that the row names", () => {
  const calls = [
    { id: "call_1", type: "function", function: { name: "Read", arguments: "{}" } },
    { id: "call_2", type: "function", function: { name: "Read", arguments: "{}" } },
  ];
  const named: TogetherCapabilities = { ...TOGETHER_DEFAULT_CAPABILITIES, reasoningField: "reasoning" };
  for (const [capabilities, field] of [[TOGETHER_DEFAULT_CAPABILITIES, "reasoning_content"], [named, "reasoning"]] as const) {
    const { body } = translate({ messages: continuation }, {
      conversationKey: "fixture-session", capabilities, getReasoning: () => "prior reasoning",
    });
    assert.deepEqual(body.messages, [{ role: "assistant", content: null, tool_calls: calls, [field]: "prior reasoning" }]);
  }
});

// The SHA-256 hex digest of the UTF-8 text "Answer text".
const ANSWER_SHA256 = "b598a8f788b357e32fd08d3b9f0f5589a8447ce9abc464dcaeb8db0cd1ae5baf";
const everyTurn: TogetherCapabilities = { ...TOGETHER_DEFAULT_CAPABILITIES, reasoningReplay: "every-turn" };
const storedTextReasoning = new Map([[`fixture-session#text#${ANSWER_SHA256}`, "  text reasoning\n"]]);
const textTurn = (content: AnthropicMessage["content"], options: Partial<TogetherRequestOptions> = {}) =>
  translate({ messages: [{ role: "assistant", content }] }, {
    conversationKey: "fixture-session", capabilities: everyTurn, getReasoning: (key) => storedTextReasoning.get(key), ...options,
  }).body.messages;

it("replays exact stored reasoning on a tool turn of an every-turn row", () => {
  const { body } = translate({ messages: continuation }, {
    conversationKey: "fixture-session", capabilities: everyTurn,
    getReasoning: (key) => key === "fixture-session|call_1" ? "  prior reasoning\n" : undefined,
  });
  const [turn] = body.messages;
  assert.equal(turn?.role === "assistant" ? turn.reasoning_content : undefined, "  prior reasoning\n");
});

it("replays exact stored reasoning on a text-only turn of an every-turn row", () => {
  for (const content of ["Answer text", [{ type: "text", text: "Answer text" }]]) {
    assert.deepEqual(textTurn(content), [{ role: "assistant", content: "Answer text", reasoning_content: "  text reasoning\n" }]);
  }
});

it("sends no text-turn reasoning without an exact text match in the same conversation", () => {
  const cases: readonly [AnthropicMessage["content"], Partial<TogetherRequestOptions>][] = [
    ["Answer texT", {}],
    ["Answer text ", {}],
    [[{ type: "text", text: "Answer text" }, { type: "text", text: "More" }], {}],
    ["Answer text", { conversationKey: "other-session" }],
  ];
  for (const [content, options] of cases) {
    const [turn] = textTurn(content, options);
    assert.ok(turn !== undefined && !Object.hasOwn(turn, "reasoning_content") && !Object.hasOwn(turn, "reasoning"),
      JSON.stringify(content));
  }
});

it("does not look up text-turn reasoning for a tool-turns row", (t) => {
  const getReasoning = t.mock.fn((key: string) => storedTextReasoning.get(key));
  assert.deepEqual(textTurn("Answer text", { capabilities: TOGETHER_DEFAULT_CAPABILITIES, getReasoning }),
    [{ role: "assistant", content: "Answer text" }]);
  assert.equal(getReasoning.mock.callCount(), 0);
});
