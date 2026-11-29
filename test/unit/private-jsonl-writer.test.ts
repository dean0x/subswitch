import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { PrivateJsonlWriter } from "../../src/private-jsonl-writer.js";

async function fixture(t: TestContext, recordBytes = 64) {
  const directory = await mkdtemp(join(tmpdir(), "subswitch-jsonl-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const warnings: string[] = [];
  const writer = new PrivateJsonlWriter({
    directory, stem: "test", maxBytes: 1024, fileCount: 2, recordBytes,
    droppedCode: "test_dropped", unavailableCode: "test_unavailable",
  }, { log: (_level, code) => { warnings.push(code); } });
  return { writer, path: join(directory, "test.jsonl"), warnings };
}

it("counts UTF-8 bytes and the newline against the record cap", async (t) => {
  const { writer, path, warnings } = await fixture(t, 11);
  writer.record({ v: "é" });
  writer.record({ v: "éa" });
  writer.record({ v: "éa" });
  await writer.flush();

  assert.equal(await readFile(path, "utf8"), '{"v":"é"}\n');
  assert.deepEqual(warnings, ["test_dropped"]);
});

it("keeps only 32 outstanding records in order and accepts more after a flush", async (t) => {
  const { writer, path, warnings } = await fixture(t);
  for (let index = 0; index < 34; index++) writer.record({ index });
  await writer.flush();
  writer.record({ index: 34 });
  await writer.flush();

  const expected = Array.from({ length: 32 }, (_, index) => `{"index":${index}}\n`);
  assert.equal(await readFile(path, "utf8"), expected.join("") + '{"index":34}\n');
  assert.deepEqual(warnings, ["test_dropped"]);
});

it("leaves an unsafe file intact and warns once when appends fail", async (t) => {
  const { writer, path, warnings } = await fixture(t);
  await writeFile(path, "keep\n");
  await chmod(path, 0o644);
  writer.record({ index: 1 });
  writer.record({ index: 2 });
  await writer.flush();

  assert.equal(await readFile(path, "utf8"), "keep\n");
  assert.deepEqual(warnings, ["test_unavailable"]);
});

it("keeps only the first warning when both failure codes apply", async (t) => {
  const { writer, path, warnings } = await fixture(t, 11);
  await writeFile(path, "keep\n");
  await chmod(path, 0o644);
  writer.record({ v: "éa" });
  writer.record({ v: "é" });
  await writer.flush();

  assert.deepEqual(warnings, ["test_dropped"]);
});
