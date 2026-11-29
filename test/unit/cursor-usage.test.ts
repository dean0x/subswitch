import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import {
  CursorUsageRecorder, cursorUsageRecordSchema, estimateCursorUsage, sumCursorUsage,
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
  const root = join(stateDir, "cursor-usage");
  const directory = join(root, "4317");
  return { stateDir, root, directory, file: join(directory, "cursor-usage.jsonl"), recorder, events };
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

it("adds input, output and cache-write tokens but not cache-read tokens", () => {
  assert.equal(sumCursorUsage(result), 95);
});

it("adds workspace bytes and the harness cost only for a new chat", () => {
  assert.deepEqual(estimateCursorUsage({ promptBytes: 13, outputTokens: 3,
    newChat: { agentsBytes: 5, toolFileBytes: 2 } }), {
    inputTokens: 8005, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0,
  });
});

it("creates the usage folders and file with private modes", async (t) => {
  const { root, directory, file, recorder } = await fixture(t);
  recorder.record(result);
  await recorder.flush();

  assert.equal((await lstat(root)).mode & 0o7777, 0o700);
  assert.equal((await lstat(directory)).mode & 0o7777, 0o700);
  assert.equal((await lstat(file)).mode & 0o7777, 0o600);
});

it("fits an exact 2 MiB boundary and retains only eight files after rotation", async (t) => {
  const { directory, file, recorder } = await fixture(t, () => RUN_ID);
  const fileBytes = 2 * 1024 * 1024;
  const lineBytes = Buffer.byteLength(JSON.stringify({ ...expected, runId: RUN_ID }) + "\n");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const active = await open(file, "wx", 0o600);
  try { await active.truncate(fileBytes - lineBytes); }
  finally { await active.close(); }
  for (let slot = 1; slot <= 7; slot++) {
    await writeFile(join(directory, `cursor-usage.${slot}.jsonl`), `slot ${slot}`, { mode: 0o600 });
  }

  recorder.record(result);
  await recorder.flush();
  assert.equal((await lstat(file)).size, fileBytes);
  recorder.record(result);
  await recorder.flush();

  assert.equal((await readdir(directory)).length, 8);
  assert.equal((await lstat(join(directory, "cursor-usage.1.jsonl"))).size, fileBytes);
  assert.equal(await readFile(join(directory, "cursor-usage.7.jsonl"), "utf8"), "slot 6");
  assert.deepEqual(await records(file), [{ ...expected, runId: RUN_ID }]);
});

it("returns at once and warns once when more than 32 records are queued", async (t) => {
  const { recorder, file, events } = await fixture(t);
  for (let index = 0; index < 34; index++) {
    assert.equal(recorder.record({ ...result, inputTokens: index }), undefined);
  }
  assert.deepEqual(events, [["warn", "cursor_usage_recording_dropped"]]);
  await recorder.flush();
  recorder.record({ ...result, inputTokens: 34 });
  await recorder.flush();

  assert.deepEqual((await records(file)).map((entry) => entry.inputTokens),
    [...Array.from({ length: 32 }, (_, index) => index), 34]);
  assert.deepEqual(events, [["warn", "cursor_usage_recording_dropped"]]);
});

it("leaves an unsafe file intact and warns once without failing the caller", async (t) => {
  const { directory, file, recorder, events } = await fixture(t);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(file, "keep\n", { mode: 0o600 });
  await chmod(file, 0o700);
  assert.equal(recorder.record(result), undefined);
  assert.equal(recorder.record(result), undefined);
  assert.deepEqual(events, []);
  await recorder.flush();

  assert.equal(await readFile(file, "utf8"), "keep\n");
  assert.deepEqual(events, [["warn", "cursor_usage_recording_unavailable"]]);
});

it("does not follow a symlink in the usage directory path", async (t) => {
  const { stateDir, root, recorder, events } = await fixture(t);
  const alternate = join(stateDir, "alternate");
  await mkdir(alternate, { mode: 0o700 });
  await symlink(alternate, root, "dir");
  recorder.record(result);
  await recorder.flush();

  assert.deepEqual(await readdir(alternate), []);
  assert.deepEqual(events, [["warn", "cursor_usage_recording_unavailable"]]);
});
