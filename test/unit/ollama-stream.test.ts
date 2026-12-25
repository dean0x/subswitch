import assert from "node:assert/strict";
import { once } from "node:events";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { it } from "node:test";
import { aggregateFrames } from "../../src/codex-response.js";
import { proxyErrorToAnthropic } from "../../src/errors.js";
import type { OllamaModelEvidence } from "../../src/ollama-models.js";
import { buildOllamaChat, parseOllamaRequest } from "../../src/ollama-request.js";
import {
  createOllamaNdjsonTranslator, createOllamaThinkingCache, validateOllamaChunk,
  type OllamaStreamOptions,
} from "../../src/ollama-stream.js";
import { ollamaChatChunk, ollamaChatChunkWithOptionalKeys } from "../fixtures/ollama-replies.js";

const version = "0.40.25";
const defaults = { model: "ollama:llama3:latest", seed: "fixture", serverVersion: version, priorToolIds: new Set<string>() };
const scope = { conversationKey: "conversation", canonicalName: "llama3:latest", digest: "a".repeat(64) };
const chunk = (content = "", extra: object = {}) => ({
  ...ollamaChatChunk, message: { ...ollamaChatChunk.message, content }, ...extra,
});
const done = (reason = "stop", extra: object = {}) => chunk("", { done: true, done_reason: reason, ...extra });
const line = (data: object) => Buffer.from(`${JSON.stringify(data)}\n`);
const call = (id: unknown, args: unknown = { Name: "Paris" }, name = "weather") => ({
  id, function: { index: 17, name, arguments: args },
});
const tools = (...toolCalls: ReturnType<typeof call>[]) => ({ role: "assistant", content: "Here.", tool_calls: toolCalls });
const toolDone = () => done("stop", { message: tools(call("call_abc12345")) });
const thought = (thinking: string) => chunk("", { message: { role: "assistant", content: "", thinking } });

const fixtureReplayId = () => "call_abc12345";

async function translate(
  parts: readonly Buffer[], options: Partial<OllamaStreamOptions> = {},
  newReplayId = options.replay?.scope === scope ? fixtureReplayId : undefined,
) {
  const { parser, translator, diagnostics, wrapAggregate } = createOllamaNdjsonTranslator({ ...defaults, ...options }, newReplayId);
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

const badReply = { type: "error", error: { type: "api_error", message: "Ollama sent a reply that Subswitch cannot read. Check for a Subswitch update." } };
const cloudReply = { type: "error", error: { type: "invalid_request_error",
  message: "This Ollama model runs off this machine, so Subswitch does not route to it. Pick a local model." } };
const streamError = { type: "error", error: { type: "api_error", message: "Ollama stopped with an error during the reply." } };

const evidence: OllamaModelEvidence = {
  key: { canonicalName: scope.canonicalName, digest: scope.digest, address: "127.0.0.1:11434", serverVersion: version },
  locality: "local", hasTools: true, trainedContext: 32_768, runner: "ggml", runnerKind: "llama-shift", hasUnverifiedKeys: false,
};
const canThink = { vision: false, thinking: true };
const user = (content: unknown) => ({ role: "user", content });
const assistant = (content: unknown) => ({ role: "assistant", content });
const completed = (tool_use_id: string) => user([{ type: "tool_result", tool_use_id, content: "Clear skies" }]);

function prepare(messages: readonly object[], think = false) {
  return parseOllamaRequest(Buffer.from(JSON.stringify({ model: defaults.model, messages, stream: true,
    ...(think ? { thinking: { type: "adaptive" } } : {}),
  })), 32 * MiB);
}

function emittedCall(events: readonly Record<string, unknown>[]) {
  for (const event of events) {
    const block = event["content_block"];
    if (typeof block !== "object" || block === null || !("type" in block) || block.type !== "tool_use") continue;
    assert.ok("id" in block && typeof block.id === "string");
    assert.ok("name" in block && typeof block.name === "string");
    return { type: block.type, id: block.id, name: block.name, input: { Name: "Paris" } };
  }
  assert.fail("expected a tool call");
}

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
  const early = chunk("", { message: tools(call("call_abc12345", { City: "Paris" })) });
  const terminal = done("stop", { message: tools(call(undefined, { Zone: "UTC" }, "time"), call("!invalid"),
    call("call_abc12345"), call(42), call("a".repeat(65))) });
  const { events, frames, aggregate } = await translate([line(early), line(terminal)]);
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
    { type: "text_delta", text: "Here." }, { type: "input_json_delta", partial_json: '{"City":"Paris"}' },
    { type: "text_delta", text: "Here." }, { type: "input_json_delta", partial_json: '{"Zone":"UTC"}' },
  ]);
  assert.equal(deltas.length, 8);
  assert.equal(events.filter((event) => event["type"] === "content_block_stop").length, 8);
  assert.deepEqual(events.at(-2)?.["delta"], { stop_reason: "tool_use", stop_sequence: null });
  const reply = aggregate(frames);
  assert.ok(reply.ok && reply.value.kind === "message");
  assert.deepEqual(reply.value.message["content"], [
    { type: "text", text: "Here." },
    { type: "tool_use", name: "weather", id: "call_abc12345", input: { City: "Paris" } },
    { type: "text", text: "Here." },
    { type: "tool_use", name: "time", id: "toolu_fixture_0", input: { Zone: "UTC" } },
    { type: "tool_use", name: "weather", id: "toolu_fixture_1", input: { Name: "Paris" } },
    { type: "tool_use", name: "weather", id: "toolu_fixture_2", input: { Name: "Paris" } },
    { type: "tool_use", name: "weather", id: "toolu_fixture_3", input: { Name: "Paris" } },
    { type: "tool_use", name: "weather", id: "toolu_fixture_4", input: { Name: "Paris" } },
  ]);
});

