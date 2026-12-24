import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it, type TestContext } from "node:test";
import {
  CursorUsageRecorder, cursorUsageRecordSchema, estimateCursorUsage, sumCursorUsage, toCursorUsage,
} from "../../src/cursor-usage.js";

const NOW = Date.parse("2026-11-29T23:59:59.999-03:00");
const RUN_ID = "981835b2-3b36-44e4-8d9c-d2859eeca2f0";
const result = {
  model: "composer-2.5", inputTokens: 71, outputTokens: 17, cacheReadTokens: 81, cacheWriteTokens: 7,
  source: "result", outcome: "end_turn",
} as const;
const expected = { v: 1, ts: "2026-11-30T02:59:59.999Z", day: "2026-11-30", ...result };

async function fixture(t: TestContext, randomUUID?: () => string) {
  const stateDir = await mkdtemp(join(tmpdir(), "subswitch-cursor-usage-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const events: unknown[] = [];
  const recorder = new CursorUsageRecorder(stateDir, 4317, { log: (...args) => { events.push(args); } }, {
    now: () => NOW, ...(randomUUID && { randomUUID }),
  });
  return { stateDir, file: join(stateDir, "cursor-usage", "4317", "cursor-usage.jsonl"), recorder, events };
}

async function records(file: string) {
  const lines = (await readFile(file, "utf8")).trimEnd().split("\n");
  return lines.map((line) => {
    const value: unknown = JSON.parse(line);
    const record = cursorUsageRecordSchema.parse(value);
    assert.deepEqual(record, value);
    return record;
  });
}

it("writes one closed record per run at the port path with UTC time and distinct UUIDs", async (t) => {
  const { recorder, file, events } = await fixture(t);
  const withPrivateFields = { ...result, prompt: "private prompt", chatId: "private chat", path: "private path", account: "private account" };
  recorder.record(withPrivateFields);
  recorder.record(result);
  await recorder.flush();

  const written = await records(file);
  assert.equal(written.length, 2);
  const [first, second] = written;
  assert.ok(first && second);
  const uuid = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/;
  assert.match(first.runId, uuid);
  assert.match(second.runId, uuid);
  assert.notEqual(first.runId, second.runId);
  assert.deepEqual(first, { ...expected, runId: first.runId });
  assert.deepEqual(second, { ...expected, runId: second.runId });
  assert.deepEqual(events, []);
});

it("requires a UUID in a usage line", () => {
  assert.equal(cursorUsageRecordSchema.safeParse({ ...expected, runId: RUN_ID }).success, true);
  assert.equal(cursorUsageRecordSchema.safeParse(expected).success, false);
  assert.equal(cursorUsageRecordSchema.safeParse({ ...expected, runId: "not-a-uuid" }).success, false);
});

it("refuses an extra key in a usage line", () => {
  assert.equal(cursorUsageRecordSchema.safeParse({ ...expected, runId: RUN_ID, key: "extra" }).success, false);
});

it("does not write invalid model IDs or counts", async (t) => {
  const { recorder, file } = await fixture(t);
  recorder.record({ ...result, model: "cursor:composer-2.5" });
  recorder.record({ ...result, inputTokens: -1 });
  recorder.record(result);
  await recorder.flush();

  const written = await records(file);
  assert.equal(written.length, 1);
  assert.equal(written[0]?.model, "composer-2.5");
  assert.equal(written[0]?.inputTokens, 71);
});

it("writes the estimate and its outcome with the injected run ID", async (t) => {
  const { recorder, file } = await fixture(t, () => RUN_ID);
  const counts = estimateCursorUsage({ promptBytes: 21, outputTokens: 7 });
  recorder.record({ ...counts, model: "composer-2.5", source: "estimate", outcome: "stopped" });
  await recorder.flush();

  assert.deepEqual(await records(file), [{ ...expected, runId: RUN_ID, inputTokens: 6, outputTokens: 7,
    cacheReadTokens: 0, cacheWriteTokens: 0, source: "estimate", outcome: "stopped" }]);
});

it("refuses a symlink in the usage folder path and warns once", async (t) => {
  const { stateDir, recorder, events } = await fixture(t);
  const alternate = join(stateDir, "alternate");
  await mkdir(alternate, { mode: 0o700 });
  await symlink(alternate, join(stateDir, "cursor-usage"), "dir");

  recorder.record(result);
  recorder.record(result);
  await recorder.flush();

  assert.deepEqual(await readdir(alternate), []);
  assert.deepEqual(events, [["warn", "cursor_usage_recording_unavailable"]]);
});

it("does not append to an active usage file with mode 0700", async (t) => {
  const { file, recorder } = await fixture(t);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, "keep\n", { mode: 0o600 });
  await chmod(file, 0o700);

  recorder.record(result);
  await recorder.flush();

  assert.equal(await readFile(file, "utf8"), "keep\n");
});

it("fits the 2 MiB usage cap and retains the newest eight files", async (t) => {
  const { file, recorder, events } = await fixture(t, () => RUN_ID);
  recorder.record(result);
  await recorder.flush();

  const directory = dirname(file);
  const cap = 2 * 1024 * 1024;
  const lineBytes = (await stat(file)).size;
  const archives = Array.from({ length: 7 }, (_, index) => `cursor-usage.${index + 1}.jsonl`);
  for (const name of archives) await writeFile(join(directory, name), name, { mode: 0o600 });

  await truncate(file, cap - lineBytes);
  recorder.record(result);
  await recorder.flush();
  assert.equal((await stat(file)).size, cap);

  await truncate(file, cap - lineBytes + 1);
  recorder.record(result);
  await recorder.flush();

  assert.deepEqual((await readdir(directory)).sort(), [...archives, "cursor-usage.jsonl"]);
  assert.equal((await stat(join(directory, "cursor-usage.1.jsonl"))).size, cap - lineBytes + 1);
  assert.equal(await readFile(join(directory, "cursor-usage.7.jsonl"), "utf8"), "cursor-usage.6.jsonl");
  assert.deepEqual(await records(file), [{ ...expected, runId: RUN_ID }]);
  assert.deepEqual(events, []);
});

it("uses the Cursor dropped warning code when the queue is full", async (t) => {
  const { recorder, events } = await fixture(t);
  for (let index = 0; index < 34; index++) recorder.record(result);
  await recorder.flush();

  assert.deepEqual(events, [["warn", "cursor_usage_recording_dropped"]]);
});

it("adds input, output and cache-write tokens but not cache-read tokens", () => {
  assert.equal(sumCursorUsage(result), 95);
});

it("adds workspace bytes and the harness cost only for a new chat", () => {
  assert.deepEqual(estimateCursorUsage({ promptBytes: 13, outputTokens: 3,
    newChat: { agentsBytes: 5, toolFileBytes: 2 } }), {
    inputTokens: 8005, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
  });
});

it("maps each engine sample to a source and an outcome of the usage file", () => {
  const sample = { model: "composer-2.5", inputTokens: 71, outputTokens: 17, cacheReadTokens: 81, cacheWriteTokens: 7, source: "acp" } as const;
  for (const [outcome, expectedOutcome] of [
    ["end_turn", "end_turn"], ["max_tokens", "max_tokens"], ["cancelled", "stopped"], ["refusal", "error"], ["error", "error"],
  ] as const) {
    assert.deepEqual(toCursorUsage({ ...sample, outcome }), { ...result, outcome: expectedOutcome });
  }
  assert.deepEqual(toCursorUsage({ model: "composer-2.5", inputTokens: 3, outputTokens: 0, source: "estimate", outcome: "end_turn" }),
    { ...result, inputTokens: 3, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, source: "estimate" });
});
