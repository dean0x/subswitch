import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { it } from "node:test";
import { aggregateFrames } from "../../src/codex-response.js";
import { loadConfig } from "../../src/config.js";
import { KIMI_REPLY_ERRORS } from "../../src/kimi-stream.js";
import type { MessagesThinkingBlock } from "../../src/messages-leg-request.js";
import { createMessagesSseTranslator, type MessagesStreamOptions } from "../../src/messages-leg-stream.js";

const replyErrors = {
  invalid_request_error: "Invalid request.", authentication_error: "Sign-in refused.",
  permission_error: "Access refused.", not_found_error: "Model not found.",
  request_too_large: "Request too large.", rate_limit_error: "Rate limit reached.", api_error: "Upstream failed.",
};
const start = { type: "message_start", message: { id: "msg_fixture", model: "upstream", other: "omit" } };
const thinking = { type: "thinking", thinking: "é" } as const;
const tool = { type: "tool_use", id: "tool-first", name: "Read", input: {} };
const turn = [
  start,
  { type: "content_block_start", index: 0, content_block: thinking },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { ...tool, other: "omit" } },
  { type: "content_block_stop", index: 1 },
];
const stop = { type: "message_stop" };
const sse = <T extends { readonly type: string }>(data: T): string => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;

type Event = { readonly type: string; readonly [key: string]: unknown };

type StreamPolicy = Pick<MessagesStreamOptions, "unknownStopReason" | "errorFrame" | "onErrorReply"> &
  Partial<Pick<MessagesStreamOptions, "name" | "replyErrors" | "maxEventBytes">>;

const config = loadConfig({ configPath: "fixture", env: {}, readFile: () => '{"providers":{"kimi":{}}}' });
assert.ok(config.ok && config.value.config.providers.kimi);
const kimi = config.value.config.providers.kimi;
const kimiPolicy = { name: "Kimi", replyErrors: KIMI_REPLY_ERRORS, unknownStopReason: "end_turn",
  maxEventBytes: kimi.maxSseEventBytes } as const;

const translate = async (events: readonly Event[] | string, maxTurnBytes = 2, policy: StreamPolicy = { unknownStopReason: "end_turn" }) => {
  const entries: { key: string; blocks: readonly MessagesThinkingBlock[] }[] = [];
  const options = {
    name: "Example", replyErrors, model: "wire-model", seed: "fixture", maxEventBytes: 1024, maxTurnBytes,
    conversationKey: "conversation", putThinking: (key: string, blocks: readonly MessagesThinkingBlock[]) => entries.push({ key, blocks }),
    ...policy,
  };
  const stream = createMessagesSseTranslator(options);
  const frames: string[] = [];
  const sink = new Writable({ objectMode: true, write(frame: string, _encoding, done) { frames.push(frame); done(); } });
  const chunks = typeof events === "string" ? [Buffer.from(events)] : events.map(sse);
  await pipeline(Readable.from(chunks), stream.parser, stream.translator, sink);
  return { frames, entries, warnings: stream.diagnostics().warnings };
};

it("rebuilds and renumbers visible frames and caches the completed tool turn", async () => {
  const { frames, entries } = await translate([...turn, stop]);

  assert.deepEqual(frames, [
    sse({ ...start, message: {
      id: "msg_fixture", type: "message", role: "assistant", model: "wire-model", content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 },
    } }),
    sse({ type: "content_block_start", index: 0, content_block: tool }),
    sse({ type: "content_block_stop", index: 0 }),
    sse(stop),
  ]);
  assert.deepEqual(entries, [{ key: "conversation|tool-first", blocks: [thinking] }]);
});

it("does not cache thinking when a message stops with its tool block open", async () => {
  const { entries, frames } = await translate([...turn.slice(0, -1), stop]);

  assert.deepEqual(entries, []);
  assert.match(frames.at(-1) ?? "", /^event: error\n/);
});

it("drops cached thinking which exceeds the turn limit in UTF-8 bytes", async () => {
  const { entries, warnings } = await translate([...turn, stop], 1);

  assert.deepEqual(entries, []);
  assert.deepEqual(warnings, ["thinking_too_large"]);
});

it("replaces upstream error text with the supplied reply text", async () => {
  const error = { type: "error", error: { type: "rate_limit_error", message: "private upstream detail" } };
  const { frames } = await translate([error]);

  assert.deepEqual(frames, [sse({ ...error, error: { type: "rate_limit_error", message: "Rate limit reached." } })]);
});

