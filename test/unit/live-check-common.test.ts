import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import * as common from "../../e2e/gates/live-check-common.js";

it("writes one small package file with a different name for each run", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "subswitch-read-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const values: string[] = [];
  for (let run = 0; run < 2; run++) {
    const client = await common.prepareClientFolder(scratch);
    assert.ok(client.ok);
    assert.deepEqual(await readdir(client.value.path), ["package.json"]);
    const file = await readFile(join(client.value.path, "package.json"), "utf8");
    assert.match(file, /^\{"name":"probe-[a-f0-9-]{36}"\}$/);
    assert.equal(client.value.readOutput, `     1\t${file}`);
    values.push(file);
  }
  assert.notEqual(values[0], values[1]);
});

const expected = '     1\t{"name":"probe-this-run"}';
const result = (content: unknown) => ({ type: "tool_result", tool_use_id: "toolu_fixture", content });
const body = (...blocks: unknown[]) => ({ messages: [{ role: "user", content: blocks }] });

it("accepts only the exact result as a string or a text block", () => {
  assert.deepEqual(common.checkToolResults(body(), expected), { ok: true, value: false });
  assert.deepEqual(common.checkToolResults(body(result(expected)), expected), { ok: true, value: true });
  assert.deepEqual(common.checkToolResults(body(result([{ type: "text", text: expected }])), expected), { ok: true, value: true });
});

for (const [name, input] of [
  ["an old value", body(result(expected.replace("this", "last")))],
  ["extra text in a different result", body(result(expected), result(`${expected}\nextra`))],
  ["an unknown result shape", body(result({ text: expected }))],
  ["an unknown block field", body({ ...result(expected), extra: "unexpected" })],
  ["an error result", body({ ...result(expected), is_error: true })],
] as const) {
  it(`refuses ${name}`, () => {
    assert.deepEqual(common.checkToolResults(input, expected), { ok: false, error: "broken_cap" });
  });
}

it("refuses a result over 4 KiB even when its text matches", () => {
  const oversized = "é".repeat(2049);
  assert.deepEqual(common.checkToolResults(body(result(oversized)), oversized), { ok: false, error: "broken_cap" });
});
