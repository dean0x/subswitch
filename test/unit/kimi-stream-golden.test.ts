import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { it } from "node:test";
import type { KimiThinkingBlock } from "../../src/kimi-request.js";
import { createKimiSseTranslator } from "../../src/kimi-stream.js";
import { GOLDEN_CONVERSATION, GOLDEN_EVENT_BYTES, GOLDEN_MODEL, kimiGolden } from "../fixtures/kimi-golden.js";

for (const fixture of kimiGolden) {
  it(`keeps the Kimi translator golden output for ${fixture.name}`, async () => {
    const writes: [string, readonly KimiThinkingBlock[]][] = [];
    const { parser, translator, diagnostics } = createKimiSseTranslator({
      model: GOLDEN_MODEL, seed: "golden", maxEventBytes: GOLDEN_EVENT_BYTES, maxTurnBytes: 1024,
      conversationKey: GOLDEN_CONVERSATION, putThinking: (key, blocks) => writes.push([key, structuredClone(blocks)]),
    });
    const frames: string[] = [];
    await pipeline(Readable.from([Buffer.from(fixture.upstream)]), parser, translator,
      async (source) => { for await (const frame of source) frames.push(String(frame)); });

    assert.equal(frames.join(""), fixture.wire);
    assert.deepEqual(diagnostics().warnings, fixture.warnings);
    assert.deepEqual(writes, fixture.writes);
  });
}
