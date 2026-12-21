import assert from "node:assert/strict";
import { once } from "node:events";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { it } from "node:test";
import { aggregateFrames } from "../../src/codex-response.js";
import { proxyErrorToAnthropic } from "../../src/errors.js";
import {
  createOllamaNdjsonTranslator, createOllamaThinkingCache, validateOllamaChunk,
  type OllamaStreamOptions,
} from "../../src/ollama-stream.js";
import { ollamaChatChunk, ollamaChatChunkWithOptionalKeys } from "../fixtures/ollama-replies.js";

const version = "0.40.25";
const defaults = { model: "ollama:llama3:latest", seed: "fixture", serverVersion: version };
const scope = { conversationKey: "conversation", canonicalName: "llama3:latest", digest: "a".repeat(64) };
const chunk = (content = "", extra: object = {}) => ({
  ...ollamaChatChunk, message: { ...ollamaChatChunk.message, content }, ...extra,
});
const done = (reason = "stop", extra: object = {}) => chunk("", { done: true, done_reason: reason, ...extra });
const line = (data: object) => Buffer.from(`${JSON.stringify(data)}\n`);
const call = (id: unknown, args: unknown = { Name: "Paris" }) => ({ id, function: { index: 17, name: "weather", arguments: args } });
const tools = (...toolCalls: ReturnType<typeof call>[]) => ({ role: "assistant", content: "Here.", tool_calls: toolCalls });
const toolDone = () => done("stop", { message: tools(call("call_abc12345")) });
const thought = (thinking: string) => chunk("", { message: { role: "assistant", content: "", thinking } });

async function translate(parts: readonly Buffer[], options: Partial<OllamaStreamOptions> = {}) {
  const { parser, translator, diagnostics, wrapAggregate } = createOllamaNdjsonTranslator({ ...defaults, ...options });
  const frames: string[] = [];
  await pipeline(Readable.from(parts), parser, translator,
    async (source) => { for await (const frame of source) frames.push(String(frame)); });
  const aggregate = wrapAggregate((input) => aggregateFrames(input, "kimi"));
  return { frames, events: frames.map(decode), aggregate, ...diagnostics() };
}

function decode(frame: string): Record<string, unknown> {
  const data = frame.split("\n")[1];
  assert.ok(data !== undefined && data.startsWith("data: "));
  return JSON.parse(data.slice(6));
}

const badReply = { type: "error", error: { type: "api_error", message: "Ollama sent a reply that Subswitch cannot read." } };
const cloudReply = { type: "error", error: { type: "invalid_request_error",
  message: "This Ollama model runs off this machine, so Subswitch does not route to it. Pick a local model." } };
const streamError = { type: "error", error: { type: "api_error", message: "Ollama stopped with an error during the reply." } };

