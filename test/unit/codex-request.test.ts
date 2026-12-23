import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ReasoningCache } from "../../src/reasoning-cache.js";

const LARGE_BYTES = 64 * 1024 * 1024;
import { estimateTokens, translateRequest } from "../../src/codex-request.js";
import { deriveConversationKey } from "../../src/conversation-key.js";
import { AnthropicRequestSchema, type AnthropicRequest } from "../../src/anthropic-wire-types.js";

const loadFixture = (name: string): AnthropicRequest => {
  const raw = readFileSync(new URL(`../fixtures/request/${name}`, import.meta.url), "utf8");
  return AnthropicRequestSchema.parse(JSON.parse(raw));
};

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVQI12NgYGAAAAAEAAEnNCcKAAAAAElFTkSuQmCC";
const picture = (mediaType = "image/png", data = PNG) => ({ type: "image", source: { type: "base64", media_type: mediaType, data } });
const imagePart = (mediaType = "image/png", data = PNG) => ({ type: "input_image", image_url: `data:${mediaType};base64,${data}`, detail: "high" });
const text = (value: string) => ({ type: "text", text: value });
const inputText = (value: string) => ({ type: "input_text", text: value });
const user = (content: AnthropicRequest["messages"][number]["content"]) => ({ role: "user", content });
const userItem = (...content: unknown[]) => ({ type: "message", role: "user", content });
const toolResult = (content: unknown, is_error = false) => ({ type: "tool_result", tool_use_id: "call_abc", content, is_error });
const toolOutput = (output: unknown) => ({ type: "function_call_output", call_id: "call_abc", output });
const translate = (...messages: AnthropicRequest["messages"]) => translateRequest({ model: "gpt-5.5", messages }, new ReasoningCache(4, LARGE_BYTES));
const translated = (...messages: AnthropicRequest["messages"]) => {
  const result = translate(...messages);
  assert.ok(result.ok);
  return { input: result.value.body["input"] as Record<string, unknown>[], warnings: result.value.warnings };
};
const badSource = "picture not sent: only pictures inside the message are supported";
const badType = "picture not sent: type not supported";
const badData = "picture not sent: data not valid";
const tooLarge = "picture not sent: too large";
const unsupported = "content not sent: type not supported";
const refusal = (block: Record<string, unknown>, message: string) => {
  assert.deepEqual(translated(user([block]), user([toolResult([block], true)])), {
    input: [userItem(inputText(message)), toolOutput(`[Tool error] ${message}`)],
    warnings: ["image_dropped", "image_dropped"],
  });
};

