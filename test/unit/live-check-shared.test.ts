import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "node:test";
import * as shared from "../../e2e/gates/live-check-shared.js";

const repo = fileURLToPath(new URL("../../", import.meta.url));

it("copies the repo package file when the check has no Read fixture", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "subswitch-read-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const client = await shared.prepareClientFolder(scratch, repo);
  assert.ok(client.ok);
  assert.deepEqual(await readdir(client.value), ["package.json"]);
  assert.equal(await readFile(join(client.value, "package.json"), "utf8"), await readFile(join(repo, "package.json"), "utf8"));
});

it("writes only the supplied package fixture when the check has one", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "subswitch-read-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const fixture = '{"name":"probe-test"}';
  const client = await shared.prepareClientFolder(scratch, repo, fixture);
  assert.ok(client.ok);
  assert.deepEqual(await readdir(client.value), ["package.json"]);
  assert.equal(await readFile(join(client.value, "package.json"), "utf8"), fixture);
});

it("writes one small package file with a different name for each run", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "subswitch-read-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const values: string[] = [];
  for (let run = 0; run < 2; run++) {
    const fixture = shared.createReadFixture();
    const client = await shared.prepareClientFolder(scratch, repo, fixture.packageJson);
    assert.ok(client.ok);
    assert.deepEqual(await readdir(client.value), ["package.json"]);
    const file = await readFile(join(client.value, "package.json"), "utf8");
    assert.match(file, /^\{"name":"probe-[a-f0-9-]{36}"\}$/);
    assert.equal(fixture.readOutput, `1\t${file}`);
    values.push(file);
  }
  assert.notEqual(values[0], values[1]);
});

const expected = '1\t{"name":"probe-this-run"}';
const result = (content: unknown) => ({ type: "tool_result", tool_use_id: "toolu_fixture", content });
const body = (...blocks: unknown[]) => ({ messages: [{ role: "user", content: blocks }] });

it("accepts only the exact result as a string or a text block", () => {
  assert.deepEqual(shared.checkToolResults(body(), expected), { ok: true, value: false });
  assert.deepEqual(shared.checkToolResults(body(result(expected)), expected), { ok: true, value: true });
  assert.deepEqual(shared.checkToolResults(body(result([{ type: "text", text: expected }])), expected), { ok: true, value: true });
});

for (const [name, input] of [
  ["an old value", body(result(expected.replace("this", "last")))],
  ["extra text in a different result", body(result(expected), result(`${expected}\nextra`))],
  ["an unknown result shape", body(result({ text: expected }))],
  ["an unknown block field", body({ ...result(expected), extra: "unexpected" })],
  ["an error result", body({ ...result(expected), is_error: true })],
] as const) {
  it(`refuses ${name}`, () => {
    assert.deepEqual(shared.checkToolResults(input, expected), { ok: false, error: "broken_cap" });
  });
}

it("refuses a result over 4 KiB even when its text matches", () => {
  const oversized = "é".repeat(2049);
  assert.deepEqual(shared.checkToolResults(body(result(oversized)), oversized), { ok: false, error: "broken_cap" });
});