it("keeps repeated upstream tool IDs distinct across replies so both results parse", async () => {
  const history = [user("Check the weather")];
  const first = emittedCall((await translate([line(toolDone())])).events);
  const continued = [...history, assistant([first]), completed(first.id)];
  const request = prepare(continued);
  assert.ok(request.ok);
  const second = emittedCall((await translate([line(toolDone())], request.value)).events);
  assert.ok(prepare([...continued, assistant([second]), completed(second.id)]).ok);
});

it("finds a free relay ID when history reserves more IDs than the per-reply block limit", async () => {
  const calls = Array.from({ length: 1025 }, (_, index) => ({
    type: "tool_use", id: `toolu_fixture_${index}`, name: "weather", input: {},
  }));
  const turns = [calls.slice(0, 512), calls.slice(512)];
  const history = [user("Check the weather"), ...turns.flatMap((turn) => [assistant(turn),
    user(turn.map(({ id }) => ({ type: "tool_result", tool_use_id: id, content: "Clear skies" }))),
  ])];
  const request = prepare(history);
  assert.ok(request.ok);
  const reply = await translate([line(done("stop", { message: tools(call(undefined)) }))], request.value);
  const tool = emittedCall(reply.events);
  assert.ok(prepare([...history, assistant([tool]), completed(tool.id)]).ok);
});

it("does not use a tool stop reason when only the request history has tool calls", async () => {
  const first = emittedCall((await translate([line(toolDone())])).events);
  const request = prepare([user("Check the weather"), assistant([first]), completed(first.id)]);
  assert.ok(request.ok);
  const { events } = await translate([line(done())], request.value);
  assert.deepEqual(events.at(-2)?.["delta"], { stop_reason: "end_turn", stop_sequence: null });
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
  for (const tag of ["0.40.23", "0.40.24", "0.40.25", "0.40.26"]) assert.equal(validateOllamaChunk(valid, tag).ok, true);
  assert.deepEqual(validateOllamaChunk(valid, "0.41.0"), { ok: false, error: { code: "bad_reply" } });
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

for (const mode of ["stream", "aggregate"] as const) {
  it(`refuses a cloud model name in ${mode} and does not save thoughts`, async () => {
    const cache = createOllamaThinkingCache();
    const terminal = { ...toolDone(), model: "sample:70b-CLOUD" };
    const { events, failure, aggregate, frames } = await translate([line(thought("private")), line(terminal)],
      { mode, replay: { cache, scope } });
    assert.deepEqual(failure, { code: "cloud_refused" });
    assert.deepEqual(events.map((event) => event["type"]), mode === "stream" ? ["message_start", "error"] : ["message_start"]);
    if (mode === "stream") assert.deepEqual(events.at(-1), cloudReply);
    else {
      const result = aggregate(frames);
      assert.ok(!result.ok);
      assert.deepEqual(proxyErrorToAnthropic(result.error), { status: 400, type: "invalid_request_error" });
    }
    assert.equal(cache.get(scope, "call_abc12345"), undefined);
  });
}

it("refuses a chat reply with an invalid model name", async () => {
  const { events } = await translate([line({ ...toolDone(), model: "invalid model" })]);
  assert.deepEqual(events, [badReply]);
});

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
  const firstThought = "[private-a]";
  const secondThought = "[private-b]";
  const result = await translate([line(thought(firstThought)), line(thought(secondThought)), line(toolDone())], { replay });
  assert.ok(!result.frames.join("").includes("thinking"));
  for (const marker of [firstThought, secondThought]) {
    assert.ok(result.frames.every((frame) => !frame.includes(marker)), `Client frames contain ${marker}`);
  }
  const reply = result.aggregate(result.frames);
  assert.ok(reply.ok && reply.value.kind === "message");
  assert.deepEqual(reply.value.message["content"], [
    { type: "text", text: "Here." },
    { type: "tool_use", name: "weather", id: "call_abc12345", input: { Name: "Paris" } },
  ]);
  assert.deepEqual(cache.get(scope, id), [{ type: "thinking", thinking: "[private-a][private-b]" }]);
  for (const key of ["conversationKey", "canonicalName", "digest"] as const) {
    assert.equal(cache.get({ ...scope, [key]: "different" }, id), undefined);
  }
  const failedCache = createOllamaThinkingCache();
  await translate([line(thought("private")), line(toolDone()), line(chunk("late"))], { replay: { cache: failedCache, scope } });
  assert.equal(failedCache.get(scope, id), undefined);
});