describe("translateRequest", () => {
  it("keeps the order of text and pictures and sends a turn with only a picture", () => {
    const next = picture("image/gif", "R0lGODlhAAABAAEA");
    assert.deepEqual(translated(user([text("Compare"), picture(), text("with"), next]), user([next])), {
      input: [userItem(inputText("Compare"), imagePart(), inputText("with"), imagePart("image/gif", next.source.data)),
        userItem(imagePart("image/gif", next.source.data))], warnings: [],
    });
  });

  it("puts one error marker before a tool picture with or without text", () => {
    const content = [toolResult([picture()], true), toolResult([picture(), text("render failed")], true)];
    const prefix = [inputText("[Tool error]"), imagePart()];
    assert.deepEqual(translated(user(content)), {
      input: [toolOutput(prefix), toolOutput([...prefix, inputText("render failed")])], warnings: [],
    });
  });

  it("keeps text-only tool results as strings with their original bytes", () => {
    const content = [toolResult([text(" a "), text(""), text("b\r\n")]), toolResult(" keep\n", true), toolResult([]), toolResult(undefined)];
    assert.deepEqual(translated(user(content)), {
      input: [toolOutput(" a \n\nb\r\n"), toolOutput("[Tool error]  keep\n"), toolOutput(""), toolOutput("")], warnings: [],
    });
  });

  it("keeps the text from a PDF tool result and replaces only the document", () => {
    const document = { type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" } };
    assert.deepEqual(translated(user([document, toolResult([null, text("PDF read"), document])])), {
      input: [userItem(inputText(unsupported)), toolOutput(`PDF read\n${unsupported}`)],
      warnings: ["unsupported_block_dropped", "unsupported_block_dropped"],
    });
  });

  for (const [label, source] of [
    ["a URL", { type: "url", url: "https://example.invalid/private-picture" }],
    ["a file ID", { type: "file", file_id: "private-file" }],
    ["an unknown source", { type: "other", data: PNG }],
    ["no source", undefined],
  ] as const) {
    it(`replaces a picture with ${label} instead of sending it`, () => {
      refusal({ type: "image", ...(source === undefined ? {} : { source }) }, badSource);
    });
  }

  it("replaces a picture of an unsupported type without echoing the type", () => {
    refusal(picture("image/private-type", "!"), badType);
  });

  it("checks the full data URL length before it checks the pattern", () => {
    const accepted = "iVBORw0KGgoAAAAN".padEnd(20_971_496, "A");
    const rejected = picture("image/png", `${accepted}AAAA`);
    const badPattern = picture("image/png", `${accepted}AA!A`);
    const { input, warnings } = translated(user([picture("image/png", accepted), rejected]), user([toolResult([badPattern])]));
    const parts = input[0]?.["content"] as Record<string, unknown>[] | undefined;
    const url = parts?.[0]?.["image_url"];
    assert.ok(url === `data:image/png;base64,${accepted}`, "send the full URL at the limit");
    assert.ok(parts?.[1]?.["type"] === "input_text" && parts[1]["text"] === tooLarge, "refuse the URL over the limit");
    assert.ok(input[1]?.["output"] === tooLarge, "refuse the size before the pattern");
    assert.deepEqual(warnings, ["image_dropped", "image_dropped"]);
  });

  for (const [mediaType, data, wrong] of [
    ["image/png", PNG, "iVBORwAAAAAAAAAA"],
    ["image/jpeg", "/9j/4AAAAAAAAAAA", "/9gAAAAAAAAAAAAA"],
    ["image/gif", "R0lGODdhAAABAAEA", "R0lGODhhAAABAAEA"],
    ["image/webp", "UklGRgAAAABXRUJQ", "UklGRgAAAABXQVZF"],
  ]) {
    it(`sends only data with the declared ${mediaType} start`, () => {
      const valid = picture(mediaType, data);
      assert.deepEqual(translated(user([valid, toolResult([valid])])), {
        input: [userItem(imagePart(mediaType, data)), toolOutput([imagePart(mediaType, data)])], warnings: [],
      });
      refusal(picture(mediaType, wrong), badData);
    });
  }

  for (const [label, data] of [["character", `${PNG.slice(0, -1)}-`], ["length", PNG.slice(0, -1)]]) {
    it(`replaces a picture with an invalid base64 ${label}`, () => {
      refusal(picture("image/png", data), badData);
    });
  }

  it("gives each of 1500 blocks a fixed text and refuses the next block in the request", () => {
    const blocks = Array.from({ length: 750 }, () => ({ type: "image" }));
    const turns = [user(blocks), user([toolResult(blocks)])];
    const { input, warnings } = translated(...turns);
    assert.deepEqual(input[0], userItem(...blocks.map(() => inputText(badSource))));
    assert.ok(input[1]?.["output"] === Array.from({ length: 750 }, () => badSource).join("\n"), "replace all tool pictures");
    assert.equal(warnings.length, 1_500);
    assert.ok(warnings.every((warning) => warning === "image_dropped"));
    const result = translate(...turns, user([toolResult([{ type: "document" }])]));
    assert.deepEqual(result.ok ? undefined : result.error, {
      kind: "translate", message: "more than 1500 pictures or documents can not be sent; start a new session",
    });
  });

  it("keeps assistant text before the tool call and does not send pictures from other roles", () => {
    assert.deepEqual(translated({ role: "system", content: [text("Guide"), picture()] },
      { role: "assistant", content: [text("Reply"), picture(), { type: "tool_use", id: "call_abc", name: "Read", input: {} }] }), {
      input: [{ type: "message", role: "developer", content: [inputText("Guide")] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Reply" }] },
        { type: "function_call", call_id: "call_abc", name: "Read", arguments: "{}" }],
      warnings: ["unsupported_block_dropped", "reasoning_cache_miss"],
    });
  });

  it("keeps the exact prior items when a new picture turn follows a tool result", () => {
    const history = [user([picture(), toolResult([picture(), { type: "document" }]), { type: "image" }, picture()])];
    const before = translated(...history).input;
    assert.deepEqual(before, [userItem(imagePart()), toolOutput([imagePart(), inputText(unsupported)]),
      userItem(inputText(badSource), imagePart())]);
    const after = translated(...history, user([picture()])).input;
    assert.deepEqual(after, [...before, userItem(imagePart())]);
  });
  it("translates a simple text request with fixed codex fields", () => {
    const result = translateRequest(loadFixture("simple-text.json"), new ReasoningCache(4, LARGE_BYTES));
    assert.ok(result.ok);
    const body = result.value.body;
    assert.equal(body["model"], "gpt-5.5");
    assert.equal(body["instructions"], "You are a helpful worker agent.");
    assert.equal(body["stream"], true);
    assert.equal(body["store"], false);
    assert.deepEqual(body["include"], ["reasoning.encrypted_content"]);
    assert.equal(body["parallel_tool_calls"], true);
    assert.equal("max_output_tokens" in body, false, "codex backend rejects max_output_tokens");
    assert.equal("temperature" in body, false);
    assert.equal("metadata" in body, false);
    assert.deepEqual(body["input"], [
      { type: "message", role: "user", content: [{ type: "input_text", text: "List the files in this directory." }] },
    ]);
    assert.equal(result.value.stream, true);
  });

  it("splices cached reasoning items immediately before their function_call", () => {
    const cache = new ReasoningCache(4, LARGE_BYTES);
    const reasoningItems = [{ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "ENCRYPTED_REASONING_BLOB_1" }];
    cache.put("call_abc", reasoningItems);

    const result = translateRequest(loadFixture("tool-roundtrip.json"), cache);
    assert.ok(result.ok);
    const input = result.value.body["input"] as Record<string, unknown>[];

    const reasoningIndex = input.findIndex((item) => item["type"] === "reasoning");
    const callIndex = input.findIndex((item) => item["type"] === "function_call");
    assert.notEqual(reasoningIndex, -1);
    assert.equal(callIndex, reasoningIndex + 1, "reasoning item must sit directly before its function_call");
    assert.equal(input[reasoningIndex]!["encrypted_content"], "ENCRYPTED_REASONING_BLOB_1");
    assert.equal(input[callIndex]!["call_id"], "call_abc");
    assert.equal(input[callIndex]!["name"], "list_files");
    assert.equal(input[callIndex]!["arguments"], JSON.stringify({ path: "." }));

    const output = input.find((item) => item["type"] === "function_call_output");
    assert.ok(output !== undefined);
    assert.equal(output["call_id"], "call_abc");
    assert.deepEqual(output["output"], [inputText("a.txt\nb.txt"), imagePart(), inputText("End of result.")]);
    assert.deepEqual(result.value.warnings, []);
    assert.ok(input.filter((item) => item["type"] === "message").every((item) => !JSON.stringify(item).includes("input_image")));
  });

  it("joins system blocks and translates tools with cache_control stripped", () => {
    const result = translateRequest(loadFixture("tool-roundtrip.json"), new ReasoningCache(4, LARGE_BYTES));
    assert.ok(result.ok);
    assert.equal(result.value.body["instructions"], "You are a helpful worker agent.\n\nFollow instructions exactly.");
    const tools = result.value.body["tools"] as Record<string, unknown>[];
    assert.equal(tools.length, 1);
    assert.equal(tools[0]!["type"], "function");
    assert.equal(tools[0]!["name"], "list_files");
    assert.equal(tools[0]!["strict"], false);
    const parameters = tools[0]!["parameters"] as Record<string, unknown>;
    assert.equal("cache_control" in parameters, false);
    assert.equal(result.value.body["tool_choice"], "auto");
  });

  it("warns on a reasoning cache miss but still emits the function_call", () => {
    const result = translateRequest(loadFixture("tool-roundtrip.json"), new ReasoningCache(4, LARGE_BYTES));
    assert.ok(result.ok);
    const input = result.value.body["input"] as Record<string, unknown>[];
    assert.equal(input.some((item) => item["type"] === "reasoning"), false);
    assert.equal(input.some((item) => item["type"] === "function_call"), true);
    assert.ok(result.value.warnings.includes("reasoning_cache_miss"));
  });

  it("dedupes shared reasoning items across parallel tool calls", () => {
    const cache = new ReasoningCache(4, LARGE_BYTES);
    const shared = [{ type: "reasoning", id: "rs_shared", encrypted_content: "BLOB" }];
    cache.put("call_a", shared);
    cache.put("call_b", shared);
    const request = AnthropicRequestSchema.parse({
      model: "gpt-5.5",
      max_tokens: 100,
      messages: [
        { role: "user", content: "read both files" },
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "call_a", name: "read_file", input: { path: "a.txt" } },
            { type: "tool_use", id: "call_b", name: "read_file", input: { path: "b.txt" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "call_a", content: "A" },
            { type: "tool_result", tool_use_id: "call_b", content: "B" },
          ],
        },
      ],
    });
    const result = translateRequest(request, cache);
    assert.ok(result.ok);
    const input = result.value.body["input"] as Record<string, unknown>[];
    assert.equal(input.filter((item) => item["type"] === "reasoning").length, 1);
    assert.equal(input.filter((item) => item["type"] === "function_call").length, 2);
    assert.equal(input.filter((item) => item["type"] === "function_call_output").length, 2);
  });

  it("marks a failed tool result in the function_call_output text and leaves a normal one as is", () => {
    const request = AnthropicRequestSchema.parse({
      model: "gpt-5.5",
      max_tokens: 64,
      messages: [
        { role: "user", content: "Read both files." },
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "call_bad", name: "read_file", input: { path: "missing.txt" } },
            { type: "tool_use", id: "call_good", name: "read_file", input: { path: "a.txt" } },
            { type: "tool_use", id: "call_false", name: "read_file", input: { path: "b.txt" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "call_bad", is_error: true, content: [{ type: "text", text: "file missing" }] },
            { type: "tool_result", tool_use_id: "call_good", content: "A" },
            { type: "tool_result", tool_use_id: "call_false", is_error: false, content: "B" },
          ],
        },
      ],
    });
    const result = translateRequest(request, new ReasoningCache(4, LARGE_BYTES));
    assert.ok(result.ok);
    const input = result.value.body["input"] as Record<string, unknown>[];
    assert.deepEqual(
      input.filter((item) => item["type"] === "function_call_output"),
      [
        { type: "function_call_output", call_id: "call_bad", output: "[Tool error] file missing" },
        { type: "function_call_output", call_id: "call_good", output: "A" },
        { type: "function_call_output", call_id: "call_false", output: "B" },
      ],
    );
  });

  it("maps tool_choice variants", () => {
    const base = {
      model: "gpt-5.5",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ name: "t", input_schema: { type: "object" } }],
    };
    const withChoice = (tool_choice: Record<string, unknown>) =>
      translateRequest(AnthropicRequestSchema.parse({ ...base, tool_choice }), new ReasoningCache(4, LARGE_BYTES));

    const any = withChoice({ type: "any" });
    assert.ok(any.ok);
    assert.equal(any.value.body["tool_choice"], "required");

    const none = withChoice({ type: "none" });
    assert.ok(none.ok);
    assert.equal(none.value.body["tool_choice"], "none");

    const specific = withChoice({ type: "tool", name: "t" });
    assert.ok(specific.ok);
    assert.deepEqual(specific.value.body["tool_choice"], { type: "function", name: "t" });
  });

  it("translates system-role messages in messages[] to developer input messages", () => {
    const request = AnthropicRequestSchema.parse({
      model: "gpt-5.5",
      messages: [
        { role: "system", content: "You are a focused worker agent." },
        { role: "user", content: "hi" },
      ],
    });
    const result = translateRequest(request, new ReasoningCache(4, LARGE_BYTES));
    assert.ok(result.ok);
    const input = result.value.body["input"] as Record<string, unknown>[];
    assert.deepEqual(input[0], {
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: "You are a focused worker agent." }],
    });
    assert.equal(input[1]!["role"], "user");
  });

  it("maps output_config.effort to reasoning.effort", () => {
    // Claude Code sends the agent's `effort` frontmatter as output_config.effort,
    // including for verbatim non-Anthropic model strings (verified live).
    const request = AnthropicRequestSchema.parse({
      model: "gpt-5.6-luna",
      messages: [{ role: "user", content: "hi" }],
      output_config: { effort: "low" },
    });
    const result = translateRequest(request, new ReasoningCache(4, LARGE_BYTES));
    assert.ok(result.ok);
    assert.deepEqual(result.value.body["reasoning"], { effort: "low" });
    assert.equal(result.value.effort, "low");
    assert.deepEqual(result.value.warnings, []);
  });

  it("drops an effort value the codex backend does not accept, with a warning", () => {
    const request = AnthropicRequestSchema.parse({
      model: "gpt-5.6-luna",
      messages: [{ role: "user", content: "hi" }],
      output_config: { effort: "turbo" },
    });
    const result = translateRequest(request, new ReasoningCache(4, LARGE_BYTES));
    assert.ok(result.ok);
    assert.equal("reasoning" in result.value.body, false);
    assert.equal(result.value.effort, undefined);
    assert.deepEqual(result.value.warnings, ["unsupported_effort_dropped"]);
  });

  // Real ids on purpose: translateRequest takes no registry — `translateEffort` threads
  // MODEL_REGISTRY internally — so these three pin the LIVE registry end-to-end.
  // The per-model vocabulary RULE is unit-tested against a synthetic registry in
  // models.test.ts — do not re-derive it from real ids here.
  it("forwards every effort inside Astra's declared set", () => {
    for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
      const request = AnthropicRequestSchema.parse({
        model: "gpt-6-astra",
        messages: [{ role: "user", content: "hi" }],
        output_config: { effort },
      });
      const result = translateRequest(request, new ReasoningCache(4, LARGE_BYTES));
      assert.ok(result.ok);
      assert.deepEqual(result.value.body["reasoning"], { effort }, `${effort} must reach the wire body`);
      // The outcome's own `effort` is what the handler logs; the body alone does not pin it.
      assert.equal(result.value.effort, effort, `${effort} must be reported on the outcome`);
      assert.deepEqual(result.value.warnings, [], `${effort} is declared, so nothing may warn`);
    }
  });

  it("drops an effort outside Astra's declared set, with a warning", () => {
    // "none" and "minimal" are backend-wide values that Astra deliberately does NOT declare:
    // the narrowed set must win over DEFAULT_REASONING_EFFORTS, and the request degrades to
    // the backend default rather than being rejected. (avoids PF-004)
    for (const effort of ["none", "minimal", "unknown"]) {
      const request = AnthropicRequestSchema.parse({
        model: "gpt-6-astra",
        messages: [{ role: "user", content: "hi" }],
        output_config: { effort },
      });
      const result = translateRequest(request, new ReasoningCache(4, LARGE_BYTES));
      assert.ok(result.ok);
      assert.equal("reasoning" in result.value.body, false, `${effort} must not reach the wire body`);
      assert.equal(result.value.effort, undefined, `${effort} must not be reported on the outcome`);
      assert.deepEqual(result.value.warnings, ["unsupported_effort_dropped"], `${effort} must warn exactly once`);
    }
  });

  it("forwards every effort inside each GPT-6 model's declared set", () => {
    for (const model of ["gpt-6.1-sol", "gpt-6-sol", "gpt-6-luna", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra", "gpt-6.1-terra"]) {
      for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
        const request = AnthropicRequestSchema.parse({
          model,
          messages: [{ role: "user", content: "hi" }],
          output_config: { effort },
        });
        const result = translateRequest(request, new ReasoningCache(4, LARGE_BYTES));
        assert.ok(result.ok);
        assert.deepEqual(result.value.body["reasoning"], { effort }, `${model}/${effort} must reach the wire body`);
        assert.equal(result.value.effort, effort, `${model}/${effort} must be reported on the outcome`);
        assert.deepEqual(result.value.warnings, [], `${model}/${effort} is declared, so nothing may warn`);
      }
    }
  });

  it("drops none, minimal and ultra for each GPT-6 model, with a warning", () => {
    // The Codex effort set excludes these values.
    // Use the backend default for an unregistered effort.
    for (const model of ["gpt-6.1-sol", "gpt-6-sol", "gpt-6-luna", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra", "gpt-6.1-terra"]) {
      for (const effort of ["none", "minimal", "ultra"]) {
        const request = AnthropicRequestSchema.parse({
          model,
          messages: [{ role: "user", content: "hi" }],
          output_config: { effort },
        });
        const result = translateRequest(request, new ReasoningCache(4, LARGE_BYTES));
        assert.ok(result.ok);
        assert.equal("reasoning" in result.value.body, false, `${model}/${effort} must not reach the wire body`);
        assert.equal(result.value.effort, undefined, `${model}/${effort} must not be reported on the outcome`);
        assert.deepEqual(result.value.warnings, ["unsupported_effort_dropped"], `${model}/${effort} must warn exactly once`);
      }
    }
  });

  it("leaves a model that declares no narrower set on the backend-wide vocabulary", () => {
    // gpt-5.6-luna declares no reasoningEfforts, so "minimal" — rejected for Astra above —
    // is still forwarded here. Astra's narrowing must not leak onto its neighbours.
    const request = AnthropicRequestSchema.parse({
      model: "gpt-5.6-luna",
      messages: [{ role: "user", content: "hi" }],
      output_config: { effort: "minimal" },
    });
    const result = translateRequest(request, new ReasoningCache(4, LARGE_BYTES));
    assert.ok(result.ok);
    assert.deepEqual(result.value.body["reasoning"], { effort: "minimal" }, "minimal must reach the wire body");
    assert.equal(result.value.effort, "minimal", "minimal must be reported on the outcome");
    assert.deepEqual(result.value.warnings, [], "minimal is in the default set, so nothing may warn");
  });

  it("omits reasoning when the request carries no output_config", () => {
    const request = AnthropicRequestSchema.parse({ model: "gpt-5.6-luna", messages: [{ role: "user", content: "hi" }] });
    const result = translateRequest(request, new ReasoningCache(4, LARGE_BYTES));
    assert.ok(result.ok);
    assert.equal("reasoning" in result.value.body, false);
    assert.equal(result.value.effort, undefined);
  });

  it("marks non-streaming requests", () => {
    const request = AnthropicRequestSchema.parse({ model: "gpt-5.5", messages: [{ role: "user", content: "hi" }] });
    const result = translateRequest(request, new ReasoningCache(4, LARGE_BYTES));
    assert.ok(result.ok);
    assert.equal(result.value.stream, false);
    assert.equal(result.value.body["stream"], true, "upstream is always streamed regardless of client mode");
  });
});

