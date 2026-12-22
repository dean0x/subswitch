import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { it } from "node:test";
import { parseOllamaTagsReply, projectOllamaShowEvidence } from "../../src/ollama-discovery.js";
import { renderOllamaError } from "../../src/ollama-errors.js";
import type { OllamaModelEvidence } from "../../src/ollama-models.js";
import { buildOllamaChat, checkOllamaPrompt, parseOllamaRequest } from "../../src/ollama-request.js";
import { createOllamaThinkingCache } from "../../src/ollama-stream.js";
import type { Result } from "../../src/result.js";
import { ollamaShowReply, ollamaTagsRow } from "../fixtures/ollama-replies.js";

const WINDOW = 32 * 1024 * 1024;
const MIB = 1024 * 1024;
const evidence: OllamaModelEvidence = {
  key: { canonicalName: "sample:latest", digest: "a".repeat(64), address: "127.0.0.1:11434", serverVersion: "0.40.25" },
  locality: "local", hasTools: true, trainedContext: 33_000, runner: "ggml", runnerKind: "llama-shift",
  hasUnverifiedKeys: false,
};
const caps = { vision: false, thinking: false };
const user = (content: unknown) => ({ role: "user", content });
const assistant = (content: unknown) => ({ role: "assistant", content });
const text = (value: string) => ({ type: "text", text: value });
const image = (data: unknown = "YWJjZA==", media_type = "image/png") => ({
  type: "image", source: { type: "base64", data, media_type },
});
const urlImage = { type: "image", source: { type: "url", url: "https://example.org/image" } };
const call = (id = "call_a", name = "Lookup", input: unknown = {}) => ({ type: "tool_use", id, name, input });
const result = (tool_use_id = "call_a", content: unknown = "result") => ({ type: "tool_result", tool_use_id, content });
const tool = { name: "Lookup", input_schema: { type: "object" } };
const bytes = (overrides: Record<string, unknown> = {}) => Buffer.from(JSON.stringify({
  model: "ollama:sample", messages: [user("question")], ...overrides,
}));
const parse = (overrides: Record<string, unknown> = {}) => parseOllamaRequest(bytes(overrides), WINDOW);
const value = <T>(result: Result<T, unknown>): T => {
  assert.ok(result.ok, result.ok ? undefined : String(result.error));
  return result.value;
};
const chat = (overrides: Record<string, unknown> = {}) => value(buildOllamaChat(value(parse(overrides)), evidence, caps));

it("maps both client modes to the same exact native chat body with ordered history", () => {
  const hint = { cache_control: { type: "ephemeral" } };
  const args = { FilePath: "file", cache_control: "argument" };
  const schema = { type: "object", properties: { FilePath: { type: "string" }, cache_control: { type: "string" } },
    required: ["FilePath"], additionalProperties: false };
  const history = {
    ...hint, metadata: { user_id: "account" },
    system: [{ ...text("first"), ...hint, extra: "omit" }, text("second")],
    messages: [user([text("question"), { ...text("detail"), ...hint }]),
      { ...assistant([text("one"), { ...call("call_a", "Lookup", args), ...hint }, text("two"), call("call_b", "Other")]), extra: true },
      user([{ ...result("call_b", "second result"), ...hint }, { ...result("call_a", [
        { ...text("not found"), ...hint }, image(), text("details"),
      ]), is_error: true }, text("continue")])],
    tools: [{ type: "custom", name: "Lookup", description: "read file", input_schema: schema, ...hint },
      { name: "Other", input_schema: {} }],
    max_tokens: 123, temperature: 0.5, top_p: 0.9, top_k: 8, stop_sequences: ["STOP", "END"],
  };
  const golden = {
    model: "sample:latest", runner: "ggml", stream: true, keep_alive: "15m", truncate: false, shift: false,
    options: { num_ctx: 32_768, num_predict: 123, temperature: 0.5, top_p: 0.9, top_k: 8, stop: ["STOP", "END"] },
    messages: [{ role: "system", content: "first\n\nsecond" }, { role: "user", content: "question\n\ndetail" },
      { role: "assistant", content: "one\n\ntwo", tool_calls: [
        { id: "call_a", function: { name: "Lookup", arguments: args } },
        { id: "call_b", function: { name: "Other", arguments: {} } },
      ] }, { role: "tool", tool_name: "Other", tool_call_id: "call_b", content: "second result" },
      { role: "tool", tool_name: "Lookup", tool_call_id: "call_a", content: "[Tool error] not found\n\n[Image omitted]\n\ndetails" },
      { role: "user", content: "continue" }],
    tools: [{ type: "function", function: { name: "Lookup", description: "read file", parameters: schema } },
      { type: "function", function: { name: "Other", parameters: {} } }],
  };
  for (const stream of [false, true]) {
    const request = value(parse({ ...history, stream }));
    assert.equal(request.mode, stream ? "stream" : "aggregate");
    assert.deepEqual(request.events, []);
    assert.deepEqual(value(buildOllamaChat(request, evidence, caps)).body, golden);
  }
});

