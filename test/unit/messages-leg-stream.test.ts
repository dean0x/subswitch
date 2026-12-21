import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { it } from "node:test";
import type { MessagesThinkingBlock } from "../../src/messages-leg-request.js";
import { createMessagesSseTranslator } from "../../src/messages-leg-stream.js";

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

const translate = async (events: readonly { readonly type: string }[], maxTurnBytes = 2) => {
  const entries: { key: string; blocks: readonly MessagesThinkingBlock[] }[] = [];
  const options = {
    name: "Example", replyErrors, model: "wire-model", seed: "fixture", maxEventBytes: 1024, maxTurnBytes,
    conversationKey: "conversation", putThinking: (key: string, blocks: readonly MessagesThinkingBlock[]) => entries.push({ key, blocks }),
  };
  const stream = createMessagesSseTranslator(options);
  const frames: string[] = [];
  const sink = new Writable({ objectMode: true, write(frame: string, _encoding, done) { frames.push(frame); done(); } });
  await pipeline(Readable.from(events.map(sse)), stream.parser, stream.translator, sink);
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

it("uses the supplied display name in a protocol error", async () => {
  const { frames } = await translate([start]);
  const error = { type: "error", error: { type: "api_error", message: "Example stream ended before the message was complete" } };

  assert.equal(frames.at(-1), sse(error));
});