for (const [kind, parts] of [["absent", []], ["over the turn limit", [line(thought("x".repeat(MiB + 1)))]]] as const) {
  it(`isolates replay across different histories when later thoughts are ${kind}`, async () => {
    const cache = createOllamaThinkingCache();
    const shared = [user("Check the weather"), assistant("Which city?")];
    const paris = [...shared, user("Paris")];
    const rome = [...shared, user("Rome")];
    const emit = async (history: readonly object[], thinking: readonly Buffer[]) => {
      const request = prepare(history, true);
      assert.ok(request.ok);
      const built = buildOllamaChat(request.value, evidence, canThink, cache);
      assert.ok(built.ok && built.value.replayScope !== undefined);
      const reply = await translate([...thinking, line(toolDone())],
        { replay: { cache, scope: built.value.replayScope } }, fixtureReplayId);
      assert.equal(reply.events.at(-1)?.["type"], "message_stop");
      return emittedCall(reply.events);
    };
    const first = await emit(paris, [line(thought("private thought"))]);
    const second = await emit(rome, parts);
    const replayed = (history: readonly object[], tool: typeof first) => {
      const request = prepare([...history, assistant([tool]), completed(tool.id)], true);
      assert.ok(request.ok);
      const built = buildOllamaChat(request.value, evidence, canThink, cache);
      assert.ok(built.ok);
      const turn = built.value.body.messages.at(-2);
      assert.ok(turn?.role === "assistant");
      return turn.thinking;
    };
    assert.equal(replayed(rome, second), undefined);
    assert.equal(replayed(paris, first), "private thought");
  });
}

it("keeps replay separate when two replies to the same history reuse a tool ID", async () => {
  const cache = createOllamaThinkingCache();
  const request = prepare([user("Check the weather")], true);
  assert.ok(request.ok);
  const built = buildOllamaChat(request.value, evidence, canThink, cache);
  assert.ok(built.ok && built.value.replayScope !== undefined);
  const options = { replay: { cache, scope: built.value.replayScope } };
  const first = emittedCall((await translate([line(thought("private thought")), line(toolDone())], options)).events);
  const second = emittedCall((await translate([line(toolDone())], options)).events);
  assert.equal(cache.get(options.replay.scope, second.id), undefined);
  assert.deepEqual(cache.get(options.replay.scope, first.id), [{ type: "thinking", thinking: "private thought" }]);
});

it("does not pass a provider ID from the relay replay namespace", async () => {
  const id = "call_replay_abc";
  const { events } = await translate([line(done("stop", { message: tools(call(id)) }))]);
  assert.notEqual(emittedCall(events).id, id);
});

it("drops the whole replay if the raw thinking exceeds 1 MiB", async () => {
  const cache = createOllamaThinkingCache();
  const result = await translate([line(thought("é".repeat(MiB / 2))), line(thought("!")), line(toolDone())],
    { replay: { cache, scope } });
  assert.equal(cache.get(scope, "call_abc12345"), undefined);
  assert.deepEqual(result.warnings, ["thinking_too_large"]);
  assert.equal(result.events.at(-1)?.["type"], "message_stop");
});