it("maps a system string and uses the remaining context when max_tokens is absent or large", () => {
  for (const max_tokens of [undefined, 65_536]) {
    const raw = bytes({ system: "system prompt", max_tokens });
    const { body } = value(buildOllamaChat(value(parseOllamaRequest(raw, WINDOW)), evidence, caps));
    assert.deepEqual(body.messages[0], { role: "system", content: "system prompt" });
    assert.deepEqual(body.options, { num_ctx: 32_768, num_predict: 32_768 - Math.ceil(raw.length / 4) });
  }
});

it("keeps the MLX runner and always sends a positive prediction limit", () => {
  const mlx = { ...evidence, runner: "mlx", runnerKind: "mlx" } as const;
  const request = value(parse({ max_tokens: 0 }));
  const { body } = value(buildOllamaChat(request, mlx, caps));
  assert.equal(body.runner, "mlx");
  assert.equal(body.options.num_predict, 1);
});

it("refuses an estimate at or above the fixed context for each proven runner", () => {
  const threshold = 4 * 32_768;
  const raw = bytes({ messages: [user("")] });
  for (const size of [threshold - 4, threshold - 3, threshold, threshold + 4]) {
    const body = bytes({ messages: [user("x".repeat(size - raw.length))] });
    const request = value(parseOllamaRequest(body, WINDOW));
    for (const [runner, runnerKind] of [["ggml", "llama-shift"], ["llamacpp", "llama-no-shift"], ["mlx", "mlx"]] as const) {
      const model = { ...evidence, runner, runnerKind };
      const precheck = checkOllamaPrompt(request, model);
      const built = buildOllamaChat(request, model, caps);
      if (size === threshold - 4) {
        assert.equal(precheck.ok, true);
        assert.equal(value(built).body.options.num_predict, 1);
      } else {
        assert.deepEqual(precheck, { ok: false, error: "prompt_too_long" });
        assert.deepEqual(built, precheck);
      }
    }
  }
});

it("does not build chat for the wrong model or an unproven runner", () => {
  const request = value(parse());
  for (const model of [{ ...evidence, runner: undefined }, { ...evidence, key: { ...evidence.key, canonicalName: "other:latest" } }]) {
    assert.deepEqual(buildOllamaChat(request, model, caps), { ok: false, error: "model_unverified" });
  }
});

it("keeps fresh model refusals distinct from an unsupported request", () => {
  const request = value(parse());
  for (const [facts, error] of [
    [{ locality: "remote" }, "cloud_refused"], [{ hasUnverifiedKeys: true }, "model_unverified"],
    [{ trainedContext: undefined }, "model_unverified"], [{ trainedContext: 8192 }, "model_unsupported"],
    [{ hasTools: false }, "model_unsupported"],
  ] as const) {
    assert.deepEqual(buildOllamaChat(request, { ...evidence, ...facts }, caps), { ok: false, error });
  }
});

it("maps the runner and capabilities from a checked show without a second parse", () => {
  const tags = JSON.stringify({ models: [ollamaTagsRow] });
  const [work] = value(parseOllamaTagsReply(tags, "127.0.0.1:11434", "0.40.23")).rows;
  assert.equal(work?.kind, "show");
  const reply = JSON.stringify({ ...ollamaShowReply, capabilities: ["tools", "vision", "thinking"] });
  const checked = projectOllamaShowEvidence(work, 200, reply);
  const request = value(parse({ model: "ollama:llama3", thinking: { type: "adaptive" }, messages: [user([image()])] }));
  const { body } = value(buildOllamaChat(request, checked.evidence, checked.capabilities));
  assert.equal(body.runner, work.request.runner);
  assert.equal(body.think, true);
  assert.deepEqual(body.messages, [{ role: "user", content: "", images: ["YWJjZA=="] }]);
});

