import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { it } from "node:test";
import { createAnthropicEventTranslator, type AnthropicEvent, type AnthropicEventWarning } from "../../src/anthropic-event-translator.js";
import { ok } from "../../src/result.js";

const start = { type: "message_start", message: { id: "msg_fixture" } };
const stop = { type: "message_stop" };

const translate = async (events: readonly AnthropicEvent[]) => {
  const frames: string[] = [];
  const warnings: AnthropicEventWarning[] = [];
  const translator = createAnthropicEventTranslator({
    model: "claude-fixture", seed: "fixture",
    decode: (packet: { readonly frame: AnthropicEvent }) => ok(packet.frame),
    hiddenBlock: (event) => event.kind !== "start" || event.block["type"] === "private",
    warn: (warning) => warnings.push(warning),
    renderProtocolError: (fault) => `fault: ${fault}`,
  });
  await pipeline(Readable.from(events.map((frame) => ({ frame }))), translator,
    async (source) => { for await (const frame of source) frames.push(String(frame)); });
  return { frames, warnings };
};

const sse = (frame: AnthropicEvent): string => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`;

it("renumbers block starts, deltas and stops by arrival order", async () => {
  const text = { type: "text", text: "" };
  const tool = { type: "tool_use", id: "toolu_fixture", name: "Read", input: {} };
  const textDelta = { type: "text_delta", text: "Read the file." };
  const toolDelta = { type: "input_json_delta", partial_json: '{"path":"fixture.txt"}' };
  const { frames } = await translate([start,
    { type: "content_block_start", index: 0, content_block: { type: "private" } },
    { type: "content_block_start", index: 9, content_block: text },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 4, content_block: tool },
    { type: "content_block_delta", index: 9, delta: textDelta },
    { type: "content_block_stop", index: 9 },
    { type: "content_block_delta", index: 4, delta: toolDelta },
    { type: "content_block_stop", index: 4 }, stop,
  ]);

  assert.deepEqual(frames.slice(1, -1), [
    sse({ type: "content_block_start", index: 0, content_block: text }),
    sse({ type: "content_block_start", index: 1, content_block: tool }),
    sse({ type: "content_block_delta", index: 0, delta: textDelta }),
    sse({ type: "content_block_stop", index: 0 }),
    sse({ type: "content_block_delta", index: 1, delta: toolDelta }),
    sse({ type: "content_block_stop", index: 1 }),
  ]);
});

it("maps an unknown stop reason and emits no frame after message_stop", async () => {
  const { frames, warnings } = await translate([start,
    { type: "message_delta", delta: { stop_reason: "fixture_reason", stop_sequence: 15 } },
    stop, { type: "ping" }, stop,
  ]);

  assert.deepEqual({ tail: frames.slice(1), warnings }, {
    tail: [sse({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: {} }), sse(stop)],
    warnings: ["unknown_stop_reason"],
  });
});

it("refuses message_stop while a visible block is open", async () => {
  const { frames } = await translate([start,
    { type: "content_block_start", index: 8, content_block: { type: "text", text: "" } },
    stop, { type: "content_block_stop", index: 8 }, stop,
  ]);

  assert.deepEqual(frames.slice(2), ["fault: open_block"]);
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
