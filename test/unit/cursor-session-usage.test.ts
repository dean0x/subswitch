import assert from "node:assert/strict";
import { it } from "node:test";
import { estimateUsage } from "../../src/acp-usage.js";
import { createCursorSessionUsage } from "../../src/cursor-session-usage.js";

const counts = (input: number, output: number, cacheRead = 0, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite });
const NONE = estimateUsage(0);
/** A chat with 40 bytes of tools and a first prompt of 400 bytes. */
const started = (carried = 0) => {
  const usage = createCursorSessionUsage(40, carried);
  usage.expectPrompt();
  const begin = usage.reply(estimateUsage(400));
  usage.startRun(400);
  return { usage, begin };
};

it("estimates the first reply from the prompt and the tools", () => {
  const { usage, begin } = started();
  assert.deepEqual(begin, { inputTokens: 110, outputTokens: 0, source: "estimate" });
  assert.deepEqual(usage.reply(NONE), begin);
});

it("subtracts the cache reads and the cache writes from the input of the record", () => {
  const { usage } = started();
  usage.counted(1, counts(100, 10, 40, 5));
  usage.endRun(true);
  assert.deepEqual(usage.final(NONE), { inputTokens: 55, outputTokens: 10, cacheReadTokens: 40, cacheWriteTokens: 5, source: "acp" });
  assert.equal(usage.spent(), 70);
});

for (const place of ["step", "total"] as const) {
  it(`gives an estimate for a negative input in the ${place} count`, () => {
    const { usage } = started();
    usage.counted(1, place === "step" ? counts(40, 10, 40, 1) : counts(100, 10));
    usage.endRun(true, place === "total" ? counts(40, 10, 40, 1) : undefined);
    const { inputTokens, source } = usage.final(NONE);
    assert.deepEqual([inputTokens, source], [0, "estimate"]);
  });
}

it("gives an estimate when one of two counts is negative and the sum is not", () => {
  const { usage } = started();
  usage.counted(1, counts(100, 10));
  usage.counted(2, counts(40, 10, 40, 1));
  usage.endRun(true);
  const { inputTokens, source } = usage.final(NONE);
  assert.deepEqual([inputTokens, source], [99, "estimate"]);
});

it("adds the counts of all model steps, and uses a total in place of the sum", () => {
  for (const total of [undefined, counts(500, 50, 100, 10)]) {
    const { usage } = started();
    usage.counted(1, counts(100, 10));
    usage.startStep(2);
    usage.visible(8);
    usage.finishStep(2);
    usage.answered(20);
    usage.counted(2, counts(120, 12));
    usage.counted(3, counts(130, 13));
    usage.endRun(true, total);
    const { inputTokens, outputTokens, source } = usage.final(NONE);
    assert.deepEqual([inputTokens, outputTokens, source], total === undefined ? [350, 35, "acp"] : [390, 50, "acp"]);
  }
});

it("gives an estimate when the count of one step is absent", () => {
  const { usage } = started();
  usage.startStep(1);
  usage.visible(8);
  usage.finishStep(1);
  usage.answered(20);
  usage.counted(2, counts(120, 12));
  usage.endRun(true);
  assert.equal(usage.final(NONE).source, "estimate");
});

it("gives an estimate when output came after the last count, or when the run did not complete", () => {
  for (const completed of [true, false]) {
    const { usage } = started();
    usage.counted(1, counts(100, 10));
    if (completed) usage.visible(9);
    usage.endRun(completed);
    assert.deepEqual(usage.final(NONE), { inputTokens: 100, outputTokens: completed ? 13 : 10, cacheReadTokens: 0, cacheWriteTokens: 0, source: "estimate" });
  }
});

it("gives an estimate when the model call after an answer has no count", () => {
  const { usage } = started();
  usage.startStep(1);
  usage.visible(8);
  usage.finishStep(1);
  usage.answered(20);
  usage.counted(1, counts(100, 10));
  usage.endRun(true);
  assert.deepEqual(usage.final(NONE), { inputTokens: 105, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, source: "estimate" });
});

it("estimates a run with no count from all its bytes, hidden thinking included", () => {
  const { usage } = started();
  usage.visible(40);
  usage.hidden(80);
  usage.endRun(true);
  assert.deepEqual(usage.final(NONE), { inputTokens: 110, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0, source: "estimate" });
});

it("uses the count of an older step for the context, but not for the output of the reply", () => {
  const { usage } = started();
  usage.startStep(1);
  usage.visible(400);
  usage.hidden(40);
  usage.finishStep(1);
  // The engine reads the last numbers of the tool reply after the window closes.
  assert.deepEqual(usage.reply(estimateUsage(400, 400)), { inputTokens: 220, outputTokens: 110, source: "estimate" });
  // Then it reads the first numbers of the next reply, before the results are here.
  assert.deepEqual(usage.reply(estimateUsage(80)), { inputTokens: 240, outputTokens: 0, source: "estimate" });
  usage.answered(80);
  assert.deepEqual(usage.reply(estimateUsage(80)), { inputTokens: 240, outputTokens: 0, source: "estimate" });
  usage.counted(1, counts(1_000, 100, 900, 50));
  assert.deepEqual(usage.reply(estimateUsage(80)), { inputTokens: 1_120, outputTokens: 0, source: "estimate" });
  usage.visible(40);
  assert.deepEqual(usage.reply(estimateUsage(80, 40)), { inputTokens: 1_130, outputTokens: 10, source: "estimate" });
  usage.counted(2, counts(1_120, 9));
  assert.deepEqual(usage.reply(estimateUsage(80, 40)), { inputTokens: 1_129, outputTokens: 9, source: "acp" });
});

it("keeps the context and the total of the chat for the next prompt", () => {
  const { usage } = started(1_000);
  usage.counted(1, counts(100, 10, 40));
  usage.endRun(true);
  assert.equal(usage.spent(), 1_070);
  usage.expectPrompt();
  assert.deepEqual(usage.reply(estimateUsage(40)), { inputTokens: 120, outputTokens: 0, source: "estimate" });
  usage.startRun(40);
  assert.equal(usage.spent(), 1_080);
  usage.counted(1, counts(121, 4));
  usage.endRun(true);
  assert.equal(usage.spent(), 1_195);
  assert.equal(usage.runOutput(), 4);
});