it("maps user base64 data only after the verified model shows vision support", () => {
  const request = value(parse({ messages: [user([text("look"), image()])] }));
  assert.deepEqual(buildOllamaChat(request, evidence, caps), { ok: false, error: "content_unsupported" });
  const { body } = value(buildOllamaChat(request, evidence, { ...caps, vision: true }));
  assert.deepEqual(body.messages, [{ role: "user", content: "look", images: ["YWJjZA=="] }]);
});

it("honors tool choice none without dropping tool calls or results from history", () => {
  const history = { tools: [tool], messages: [user("question"), assistant([call()]), user([result()])] };
  const request = value(parse({ ...history, tool_choice: { type: "none" } }));
  assert.deepEqual(request.events, ["tool_choice_none"]);
  const { body } = value(buildOllamaChat(request, evidence, caps));
  assert.equal(Object.hasOwn(body, "tools"), false);
  assert.deepEqual(body.messages, chat(history).body.messages);
});

it("keeps default tools for absent and auto choices, strict false and parallel false", () => {
  for (const tool_choice of [undefined, { type: "auto" }, { type: "auto", disable_parallel_tool_use: false }]) {
    const request = value(parse({ tools: [{ ...tool, strict: false, defer_loading: false }], tool_choice }));
    assert.deepEqual(request.events, []);
    assert.deepEqual(value(buildOllamaChat(request, evidence, caps)).body.tools,
      [{ type: "function", function: { name: "Lookup", parameters: { type: "object" } } }]);
  }
});

const system = (content: unknown) => ({ role: "system", content });
const placeholder = { name: "DeferredToolPlaceholder", description: "deferred", input_schema: { type: "object" }, defer_loading: true };
const reminder = (value: string) => ({ role: "user", content: `<system-reminder>\n${value}\n</system-reminder>` });

it("keeps each system message at its place in the history as a reminder", () => {
  const { messages } = chat({ system: "first", messages: [user("question"), system([text("one"), text("two")]), assistant([call()]),
    user([result()]), system("three"), assistant("answer"), user("next")] }).body;
  assert.deepEqual(messages, [
    { role: "system", content: "first" }, { role: "user", content: "question" }, reminder("one\n\ntwo"),
    { role: "assistant", content: "", tool_calls: [{ id: "call_a", function: { name: "Lookup", arguments: {} } }] },
    { role: "tool", tool_name: "Lookup", tool_call_id: "call_a", content: "result" }, reminder("three"),
    { role: "assistant", content: "answer" }, { role: "user", content: "next" },
  ]);
});

it("gives the same history for a system message with a string or one text block, and leaves out an empty one", () => {
  const history = (...middle: unknown[]) => chat({ messages: [user("question"), ...middle] }).body.messages;
  assert.deepEqual(history(system("one")), history(system([text("one")])));
  for (const content of ["", [], [text("")]]) assert.deepEqual(history(system(content)), history());
});

it("does not offer the deferred placeholder of Claude Code", () => {
  assert.deepEqual(chat({ tools: [placeholder, tool], max_tokens: 50 }).body, chat({ tools: [tool], max_tokens: 50 }).body);
  assert.deepEqual(chat({ tools: [placeholder], max_tokens: 50 }).body, chat({ max_tokens: 50 }).body);
  assert.deepEqual(chat({ tools: [{ ...placeholder, defer_loading: false }] }).body.tools?.map((row) => row.function.name), [placeholder.name]);
});

const reference = (tool_name: string) => ({ type: "tool_reference", tool_name });
const search = { name: "ToolSearch", input_schema: { type: "object" } };
const deferred = { name: "Fetch", description: "fetch", input_schema: { type: "object", properties: { url: { type: "string" } } }, defer_loading: true };
const names = (overrides: Record<string, unknown>) => chat(overrides).body.tools?.map((row) => row.function.name);

