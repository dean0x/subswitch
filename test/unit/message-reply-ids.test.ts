import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { test } from "node:test";
import { aggregateFrames, createAnthropicSseTranslator, createSseParser } from "../../src/codex-response.js";
import { noopLogger } from "../../src/logger.js";
import { messageFrames, nativeEvents } from "../fixtures/native-messages.js";

const foldedId = (frames: readonly string[]) => {
  const folded = aggregateFrames(frames, "codex");
  assert.ok(folded.ok && folded.value.kind === "message");
  return folded.value.message.id;
};

test("keeps the Codex reply ID in the shared fold", async () => {
  const upstream = await readFile(new URL("../fixtures/response/text-only.sse", import.meta.url));
  const frames: string[] = [];
  await pipeline(Readable.from([upstream]), createSseParser(64 * 1024),
    createAnthropicSseTranslator({ model: "gpt-5.5", logger: noopLogger, providerId: "codex" }), async (source) => {
      for await (const frame of source) frames.push(String(frame));
    });
  assert.match(frames[0] ?? "", /"id":"resp_text1"/);
  assert.equal(foldedId(frames), "resp_text1");
});

test("keeps the Claude reply ID in the shared fold", () => {
  assert.equal(foldedId(messageFrames(nativeEvents())), "msg_fixture");
});