it("uses only the mapped error text and reports one decision for the terminal frame", async () => {
  const decisions: unknown[] = [];
  const decision = { status: 429, headers: { "x-should-retry": "false" } };
  const error = { type: "error", error: { type: "api_error", message: "private upstream detail" }, code: 1308 };
  const { frames } = await translate([start, error, { ...error, code: 1302 }, stop], 2, {
    unknownStopReason: "error",
    errorFrame: (data) => data["code"] === 1308
      ? { type: "rate_limit_error", text: "Plan limit reached.", decision }
      : { type: "rate_limit_error", text: "Rate limit reached.", decision: { status: 429 } },
    onErrorReply: (reply) => decisions.push(reply),
  });

  assert.deepEqual(frames.slice(1), [sse({ type: "error", error: { type: "rate_limit_error", message: "Plan limit reached." } })]);
  assert.deepEqual(decisions, [{ ...decision, type: "rate_limit_error", message: "Plan limit reached." }]);
});

it("uses the fixed fallback text when the error mapper finds no match", async () => {
  const decisions: unknown[] = [];
  const error = { type: "error", error: { type: "rate_limit_error", message: "private upstream detail" } };
  const { frames } = await translate([error], 2, {
    unknownStopReason: "error", errorFrame: () => undefined, onErrorReply: (reply) => decisions.push(reply),
  });

  assert.deepEqual(frames, [sse({ type: "error", error: { type: "api_error", message: "Upstream failed." } })]);
  assert.deepEqual(decisions, []);
});

it("uses the supplied display name in a protocol error", async () => {
  const { frames } = await translate([start]);
  const error = { type: "error", error: { type: "api_error", message: "Example stream ended before the message was complete" } };

  assert.equal(frames.at(-1), sse(error));
});

const messageStart: Event = { type: "message_start", message: {
  id: "msg_fixture", type: "message", role: "assistant", model: "upstream", content: [],
  stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1, note: "dropped" },
} };
const thinkingBlock = (index: number, thought: string, signature: string): Event[] => [
  { type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: thought } },
  { type: "content_block_delta", index, delta: { type: "signature_delta", signature } },
  { type: "content_block_stop", index },
];
const textBlock = (index: number, text: string): Event[] => [
  { type: "content_block_start", index, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index, delta: { type: "text_delta", text } },
  { type: "content_block_stop", index },
];
const finish = (stopReason = "end_turn"): Event[] => [
  { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 30 } },
  stop,
];
it("refuses an unknown stop reason without its upstream text or a completion frame", async () => {
  const { frames, entries, warnings } = await translate([...turn, ...finish("private stop reason")], 2, {
    unknownStopReason: "error",
  });

  assert.deepEqual(frames.slice(3), [sse({ type: "error", error: {
    type: "api_error", message: "Example stream contained an unknown stop reason",
  } })]);
  assert.deepEqual(entries, []);
  assert.deepEqual(warnings, ["unknown_stop_reason"]);
});

const payloads = (frames: readonly string[]): Event[] =>
  frames.map((frame) => JSON.parse(frame.split("\ndata: ")[1] ?? "") as Event);
const folded = (frames: readonly string[]) => {
  const result = aggregateFrames(frames, "gemini");
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
};
const assertFailure = (frames: readonly string[], message: string) => {
  assert.deepEqual(folded(frames), { kind: "error", errorType: "api_error", message });
  assert.match(frames.at(-1) ?? "", /^event: error\n/);
};

it("names the canonical model in message_start and passes ping frames", async () => {
  const { frames } = await translate([messageStart, { type: "ping" }, ...textBlock(0, "hello"), ...finish()]);
  const [start, ping] = payloads(frames);
  assert.deepEqual(start, { type: "message_start", message: {
    id: "msg_fixture", type: "message", role: "assistant", model: "wire-model", content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 },
  } });
  assert.deepEqual(ping, { type: "ping" });
});