it("offers a deferred tool with its schema only after a tool search found it", () => {
  const tools = [search, deferred, { ...deferred, name: "Other" }, placeholder];
  const before = [user("question"), assistant([call("call_s", "ToolSearch", { query: "select:Fetch" })])];
  const found = [...before, user([result("call_s", [reference("Fetch")])])];
  assert.deepEqual(names({ tools }), ["ToolSearch"]);
  const { body } = chat({ tools, messages: found });
  assert.deepEqual(body.tools, [{ type: "function", function: { name: "ToolSearch", parameters: search.input_schema } },
    { type: "function", function: { name: "Fetch", description: "fetch", parameters: deferred.input_schema } }]);
  assert.deepEqual(body.messages.at(-1), { role: "tool", tool_name: "ToolSearch", tool_call_id: "call_s", content: "Tool found: Fetch" });
  const used = [...found, assistant([call("call_f", "Fetch", { url: "x" })]), user([result("call_f", "page")]), assistant("answer"), user("next")];
  assert.deepEqual(names({ tools, messages: used }), ["ToolSearch", "Fetch"]);
  // A text that names the tool is not a search result.
  assert.deepEqual(names({ tools, messages: [...before, user([result("call_s", "Tool found: Fetch")])] }), ["ToolSearch"]);
  // A compact removes the search result from the history. The model can search again.
  assert.deepEqual(names({ tools, messages: [user("summary"), assistant("ok"), user("next")] }), ["ToolSearch"]);
});

it("names each found tool in the tool result", () => {
  const content = [text("two tools"), reference("Fetch"), reference("Other")];
  const { body } = chat({ tools: [deferred], messages: [user("question"), assistant([call()]), user([result("call_a", content)])] });
  assert.equal(body.messages.at(-1)?.content, "two tools\n\nTool found: Fetch\n\nTool not available: Other. It is not in the tool list.");
});

for (const display of ["updates", "omitted", "summarized"]) {
  it(`accepts the thinking display ${display} and sends nothing of it to Ollama`, () => {
    for (const thinking of [{ type: "adaptive" }, { type: "enabled", budget_tokens: 20 }]) {
      const [plain, shown] = [thinking, { ...thinking, display }].map((row) => value(parse({ thinking: row })));
      assert.ok(plain && shown);
      assert.deepEqual(shown.events, plain.events);
      const body = (request: typeof plain) => value(buildOllamaChat({ ...request, inputTokens: 10 }, evidence, { vision: false, thinking: true })).body;
      assert.deepEqual(body(shown), body(plain));
    }
  });
}

it("adds only the fixed event codes for ignored budget, effort and context fields", () => {
  const request = value(parse({ max_tokens: 50, thinking: { type: "enabled", budget_tokens: 20 },
    output_config: { effort: "high" }, context_management: { edits: [] }, metadata: { user_id: "private" } }));
  assert.deepEqual(request.events, ["budget_tokens", "unsupported_effort_dropped", "context_management"]);
  assert.deepEqual(value(buildOllamaChat(request, evidence, caps)).body, chat({ max_tokens: 50 }).body);
});

for (const [thinking, expected] of [[{ type: "enabled" }, true], [{ type: "adaptive" }, true],
  [{ type: "disabled" }, false], [undefined, false]] as const) {
  it(`sets think for ${thinking?.type ?? "absent"} only on a model that supports it`, () => {
    const request = value(parse({ thinking }));
    assert.equal(Object.hasOwn(value(buildOllamaChat(request, evidence, caps)).body, "think"), false);
    assert.equal(value(buildOllamaChat(request, evidence, { ...caps, thinking: true })).body.think, expected);
  });
}