describe("prompt_cache_key via conversationKey parameter", () => {
  const baseRequest = AnthropicRequestSchema.parse({
    model: "gpt-5.5",
    messages: [{ role: "user", content: "hello" }],
    system: "You are helpful.",
  });

  it("adds prompt_cache_key to body when a conversation key is provided", () => {
    const key = deriveConversationKey(baseRequest);
    assert.ok(key !== undefined);
    const result = translateRequest(baseRequest, new ReasoningCache(4, LARGE_BYTES), key);
    assert.ok(result.ok);
    assert.equal(result.value.body["prompt_cache_key"], key);
    assert.equal(result.value.conversationKey, key);
  });

  it("produces the same prompt_cache_key for two identical requests", () => {
    const req = AnthropicRequestSchema.parse({
      model: "gpt-5.5",
      messages: [{ role: "user", content: "stable input" }],
    });
    const key = deriveConversationKey(req);
    assert.ok(key !== undefined);
    const r1 = translateRequest(req, new ReasoningCache(4, LARGE_BYTES), key);
    const r2 = translateRequest(req, new ReasoningCache(4, LARGE_BYTES), key);
    assert.ok(r1.ok);
    assert.ok(r2.ok);
    assert.equal(r1.value.body["prompt_cache_key"], r2.value.body["prompt_cache_key"]);
  });

  it("produces different prompt_cache_keys for different first user messages", () => {
    const req1 = AnthropicRequestSchema.parse({ model: "gpt-5.5", messages: [{ role: "user", content: "alpha" }] });
    const req2 = AnthropicRequestSchema.parse({ model: "gpt-5.5", messages: [{ role: "user", content: "beta" }] });
    const key1 = deriveConversationKey(req1)!;
    const key2 = deriveConversationKey(req2)!;
    const r1 = translateRequest(req1, new ReasoningCache(4, LARGE_BYTES), key1);
    const r2 = translateRequest(req2, new ReasoningCache(4, LARGE_BYTES), key2);
    assert.ok(r1.ok);
    assert.ok(r2.ok);
    assert.notEqual(r1.value.body["prompt_cache_key"], r2.value.body["prompt_cache_key"]);
  });

  it("omits prompt_cache_key when no conversation key is provided", () => {
    const req = AnthropicRequestSchema.parse({ model: "gpt-5.5", messages: [{ role: "user", content: "hi" }] });
    const result = translateRequest(req, new ReasoningCache(4, LARGE_BYTES));
    assert.ok(result.ok);
    assert.equal("prompt_cache_key" in result.value.body, false);
    assert.equal(result.value.conversationKey, undefined);
  });
});

describe("estimateTokens", () => {
  it("uses the chars/4 heuristic, rounding up", () => {
    assert.equal(estimateTokens("12345678"), 2);
    assert.equal(estimateTokens("123456789"), 3);
    assert.equal(estimateTokens(Buffer.from("")), 0);
  });
});