it("maps split UTF-8 lines to ordered events and deltas with final usage", async () => {
  const raw = Buffer.from(`${JSON.stringify(chunk("Hi 🌿"))}\r\n${JSON.stringify(chunk("!"))}\n`);
  const split = raw.indexOf(Buffer.from("🌿")) + 1;
  const { events, frames, aggregate: collect } = await translate([raw.subarray(0, split), raw.subarray(split),
    line(done("stop", { prompt_eval_count: 23, prompt_eval_cached_count: 8, eval_count: 5 }))]);
  assert.deepEqual(events, [
    { type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", model: defaults.model,
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi 🌿" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "!" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { input_tokens: 23, output_tokens: 5 } },
    { type: "message_stop" },
  ]);
  const aggregate = collect(frames);
  assert.ok(aggregate.ok && aggregate.value.kind === "message");
  assert.deepEqual(aggregate.value.message["content"], [{ type: "text", text: "Hi 🌿!" }]);
});

it("maps whole calls from early and done chunks in array order with unique valid ids", async () => {
  const early = chunk("", { message: tools(call("call_abc12345", { First: true })) });
  const terminal = done("stop", { message: tools(call(undefined, { Second: true }), call("!invalid"),
    call("call_abc12345"), call(42), call("a".repeat(65))) });
  const { events } = await translate([line(early), line(terminal)]);
  const blocks = events.filter((event) => event["type"] === "content_block_start");
  const ids = blocks.flatMap((event) => {
    const block = event["content_block"];
    return typeof block === "object" && block !== null && "id" in block ? [block.id] : [];
  });
  assert.equal(ids[0], "call_abc12345");
  assert.equal(ids.length, 6);
  assert.equal(new Set(ids).size, 6);
  for (const id of ids) assert.match(String(id), /^[A-Za-z0-9_-]{1,64}$/);
  const deltas = events.filter((event) => event["type"] === "content_block_delta");
  assert.deepEqual(deltas.slice(0, 4).map((event) => event["delta"]), [
    { type: "text_delta", text: "Here." }, { type: "input_json_delta", partial_json: '{"First":true}' },
    { type: "text_delta", text: "Here." }, { type: "input_json_delta", partial_json: '{"Second":true}' },
  ]);
  assert.equal(deltas.length, 8);
  assert.equal(events.filter((event) => event["type"] === "content_block_stop").length, 8);
  assert.deepEqual(events.at(-2)?.["delta"], { stop_reason: "tool_use", stop_sequence: null });
});

for (const [name, args] of [["a string", "{}"], ["an array", []], ["null", null],
  ["over 1 MiB", { x: "é".repeat(512 * 1024) }]] as const) {
  it(`rejects ${name} as tool arguments before it emits that chunk`, async () => {
    const bad = done("stop", { message: tools(call("valid", {}), call("also_valid", args)) });
    const { events } = await translate([line(bad)]);
    assert.deepEqual(events, [badReply]);
  });
}

it("rejects malformed chat fields before any content from the chunk goes out", async () => {
  for (const name of ["", "bad name", "x".repeat(65)]) {
    const invalidCall = { ...call("call_test"), function: { ...call("call_test").function, name } };
    const value = done("stop", { message: tools(call("call_ok"), invalidCall) });
    assert.deepEqual((await translate([line(value)])).events, [badReply]);
  }
  for (const value of [
    chunk("private", { message: { role: "user", content: "private" } }),
    chunk("private", { done_reason: "stop" }),
    done("stop", { eval_count: -1 }), done("stop", { prompt_eval_count: Number.MAX_SAFE_INTEGER + 1 }),
  ]) {
    assert.deepEqual(validateOllamaChunk(line(value), version), { ok: false, error: { code: "bad_reply" } });
  }
});

it("limits nested log probability bytes before it validates the list items", () => {
  const atLimit: unknown[] = Array(1024).fill(97);
  const withBytes = (bytes: unknown[]) => line(chunk("private", {
    logprobs: [{ token: "a", logprob: -1, top_logprobs: [{ token: "b", logprob: -2, bytes }] }],
  }));
  assert.equal(validateOllamaChunk(withBytes(atLimit), version).ok, true);
  for (const last of [97, null]) {
    const body = withBytes([...atLimit, last]);
    assert.ok(body.length < 4 * 1024 * 1024);
    assert.deepEqual(validateOllamaChunk(body, version), { ok: false, error: { code: "bad_reply" } });
  }
});

it("keeps unknown chat keys when a different array item is invalid", () => {
  const body = line(chunk("private", { logprobs: [
    { token: "a", logprob: -1, bytes: [null] }, { token: "b", logprob: -2, new_key: true },
  ] }));
  assert.deepEqual(validateOllamaChunk(body, version), { ok: false, error: { code: "bad_reply", unknownKey: true } });
});

it("rejects a chunk that exceeds the block count before it emits a block", async () => {
  for (const count of [1024, 1025]) {
    const message = tools(...Array.from({ length: count }, () => call(undefined)));
    const bytes = line(done("stop", { message }));
    assert.deepEqual(validateOllamaChunk(bytes, version), { ok: false, error: { code: "bad_reply" } });
    assert.deepEqual((await translate([bytes])).events, [badReply]);
  }
});

it("counts blocks across chunks and never emits part of the first excess chunk", async () => {
  const first = line(chunk("", { message: tools(...Array.from({ length: 1023 }, () => call(undefined))) }));
  const { events } = await translate([first, line(chunk("excess")), line(done())]);
  assert.equal(events.filter((event) => event["type"] === "content_block_start").length, 1024);
  assert.deepEqual(events.at(-1), badReply);
  assert.ok(!events.some((event) => event["type"] === "message_stop"));
});

for (const [reason, expected, warnings] of [
  ["stop", "end_turn", []], ["length", "max_tokens", []], ["other", "end_turn", ["unknown_stop_reason"]],
] as const) {
  it(`maps ${reason} to ${expected} with no stop sequence`, async () => {
    const result = await translate([line(done(reason))]);
    assert.deepEqual(result.events.at(-2)?.["delta"], { stop_reason: expected, stop_sequence: null });
    assert.deepEqual(result.warnings, warnings);
  });
}

it("maps length to max_tokens even when the last chunk contains a tool call", async () => {
  const { events } = await translate([line(done("length", { message: tools(call("call_valid")) }))]);
  assert.deepEqual(events.at(-2)?.["delta"], { stop_reason: "max_tokens", stop_sequence: null });
});

for (const reason of ["load", "unload"]) {
  it(`rejects ${reason} for chat with messages`, async () => {
    const { events } = await translate([line(done(reason, { message: tools(call("call_valid")) }))]);
    assert.deepEqual(events, [badReply]);
  });
}

it("returns the first-line error as a fixed table code without the upstream text", () => {
  assert.deepEqual(validateOllamaChunk(line({ error: "private server text" }), version),
    { ok: false, error: { code: "stream_error" } });
});

it("emits one fixed error on a midstream error and ignores later lines", async () => {
  const { events, frames, aggregate } = await translate([line(chunk("first")), Buffer.concat([
    line({ error: "private server text" }), line(toolDone()),
  ])]);
  assert.deepEqual(events.slice(3), [streamError]);
  assert.ok(!frames.join("").includes("private server text"));
  assert.deepEqual(aggregate(frames), { ok: true, value: {
    kind: "error", errorType: "api_error", message: "Ollama stopped with an error during the reply.",
  } });
});

for (const [name, parts] of [
  ["an end without done", [line(chunk("prefix"))]],
  ["data after done on the same read", [Buffer.concat([line(done()), line(chunk("later"))])]],
  ["data after done on another read", [line(done()), line({ error: "later" })]],
  ["a non-JSON line", [Buffer.from("bad\n")]],
  ["invalid UTF-8 in an otherwise valid line", [Buffer.concat([Buffer.from('{"error":"'), Buffer.from([0xff]), Buffer.from('"}\n')])]],
] as const) {
  it(`ends with one bad reply and no message_stop for ${name}`, async () => {
    const { events } = await translate(parts);
    assert.deepEqual(events.at(-1), badReply);
    assert.equal(events.filter((event) => event["type"] === "error").length, 1);
    assert.ok(!events.some((event) => event["type"] === "message_stop"));
  });
}

const MiB = 1024 * 1024;
function paddedLine(bytes: number, isDone = false) {
  const base = line(isDone ? done() : chunk());
  return Buffer.concat([Buffer.alloc(bytes - base.length, 0x20), base]);
}

it("checks the 4 MiB line cap before it parses a fragmented line", async () => {
  const raw = paddedLine(4 * MiB + 2, true);
  assert.deepEqual(validateOllamaChunk(raw, version), { ok: false, error: { code: "bad_reply" } });
  assert.deepEqual((await translate([raw.subarray(0, 3 * MiB), raw.subarray(3 * MiB)])).events, [badReply]);
  assert.equal((await translate([paddedLine(4 * MiB + 1, true)])).events.at(-1)?.["type"], "message_stop");
});

it("checks the 64 MiB total cap with valid lines", async () => {
  const prefix = Array<Buffer>(15).fill(paddedLine(4 * MiB));
  const tooLarge = await translate([...prefix, paddedLine(4 * MiB), line(done())]);
  assert.deepEqual(tooLarge.events.at(-1), badReply);
  const exact = await translate([...prefix, paddedLine(4 * MiB, true)]);
  assert.equal(exact.events.at(-1)?.["type"], "message_stop");
});

it("accepts the verified key set for all supported tags and rejects unverified tags", () => {
  const valid = line(ollamaChatChunkWithOptionalKeys);
  for (const tag of ["0.40.23", "0.40.24", "0.40.25"]) assert.equal(validateOllamaChunk(valid, tag).ok, true);
  assert.deepEqual(validateOllamaChunk(valid, "0.40.26"), { ok: false, error: { code: "bad_reply" } });
});

it("rejects an argument number that cannot round-trip in JSON", async () => {
  const raw = line(done("stop", { message: tools(call("valid", { Number: "placeholder" })) }));
  const { events } = await translate([Buffer.from(raw.toString().replace('"placeholder"', "1e999"))]);
  assert.deepEqual(events, [badReply]);
});

it("rejects an unknown top-level or nested protocol key before it emits that line", async () => {
  for (const value of [chunk("must not leave", { new_key: 1 }),
    chunk("", { message: { role: "assistant", content: "must not leave", new_key: 1 } })]) {
    const failure = { code: "bad_reply", unknownKey: true };
    assert.deepEqual(validateOllamaChunk(line(value), version), { ok: false, error: failure });
    assert.deepEqual((await translate([line(value)])).events, [badReply]);
    const later = await translate([line(chunk("first")), line(value), line(done())]);
    assert.deepEqual(later.failure, failure);
    assert.deepEqual(later.events.slice(3), [badReply]);
  }
});

it("gives the remote marker priority over unknown keys and malformed values", () => {
  for (const value of [{ remote_host: "" }, { remote_model: null }, { remote_host: false }]) {
    assert.deepEqual(validateOllamaChunk(line({ ...value, new_key: true }), version),
      { ok: false, error: { code: "cloud_refused" } });
  }
});

for (const mode of ["stream", "aggregate"] as const) {
  it(`ends ${mode} output at a remote chunk without waiting for upstream EOF`, { timeout: 1000 }, async () => {
    const { parser, translator, diagnostics } = createOllamaNdjsonTranslator({ ...defaults, mode });
    const upstream = new PassThrough();
    upstream.pipe(parser);
    const events: Record<string, unknown>[] = [];
    const output = pipeline(parser, translator,
      async (source) => { for await (const frame of source) events.push(decode(String(frame))); });
    upstream.write(line(chunk("first")));
    upstream.write(line(chunk("must not leave", { remote_model: "" })));
    await output;
    assert.deepEqual(diagnostics().failure, { code: "cloud_refused" });
    assert.deepEqual(events.slice(3), mode === "stream" ? [cloudReply] : []);
    const reset = once(upstream, "error");
    upstream.destroy(new Error("upstream reset"));
    await reset;
    assert.deepEqual(diagnostics().failure, { code: "cloud_refused" });
  });
}

it("ends the runner input separately and returns the aggregate 400 even if the upstream resets", { timeout: 1000 }, async () => {
  const upstream = new PassThrough();
  const body = new PassThrough();
  upstream.pipe(body);
  const reset = once(upstream, "error");
  const failures: string[] = [];
  const { parser, translator, wrapAggregate } = createOllamaNdjsonTranslator({
    ...defaults, mode: "aggregate",
    onFailure: ({ code }) => {
      failures.push(code);
      upstream.unpipe(body);
      body.end();
      upstream.destroy(new Error("reset"));
    },
  });
  const aggregate = wrapAggregate(() => assert.fail("a cloud refusal must not use the normal frame collector"));
  const frames: string[] = [];
  const output = pipeline(body, parser, translator,
    async (source) => { for await (const frame of source) frames.push(String(frame)); });
  upstream.write(line(chunk("first")));
  upstream.write(line(chunk("private", { remote_host: null })));
  await Promise.all([output, reset]);
  assert.deepEqual(failures, ["cloud_refused"]);
  assert.equal(frames.length, 3);
  const result = aggregate(frames);
  assert.ok(!result.ok);
  assert.deepEqual(proxyErrorToAnthropic(result.error), { status: 400, type: "invalid_request_error" });
  assert.equal(result.error.message, cloudReply.error.message);
});

it("keeps unsigned thinking only for the same replay scope after a clean stop", async () => {
  const cache = createOllamaThinkingCache();
  const replay = { cache, scope };
  const id = "call_abc12345";
  const result = await translate([line(thought("private ")), line(thought("thought")), line(toolDone())], { replay });
  assert.ok(!result.frames.join("").includes("thinking"));
  assert.deepEqual(cache.get(scope, id), [{ type: "thinking", thinking: "private thought" }]);
  for (const key of ["conversationKey", "canonicalName", "digest"] as const) {
    assert.equal(cache.get({ ...scope, [key]: "different" }, id), undefined);
  }
  const failedCache = createOllamaThinkingCache();
  await translate([line(thought("private")), line(toolDone()), line(chunk("late"))], { replay: { cache: failedCache, scope } });
  assert.equal(failedCache.get(scope, id), undefined);
});

it("drops the whole replay if the raw thinking exceeds 1 MiB", async () => {
  const cache = createOllamaThinkingCache();
  const result = await translate([line(thought("é".repeat(MiB / 2))), line(thought("!")), line(toolDone())],
    { replay: { cache, scope } });
  assert.equal(cache.get(scope, "call_abc12345"), undefined);
  assert.deepEqual(result.warnings, ["thinking_too_large"]);
  assert.equal(result.events.at(-1)?.["type"], "message_stop");
});