it("replays only relay thoughts for the same conversation, canonical model and digest in both modes", () => {
  const cache = createOllamaThinkingCache();
  const thinking = { type: "adaptive" };
  const canThink = { ...caps, thinking: true };
  const first = value(buildOllamaChat(value(parse({ thinking })), evidence, canThink));
  assert.ok(first.replayScope);
  cache.put(first.replayScope, "call_a", { type: "thinking", thinking: "relay thought" });
  const messages = [user("question"), assistant([
    { type: "thinking", thinking: "client thought", signature: "ignored" },
    { type: "redacted_thinking", data: "ignored" }, call(),
  ]), user([result()])];
  const mappedCall = { role: "assistant", content: "", tool_calls: [{ id: "call_a", function: { name: "Lookup", arguments: {} } }] };
  for (const stream of [true, false]) {
    const request = value(parse({ model: "ollama:sample:latest", stream, messages, thinking }));
    assert.deepEqual(value(buildOllamaChat(request, evidence, canThink, cache)).body.messages[1],
      { ...mappedCall, thinking: "relay thought" });
    assert.deepEqual(value(buildOllamaChat(request, evidence, canThink)).body.messages[1], mappedCall);
    const replacement = { ...evidence, key: { ...evidence.key, digest: "b".repeat(64) } };
    assert.deepEqual(value(buildOllamaChat(request, replacement, canThink, cache)).body.messages[1], mappedCall);
    const other = { ...evidence, key: { ...evidence.key, canonicalName: "other:latest" } };
    assert.deepEqual(value(buildOllamaChat(value(parse({ model: "ollama:other", stream, messages, thinking })),
      other, canThink, cache)).body.messages[1], mappedCall);
    const otherConversation = value(parse({ stream, messages: [user("other question"), ...messages.slice(1)], thinking }));
    assert.deepEqual(value(buildOllamaChat(otherConversation, evidence, canThink, cache)).body.messages[1], mappedCall);
  }
});

it("does not share replay between long first turns with the same prefix", () => {
  const cache = createOllamaThinkingCache();
  const thinking = { type: "adaptive" };
  const canThink = { ...caps, thinking: true };
  const prefix = "a".repeat(17_000);
  const first = value(buildOllamaChat(value(parse({ thinking, messages: [user(`${prefix} first`)] })), evidence, canThink));
  assert.ok(first.replayScope);
  cache.put(first.replayScope, "call_a", { type: "thinking", thinking: "relay thought" });
  const request = value(parse({ thinking, messages: [user(`${prefix} second`), assistant([call()]), user([result()])] }));
  assert.deepEqual(value(buildOllamaChat(request, evidence, canThink, cache)).body.messages[1],
    { role: "assistant", content: "", tool_calls: [{ id: "call_a", function: { name: "Lookup", arguments: {} } }] });
});

it("refuses an empty chat instead of issuing a model load", () => {
  for (const messages of [[], [assistant([{ type: "thinking", thinking: "drop" }])]]) {
    assert.deepEqual(parse({ messages }), { ok: false, error: "request_invalid" });
  }
});

it("counts relay thoughts against the fixed context", () => {
  const cache = createOllamaThinkingCache();
  const caps = { vision: false, thinking: true };
  const thinking = { type: "enabled" };
  const model = { ...evidence, runner: "mlx", runnerKind: "mlx" } as const;
  const request = value(parse({ thinking, messages: [user("question"), assistant([call()]), user([result()])] }));
  const first = value(buildOllamaChat(value(parse({ thinking })), model, caps));
  assert.ok(first.replayScope);
  cache.put(first.replayScope, "call_a", { type: "thinking", thinking: "a".repeat(4 * 32_768) });
  assert.deepEqual(buildOllamaChat(request, model, caps, cache), { ok: false, error: "prompt_too_long" });
});

it("counts local token estimates in input bytes", () => {
  const raw = bytes({ messages: [user("🌿🌿🌿🌿")], max_tokens: undefined });
  assert.equal(value(parseOllamaRequest(raw, WINDOW)).inputTokens, Math.ceil(raw.length / 4));
});

