import assert from "node:assert/strict";
import { it } from "node:test";
import { CHAIN } from "../../e2e/gates/cursor-live-work.js";
import { chainReply, fixture, follow, workScripts } from "../helpers/cursor-live-dry-run.js";

it("refuses a change of run after only four tool steps", async (t) => {
  const { files, rotateModelSteps } = CHAIN.rotated;
  // A count with no tool uses the first model step. The fourth Read then starts step five.
  const site = await fixture({ part: 2, scripts: workScripts({ L6: [
    [["counted", "extra"], ...follow(1, rotateModelSteps - 1)],
    [...follow(rotateModelSteps, files), chainReply, ["counted", "reply"]],
  ] }) });
  t.after(site.remove);
  const report = await site.run();
  assert.deepEqual([report.success, report.code], [false, "run_shape"]);
  assert.deepEqual(report.scenarios.map(({ id, code }) => [id, code]), [["E1", null], ["E2", null], ["E3", null], ["L6", "run_shape"]]);
  assert.deepEqual(report.scenarios.at(-1)?.work?.runs, [
    { outcome: "cancelled", toolSteps: 4, modelCalls: 4 }, { outcome: "completed", toolSteps: 3, modelCalls: 4 },
  ]);
  assert.equal(report.scenarios.at(-1)?.usageRecords, 2);
});

it("refuses a long chat with three model steps that have no reported size", async (t) => {
  const site = await fixture({ part: 2, scripts: workScripts({ L5: [[
    ...follow(1, CHAIN.long.files, "sized"), ["sized", "extra-1"], ["sized", "extra-2"], ["sized", "extra-3"],
    chainReply, ["sized", "reply"],
  ]] }) });
  t.after(site.remove);
  const report = await site.run();
  assert.deepEqual([report.success, report.code], [false, "size_far"]);
  assert.deepEqual(report.scenarios.map(({ id, code }) => [id, code]), [
    ["E1", null], ["E2", null], ["E3", null], ["L6", null], ["L5", "size_far"],
  ]);
  const last = report.scenarios.at(-1);
  assert.equal(last?.work?.steps.filter(({ reported }) => reported === null).length, 3);
  assert.equal(last?.usageRecords, 1);
});
