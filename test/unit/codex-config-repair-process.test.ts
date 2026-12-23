import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { assertChanged, backupName, fixture, launch, normal, original, repaired, runCrashSweep, state } from "../helpers/codex-config-repair-process.js";

test("recovers after a real stop at every file call from stage creation to return", async t => {
  await runCrashSweep(t, "stage-through-return");
});

test("two processes reach copy creation together without losing the old config", async t => {
  const f = fixture(t);
  const results = await Promise.all([launch(f, "pair", "a"), launch(f, "pair", "b")]);
  let repairedCount = 0;
  for (const child of results) {
    assert.equal(child.signal, null);
    assert.ok(child.report.metPeer);
    const [outcome] = child.report.results;
    if (outcome?.kind === "changed") {
      repairedCount++;
      assert.equal(fs.readFileSync(outcome.copy, "utf8"), original);
    }
  }
  assert.ok(repairedCount >= 1);
  const final = state(f);
  assert.equal(final.config, repaired);
  assert.deepEqual(final.copies, [backupName(1), backupName(2)]);
  assert.deepEqual(final.stages, []);
  for (const name of final.copies) assert.equal(fs.readFileSync(join(f.folder, name), "utf8"), original);
});

test("loads the TOML parser only after a byte hit", async t => {
  const without = fixture(t, repaired);
  const withHit = fixture(t);
  const absent = await normal(without);
  assert.equal(absent.parserLoads, 0);
  assert.ok(absent.recorded.includes("readSync:config"));
  assert.deepEqual(absent.results, [{ kind: "none" }]);
  const present = await normal(withHit);
  assert.ok(present.parserLoads > 0);
  assertChanged(present, withHit, 1);
});

test("does not read the project file unless the user selects it explicitly", async t => {
  const f = fixture(t);
  const project = join(f.home, "subswitch.config.json");
  fs.writeFileSync(project, '{"codexIngress":{"apiBaseUrl":"https://api.openai.com/custom"}}');
  const skipped = await normal({ ...f, settings: "" });
  assert.equal(skipped.projectReads, 0);
  assertChanged(skipped, f, 1);
  fs.writeFileSync(f.file, original);
  const selected = await normal({ ...f, settings: project });
  assert.ok(selected.projectReads > 0);
  assert.equal(selected.results[0]?.kind, "changed");
  assert.equal(fs.readFileSync(f.file, "utf8"), original.replace("http://127.0.0.1:4321/codex/v1", "https://api.openai.com/custom"));
});