const historyWith = (content: unknown) => [user("question"), assistant([call()]), user([content])];
const unsupportedBlock = { type: "server_tool_use" };
const refusalCases: ReadonlyArray<readonly [string, Record<string, unknown>, Parameters<typeof renderOllamaError>[0]]> = [
  ["a malformed model id", { model: "ollama:sample:bad:tag" }, "invalid_id"],
  ["a cloud-form model", { model: "ollama:team/sample:8B-Cloud" }, "cloud_refused"],
  ["a local tag", { model: "ollama:sample:LOCAL" }, "cloud_refused"],
  ["a differently cased top-level key", { Model: "other" }, "field_unsupported"],
  ["an unknown top-level field", { service_tier: "auto" }, "field_unsupported"],
  ["a client header in the body", { "anthropic-beta": "flag" }, "field_unsupported"],
  ["only system messages", { messages: [system("text")] }, "request_invalid"],
  ["a non-text block in a system message", { messages: [user("question"), system([image()])] }, "content_unsupported"],
  ["a tool result in a system message", { messages: [user("question"), assistant([call()]), system([result()])] }, "request_invalid"],
  ["a system message between a call and its result", { messages: [assistant([call()]), system("text"), user([result()])] }, "request_invalid"],
  ["another message role", { messages: [user("question"), { role: "developer", content: "text" }] }, "request_invalid"],
  ["an unknown key on the deferred placeholder", { tools: [{ ...placeholder, extra: true }] }, "field_unsupported"],
  ["a deferred placeholder with no schema object", { tools: [{ ...placeholder, input_schema: [] }] }, "request_invalid"],
  ["non-array messages", { messages: "text" }, "request_invalid"],
  ["non-string and non-array message content", { messages: [user({ type: "text" })] }, "request_invalid"],
  ["a non-boolean client stream mode", { stream: 1 }, "request_invalid"],
  ["a non-finite or non-number temperature", { temperature: "hot" }, "request_invalid"],
  ["a non-number top_p", { top_p: null }, "request_invalid"],
  ["a non-number top_k", { top_k: true }, "request_invalid"],
  ["a negative max_tokens", { max_tokens: -1 }, "request_invalid"],
  ["a fractional max_tokens", { max_tokens: 1.5 }, "request_invalid"],
  ["a stop list with non-string entries", { stop_sequences: ["yes", 1] }, "request_invalid"],
  ["a non-text system block", { system: [image()] }, "content_unsupported"],
  ["a non-string system text", { system: [{ type: "text", text: false }] }, "request_invalid"],
  ["a non-string message text", { messages: [user([{ type: "text" }])] }, "request_invalid"],
  ["a document block", { messages: [user([{ type: "document" }])] }, "content_unsupported"],
  ["an unknown message block", { messages: [user([unsupportedBlock])] }, "content_unsupported"],
  ["a URL image", { messages: [user([urlImage])] }, "image_url"],
  ["a URL image in a result", { messages: historyWith(result("call_a", [urlImage])) }, "image_url"],
  ["bad image data in a result", { messages: historyWith(result("call_a", [image("x")])) }, "request_invalid"],
  ["a result image with no source", { messages: historyWith(result("call_a", [{ type: "image" }])) }, "request_invalid"],
  ["invalid base64 padding", { messages: [user([image("abcde===")])] }, "request_invalid"],
  ["invalid base64 length", { messages: [user([image("x")])] }, "request_invalid"],
  ["empty base64 data", { messages: [user([image("")])] }, "request_invalid"],
  ["an unsupported image media type", { messages: [user([image("YWJj", "image/svg+xml")])] }, "request_invalid"],
  ["an assistant image with no native carrier", { messages: [assistant([image()])] }, "content_unsupported"],
  ["a server tool", { tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 1 }] }, "tool_unsupported"],
  ["another typed tool", { tools: [{ ...tool, type: "other" }] }, "tool_unsupported"],
  ["a deferred server tool", { tools: [{ ...tool, type: "web_search_20250305", defer_loading: true }] }, "tool_unsupported"],
  ["a strict tool", { tools: [{ ...tool, strict: true }] }, "field_unsupported"],
  ["an unknown tool key", { tools: [{ ...tool, Name: "other" }] }, "field_unsupported"],
  ["an array schema", { tools: [{ ...tool, input_schema: [] }] }, "request_invalid"],
  ["an invalid tool definition name", { tools: [{ ...tool, name: "bad name" }] }, "request_invalid"],
  ["forced choice any", { tool_choice: { type: "any" } }, "forced_tool_choice"],
  ["forced choice tool", { tool_choice: { type: "tool", name: "Lookup" } }, "forced_tool_choice"],
  ["an unknown choice", { tool_choice: { type: "other" } }, "field_unsupported"],
  ["an unknown choice key", { tool_choice: { type: "auto", extra: true } }, "field_unsupported"],
  ["a parallel-tool constraint", { tool_choice: { type: "auto", disable_parallel_tool_use: true } }, "field_unsupported"],
  ["an unknown thinking type", { thinking: { type: "other" } }, "field_unsupported"],
  ["an unknown thinking key", { thinking: { type: "enabled", extra: true } }, "field_unsupported"],
  ["an unknown thinking display", { thinking: { type: "adaptive", display: "other" } }, "field_unsupported"],
  ["a non-string thinking display", { thinking: { type: "adaptive", display: true } }, "field_unsupported"],
  ["an unknown output config key", { output_config: { format: { type: "json_schema" } } }, "field_unsupported"],
  ["duplicate call ids", { messages: [assistant([call(), call()]), user([result()])] }, "request_invalid"],
  ["an invalid call id", { messages: [assistant([call("bad id")]), user([result("bad id")])] }, "request_invalid"],
  ["an unpaired result", { messages: historyWith(result("other")) }, "request_invalid"],
  ["a repeated result", { messages: [assistant([call()]), user([result(), result()])] }, "request_invalid"],
  ["a call with no result", { messages: [assistant([call()]), user("continue")] }, "request_invalid"],
  ["an invalid call name", { messages: [assistant([call("call_a", "bad name")]), user([result()])] }, "request_invalid"],
  ["an array argument", { messages: [assistant([call("call_a", "Lookup", [])]), user([result()])] }, "request_invalid"],
  ["a tool argument above 1 MiB", { messages: [assistant([call("call_a", "Lookup", { value: "é".repeat(MIB / 2) })]), user([result()])] }, "request_invalid"],
  ["a non-string and non-array result", { messages: historyWith(result("call_a", 1)) }, "request_invalid"],
  ["an unknown result content item", { messages: historyWith(result("call_a", [unsupportedBlock])) }, "content_unsupported"],
  ["a tool reference with an invalid name", { messages: historyWith(result("call_a", [reference("bad name")])) }, "request_invalid"],
  ["a tool reference with no name", { messages: historyWith(result("call_a", [{ type: "tool_reference" }])) }, "request_invalid"],
  ["a tool reference outside a result", { messages: [user([reference("Lookup")])] }, "content_unsupported"],
  ["a non-string result text", { messages: historyWith(result("call_a", [{ type: "text", text: 1 }])) }, "request_invalid"],
  ["a malformed result error flag", { messages: historyWith({ ...result(), is_error: "true" }) }, "request_invalid"],
  ["tool results after user text", { messages: [assistant([call()]), user([text("before"), result()])] }, "content_unsupported"],
  ["a turn above the block cap", { messages: [user(Array.from({ length: 1025 }, () => text("")))] }, "request_invalid"],
];

