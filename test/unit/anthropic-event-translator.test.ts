import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { it } from "node:test";
import {
  createAnthropicEventTranslator, type AnthropicEvent, type AnthropicEventWarning, type HiddenBlockEvent,
} from "../../src/anthropic-event-translator.js";
import { err, ok } from "../../src/result.js";

it("ends without an error frame when the adapter handles a terminal verdict", async () => {
  const frames: string[] = [];
  const translator = createAnthropicEventTranslator({
    model: "claude-fixture", seed: "fixture", unknownStopReason: "end_turn", decode: () => err(null),
    renderProtocolError: (fault) => `fault: ${fault}`, warn: () => {},
  });
  await pipeline(Readable.from([{}]), translator,
    async (source) => { for await (const frame of source) frames.push(String(frame)); });
  assert.deepEqual(frames, []);
});

const start = { type: "message_start", message: { id: "msg_fixture" } };
const stop = { type: "message_stop" };
const privateStart = { type: "content_block_start", index: 0, content_block: { type: "private" } };

const translate = async (events: readonly AnthropicEvent[], hiddenBlock?: (event: HiddenBlockEvent) => boolean) => {
  const frames: string[] = [];
  const warnings: AnthropicEventWarning[] = [];
  const stops: (string | undefined)[] = [];
  const translator = createAnthropicEventTranslator({
    model: "claude-fixture", seed: "fixture", unknownStopReason: "end_turn",
    decode: (packet: { readonly frame: AnthropicEvent }) => ok(packet.frame),
    ...(hiddenBlock === undefined ? {} : { hiddenBlock }),
    onMessageStop: (id) => stops.push(id),
    warn: (warning) => warnings.push(warning),
    renderProtocolError: (fault) => `fault: ${fault}`,
  });
  await pipeline(Readable.from(events.map((frame) => ({ frame }))), translator,
    async (source) => { for await (const frame of source) frames.push(String(frame)); });
  return { frames, warnings, stops };
};

const sse = (frame: AnthropicEvent): string => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`;

it("renumbers block starts, deltas and stops by arrival order", async () => {
  const text = { type: "text", text: "" };
  const tool = { type: "tool_use", id: "toolu_fixture", name: "Read", input: {} };
  const textDelta = { type: "text_delta", text: "Read the file." };
  const toolDelta = { type: "input_json_delta", partial_json: '{"path":"fixture.txt"}' };
  const { frames, stops } = await translate([start, privateStart,
    { type: "content_block_start", index: 9, content_block: { ...text, extra: "private" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 4, content_block: tool },
    { type: "content_block_delta", index: 9, delta: { ...textDelta, extra: "private" } },
    { type: "content_block_stop", index: 9 },
    { type: "content_block_delta", index: 4, delta: toolDelta },
    { type: "content_block_stop", index: 4 }, stop,
  ], (event) => event.kind !== "start" || event.block["type"] === "private");

  assert.deepEqual(stops, ["toolu_fixture"]);
  assert.deepEqual(frames.slice(1, -1), [
    sse({ type: "content_block_start", index: 0, content_block: text }),
    sse({ type: "content_block_start", index: 1, content_block: tool }),
    sse({ type: "content_block_delta", index: 0, delta: textDelta }),
    sse({ type: "content_block_stop", index: 0 }),
    sse({ type: "content_block_delta", index: 1, delta: toolDelta }),
    sse({ type: "content_block_stop", index: 1 }),
  ]);
});

const rejectedStarts = [
  ["a private block without an adapter", privateStart, "unsupported_block"],
  ["an index at the block limit", {
    type: "content_block_start", index: 1024, content_block: { type: "text", text: "" },
  }, "invalid_block_index"],
  ["a tool input that cannot serialize", {
    type: "content_block_start", index: 0,
    // BigInt makes serialization fail independently of the runtime's JSON depth limit.
    content_block: { type: "tool_use", id: "toolu_fixture", name: "Read", input: { offset: 1n } },
  }, "unsupported_block"],
] as const;

for (const [name, block, fault] of rejectedStarts) {
  it(`refuses ${name} without a completion callback`, async () => {
    const { frames, stops } = await translate([start, block, stop]);
    assert.deepEqual(frames.slice(1), [`fault: ${fault}`]);
    assert.deepEqual(stops, []);
  });
}

it("stops if the adapter refuses a private delta or stop", async () => {
  for (const [event, fault] of [
    [{ type: "content_block_delta", index: 0, delta: { type: "private", text: "private" } }, "unsupported_delta"],
    [{ type: "content_block_stop", index: 0 }, "block_not_open"],
  ] as const) {
    const { frames, stops } = await translate([start, privateStart, event, stop], (part) => part.kind === "start");
    assert.deepEqual(frames.slice(1), [`fault: ${fault}`]);
    assert.deepEqual(stops, []);
  }
});

it("maps an unknown stop reason and emits no frame after message_stop", async () => {
  const { frames, warnings, stops } = await translate([start,
    { type: "message_delta", delta: { stop_reason: "fixture_reason", stop_sequence: 15 } },
    stop, { type: "ping" }, stop,
  ]);

  assert.deepEqual(stops, [undefined]);
  assert.deepEqual({ tail: frames.slice(1), warnings }, {
    tail: [sse({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: {} }), sse(stop)],
    warnings: ["unknown_stop_reason"],
  });
});

it("refuses message_stop while a visible block is open", async () => {
  const { frames, stops } = await translate([start,
    { type: "content_block_start", index: 8, content_block: { type: "text", text: "" } },
    stop, { type: "content_block_stop", index: 8 }, stop,
  ]);

  assert.deepEqual(frames.slice(2), ["fault: open_block"]);
  assert.deepEqual(stops, []);
});

it("defaults start token counts and emits only known valid usage counts", async () => {
  const { frames } = await translate([
    { type: "message_start", message: { id: "msg_fixture", usage: {
      output_tokens: -1, cache_creation_input_tokens: 2, cache_read_input_tokens: "3", extra_tokens: 4,
    } } },
    { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: {
      input_tokens: Number.MAX_SAFE_INTEGER + 1, output_tokens: 7, cache_creation_input_tokens: 2.5,
      cache_read_input_tokens: 0, extra_tokens: 9,
    } }, stop,
  ]);

  assert.deepEqual(frames.slice(0, 2), [
    sse({ type: "message_start", message: {
      id: "msg_fixture", type: "message", role: "assistant", model: "claude-fixture", content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 2 },
    } }),
    sse({ type: "message_delta", delta: { stop_reason: "max_tokens", stop_sequence: null },
      usage: { output_tokens: 7, cache_read_input_tokens: 0 } }),
  ]);
});