it("keeps no thinking above the turn byte bound and reports it", async () => {
  const toolTurn = [messageStart, { type: "ping" },
    ...thinkingBlock(0, "upstream thought", "upstream signature"), ...textBlock(1, "I will read it"),
    { type: "content_block_start", index: 2, content_block: { type: "redacted_thinking", data: "upstream redaction" } },
    { type: "content_block_stop", index: 2 },
    { type: "content_block_start", index: 3, content_block: tool },
    { type: "content_block_delta", index: 3, delta: { type: "input_json_delta", partial_json: '{"path":"a"}' } },
    { type: "content_block_stop", index: 3 }, ...finish("tool_use"),
  ];
  const { frames, entries, warnings } = await translate(toolTurn, 8);
  assert.deepEqual(entries, []);
  assert.deepEqual(warnings, ["thinking_too_large"]);
  assert.equal(folded(frames).kind, "message");
});

it("fails closed on a content block type that the client can not take", async () => {
  const { frames } = await translate([messageStart,
    { type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: "srv_1", name: "web_search", input: {} } },
    ...finish()]);
  assertFailure(frames, "Example stream contained an unsupported content block");
});

it("fails closed when the stream ends early or a block is still open", async () => {
  const truncated = await translate([messageStart, ...textBlock(0, "partial")], kimi.reasoningCache.maxTurnBytes, kimiPolicy);
  assertFailure(truncated.frames, "Kimi stream ended before the message was complete");
  assert.equal(payloads(truncated.frames).filter(frame => frame.type === "error").length, 1);
  assert.ok(Buffer.byteLength(truncated.frames.at(-1) ?? "") < kimi.maxSseEventBytes);
  const open = await translate([messageStart, ...textBlock(0, "partial").slice(0, 2), ...finish()]);
  assertFailure(open.frames, "Example stream ended with an open content block");
});

it("fails closed on data that is not JSON or a stream that does not start with message_start", async () => {
  assertFailure((await translate("event: message_start\ndata: {not json\n\n")).frames, "Example stream contained data that is not JSON");
  assertFailure((await translate(textBlock(0, "early"))).frames, "Example stream did not start with message_start");
});

const invalidIndex = "Example stream contained an invalid content block index";
const failureCases = [
  ["fails closed on a second message_start", [messageStart], "Example stream contained a second message_start"],
  ["fails closed on a negative block index", textBlock(-1, "invalid"), invalidIndex],
  ["fails closed on a reused text block index", [...textBlock(0, "first"), ...textBlock(0, "second")], invalidIndex],
  ["fails closed when a text block reuses a hidden index", [
    ...thinkingBlock(0, "hidden thought", "hidden signature"), ...textBlock(0, "visible"),
  ], invalidIndex],
  ["fails closed on a stop for a closed block", [
    ...textBlock(0, "done"), { type: "content_block_stop", index: 0 },
  ], "Example stream closed a content block that is not open"],
] as const;

for (const [name, events, message] of failureCases) {
  it(name, async () => {
    const { frames } = await translate([messageStart, ...events, ...finish()]);
    assertFailure(frames, message);
  });
}

it("fails closed on a complete event above the byte limit without sending its text", async () => {
  const chars = kimi.maxSseEventBytes / 2;
  const text = "é".repeat(chars);
  const control = await translate([messageStart, ...textBlock(0, "a".repeat(chars)), ...finish()],
    kimi.reasoningCache.maxTurnBytes, kimiPolicy);
  assert.equal(folded(control.frames).kind, "message");
  const { frames } = await translate([messageStart, ...textBlock(0, text), ...finish()],
    kimi.reasoningCache.maxTurnBytes, kimiPolicy);
  assertFailure(frames, "Kimi stream exceeded the event byte limit");
  assert.equal(payloads(frames).some(frame => frame.type === "content_block_delta" || frame.type === "message_stop"), false);
  assert.ok(Buffer.byteLength(frames.at(-1) ?? "") < kimi.maxSseEventBytes);
});

it("fails closed on an event with no JSON type", async () => {
  const { frames } = await translate(`${sse(messageStart)}event: ping\ndata: {}\n\n${finish().map(sse).join("")}`);
  assertFailure(frames, "Example stream contained an event without a type");
});

it("omits an unknown event and reports unknown_event without a terminal error", async () => {
  const { frames, warnings } = await translate([messageStart, { type: "fixture_unknown_event" }, ...finish()]);
  assert.deepEqual(warnings, ["unknown_event"]);
  assert.deepEqual(payloads(frames).map((event) => event.type), ["message_start", "message_delta", "message_stop"]);
});
