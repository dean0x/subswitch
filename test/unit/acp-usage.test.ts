import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { AcpUsageRecorder, estimateUsage, readCounts, usageDelta } from "../../src/acp-usage.js";

it("keeps only complete nonnegative token counters", () => {
  assert.deepEqual(readCounts({ inputTokens: 0, outputTokens: 3, size: 50 }), { inputTokens: 0, outputTokens: 3 });
  for (const sample of [{ size: 50 }, { inputTokens: 1 }, { inputTokens: -1, outputTokens: 0 }, { inputTokens: 0, outputTokens: 1.5 }]) {
    assert.equal(readCounts(sample), undefined);
  }
});

for (const [label, extra, expected] of [
  ["the ACP cache names", { cachedReadTokens: 4, cachedWriteTokens: 5 }, { cacheReadTokens: 4, cacheWriteTokens: 5 }],
  ["the record cache names", { cacheReadTokens: 4, cacheWriteTokens: 5 }, { cacheReadTokens: 4, cacheWriteTokens: 5 }],
  ["both name forms", { cachedReadTokens: 4, cacheReadTokens: 9 }, { cacheReadTokens: 4 }],
  ["null counts", { cachedReadTokens: null, cachedWriteTokens: null, thoughtTokens: null, totalTokens: null }, {}],
  ["a null count beside the other name", { cachedReadTokens: null, cacheReadTokens: 9 }, { cacheReadTokens: 9 }],
  ["invalid counts", { cachedReadTokens: -1, cachedWriteTokens: "5", thoughtTokens: 1.5, totalTokens: 2 ** 60 }, {}],
  ["thought and total counts", { thoughtTokens: 2, totalTokens: 7 }, { thoughtTokens: 2, totalTokens: 7 }],
  ["an unknown field", { privateField: "text" }, {}],
] as const) {
  it(`reads ${label} for a record`, () => {
    const counts = readCounts({ inputTokens: 3, outputTokens: 2, ...extra }, true);
    assert.deepEqual(counts, { inputTokens: 3, outputTokens: 2, ...expected });
    assert.deepEqual(usageDelta({ inputTokens: 0, outputTokens: 0 }, counts), { inputTokens: 3, outputTokens: 2, source: "acp", ...expected });
    assert.equal(readCounts({ inputTokens: null, outputTokens: 2, ...extra }, true), undefined);
  });
}

it("reports a delta only if both counters did not decrease", () => {
  const base = { inputTokens: 3, outputTokens: 2 };
  assert.deepEqual(usageDelta(base, { inputTokens: 8, outputTokens: 2 }), { inputTokens: 5, outputTokens: 0, source: "acp" });
  assert.equal(usageDelta(base, { inputTokens: 2, outputTokens: 3 }), undefined);
  assert.equal(usageDelta(base, { inputTokens: 3, outputTokens: 1 }), undefined);
});

it("rounds up each estimate to four bytes per token", () => {
  assert.deepEqual(estimateUsage(5, 4), { inputTokens: 2, outputTokens: 1, source: "estimate" });
  assert.deepEqual(estimateUsage(0), { inputTokens: 0, outputTokens: 0, source: "estimate" });
});

const profile = { stem: "sample-usage", droppedCode: "sample_dropped", unavailableCode: "sample_unavailable" };
const sample = { model: "sample-model", inputTokens: 0, outputTokens: 2, source: "acp", outcome: "end_turn" } as const;
const stateFolder = async (t: TestContext) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "subswitch-acp-usage-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

it("writes a versioned private record with the supplied file stem", async (t) => {
  const dir = await stateFolder(t);
  const recorder = new AcpUsageRecorder(dir, 1234, { log: () => assert.fail("The append must succeed") }, profile);
  recorder.record(sample);
  await recorder.flush();
  assert.deepEqual(await readdir(dir), ["sample-usage"]);
  const folder = join(dir, "sample-usage", "1234");
  assert.deepEqual(await readdir(folder), ["sample-usage.jsonl"]);
  const path = join(folder, "sample-usage.jsonl");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const line = await readFile(path, "utf8");
  const ts = line.match(/"ts":"([^"]+)"/)?.[1];
  assert.match(ts ?? "", /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.match(line, /"runId":"[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}"/);
  assert.equal(line.replace(/"runId":"[^"]+"/, '"runId":"<id>"'),
    `${JSON.stringify({ v: 1, ts, day: ts?.slice(0, 10), runId: "<id>", ...sample })}\n`);
});

it("drops an over-cap record and logs the supplied event once", async (t) => {
  const dir = await stateFolder(t);
  const events: string[] = [];
  const recorder = new AcpUsageRecorder(dir, 1234, { log: (level, code) => events.push(`${level} ${code}`) }, profile);
  const oversized = { ...sample, model: "m".repeat(1024) };
  recorder.record(oversized);
  recorder.record(oversized);
  await recorder.flush();
  assert.deepEqual(events, ["warn sample_dropped"]);
  assert.deepEqual(await readdir(dir), []);
});

it("does not write through a public destination and logs the supplied event", async (t) => {
  const dir = await stateFolder(t);
  const folder = join(dir, "sample-usage");
  await mkdir(folder, { mode: 0o755 });
  const events: string[] = [];
  const recorder = new AcpUsageRecorder(dir, 1234, { log: (level, code) => events.push(`${level} ${code}`) }, profile);
  recorder.record(sample);
  await recorder.flush();
  assert.deepEqual(events, ["warn sample_unavailable"]);
  assert.deepEqual(await readdir(folder), []);
});