for (const [label, request, code] of refusalCases) {
  it(`refuses ${label} in stage 1, before any connect`, () => {
    assert.deepEqual(parse(request), { ok: false, error: code });
    const reply = renderOllamaError(code, "before_headers");
    assert.ok("status" in reply);
    assert.equal(reply.status, 400);
  });
}

it("rejects a request above its body window before mapping a tool schema", () => {
  const raw = bytes({ tools: [{ ...tool, input_schema: { description: "é".repeat(10) } }] });
  assert.ok(parseOllamaRequest(raw, raw.length).ok);
  assert.deepEqual(parseOllamaRequest(raw, raw.length - 1), { ok: false, error: "request_invalid" });
});

for (const [field, item, max] of [
  ["stop_sequences", "stop", 1024], ["messages", user("question"), 8192], ["tools", tool, 8192],
] as const) {
  it(`limits ${field} before it maps list items`, () => {
    const atLimit: unknown[] = Array(max).fill(item);
    assert.ok(parse({ [field]: atLimit }).ok);
    const overLimit = bytes({ [field]: [...atLimit, item] });
    assert.ok(overLimit.length < WINDOW);
    const parsed = parseOllamaRequest(overLimit, WINDOW);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error, "request_invalid");
    assert.deepEqual(parse({ [field]: [...atLimit, null] }), { ok: false, error: "request_invalid" });
  });
}

it("refuses invalid UTF-8 and non-finite JSON values before mapping", () => {
  const invalidUtf8 = Buffer.concat([bytes().subarray(0, -1), Buffer.from(',"system":"'), Buffer.from([255]), Buffer.from('"}')]);
  for (const raw of [invalidUtf8,
    Buffer.from('{"model":"ollama:sample","messages":[{"role":"user","content":"question"}],"temperature":1e400}'),
    Buffer.from('{"model":"ollama:sample","messages":[{"role":"user","content":"question"}],"tools":[{"name":"Lookup","input_schema":{"value":1e400}}]}')]) {
    assert.deepEqual(parseOllamaRequest(raw, WINDOW), { ok: false, error: "request_invalid" });
  }
});
