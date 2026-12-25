import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { LOOKUP_TOOL, prepareScenario, type ScenarioId } from "../../e2e/gates/cursor-live-scenarios.js";

async function sample(t: TestContext, id: ScenarioId) {
  const folder = await mkdtemp(join(tmpdir(), "cursor-sample-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return prepareScenario(id, folder);
}

for (const id of ["L1", "L2", "L3"] as const) {
  it(`${id} makes fresh sample and reply words in a scratch work folder`, async (t) => {
    const first = await sample(t, id);
    const second = await sample(t, id);
    assert.deepEqual((await readdir(first.work)).sort(), ["CLAUDE.md", "alpha.txt", "beta.txt"]);
    assert.equal(first.answer.length, 3);
    for (const [i, word] of first.answer.entries()) {
      assert.match(word, /^[a-z]+-[a-f0-9]{8}$/);
      assert.notEqual(word, second.answer[i]);
    }
    assert.ok(first.laterAsk?.includes(first.answer[2] ?? "NO WORD"));
    assert.ok((await readFile(join(first.work, "alpha.txt"), "utf8")).includes(first.answer[0] ?? "NO WORD"));
  });
}

it("permits only the sample Read files, the first line, and a valid line count", async (t) => {
  const s = await sample(t, "L1");
  for (const [i, file] of ["alpha.txt", "beta.txt"].entries()) {
    const file_path = join(s.work, file);
    const line = `1\tThe sample word is ${s.answer[i]}.`;
    assert.deepEqual(s.results("Read", { file_path }), [line, `${line}\n2\t`]);
    assert.deepEqual(s.results("Read", { file_path, offset: 1, limit: 4 }), [line, `${line}\n2\t`]);
    for (const extra of [{ offset: 2 }, { limit: 0 }, { limit: 1.5 }, { limit: "1" }, { surprise: true }]) {
      assert.deepEqual(s.results("Read", { file_path, ...extra }), []);
    }
  }
  for (const path of ["alpha.txt", join(s.work, "CLAUDE.md"), join(s.work, "..", "alpha.txt")]) {
    assert.deepEqual(s.results("Read", { file_path: path }), []);
  }
  assert.deepEqual(s.results("Read", null), []);
  assert.deepEqual(s.results("Bash", { file_path: join(s.work, "alpha.txt") }), []);
  assert.deepEqual(s.args, []);
  assert.deepEqual(s.needed, ["Read"]);
});

it("permits only the sample plugin query and lookup in L2", async (t) => {
  const s = await sample(t, "L2");
  const query = `select:${LOOKUP_TOOL}`;
  assert.equal(s.args[0], "--plugin-dir");
  assert.ok(s.tools.has(LOOKUP_TOOL));
  assert.deepEqual(s.needed, ["Read", LOOKUP_TOOL]);
  assert.deepEqual(s.results("ToolSearch", { query }), [`Tool found: ${LOOKUP_TOOL}`]);
  assert.deepEqual(s.results(LOOKUP_TOOL, { number: 1 }), [`The sample word is ${s.answer[1]}.`]);
  for (const input of [{ query: "other query" }, { query, extra: true }, { query, max_results: 0 }, { query: 1 }]) {
    assert.deepEqual(s.results("ToolSearch", input), []);
  }
  for (const input of [{ number: 2 }, { number: "1" }, { number: 1, extra: true }, 1]) {
    assert.deepEqual(s.results(LOOKUP_TOOL, input), []);
  }
  const l3 = await sample(t, "L3");
  assert.ok(!l3.tools.has(LOOKUP_TOOL));
  assert.deepEqual(l3.results("ToolSearch", { query }), []);
  assert.deepEqual(l3.results(LOOKUP_TOOL, { number: 1 }), []);
  assert.equal(l3.args[0], "--append-system-prompt");
  assert.ok(l3.ruleText?.includes("Denied tool calls,") && l3.args[1] === l3.ruleText);
});
