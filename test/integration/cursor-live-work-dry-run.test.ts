import assert from "node:assert/strict";
import { it } from "node:test";
import { fixture } from "../helpers/cursor-live-dry-run.js";

it("passes each simulated scenario of part 2 and writes only closed report fields", async (t) => {
  const site = await fixture({ part: 2 });
  t.after(site.remove);
  const report = await site.run();
  assert.deepEqual([report.part, report.mode, report.code, report.success], [2, "simulated", null, true]);
  assert.deepEqual(report.budget, { sends: 12, modelCallsReserved: 61, modelCallsCounted: 55 });
  assert.deepEqual(report.scenarios.map(({ id, model, code, guard, work, usageRecords }) => ({ id, model, code, sends: guard?.sends,
    tools: guard?.toolsUsed, usageRecords, runs: work?.runs.map((run) => `${run.outcome} ${run.toolSteps} ${run.modelCalls}`) })), [
    { id: "E1", model: "cursor:grok-4.7", code: null, sends: 1, tools: ["Bash", "Edit", "Read", "Write"], usageRecords: 1, runs: ["completed 4 5"] },
    { id: "E2", model: "cursor:grok-4.7", code: null, sends: 3, tools: ["Agent", "Read"], usageRecords: 3, runs: ["completed 1 2", "completed 1 2", "completed 0 1"] },
    { id: "E3", model: "cursor:grok-4.7", code: null, sends: 2, tools: [], usageRecords: 2, runs: ["cancelled 0 0", "completed 0 1"] },
    { id: "L6", model: "cursor:grok-4.7", code: null, sends: 2, tools: ["Read"], usageRecords: 2, runs: ["cancelled 5 4", "completed 2 3"] },
    { id: "L5", model: "cursor:grok-4.7", code: null, sends: 1, tools: ["Read"], usageRecords: 1, runs: ["completed 30 31"] },
    ...["grok-4.6", "grok-4.5", "composer-2.5"].map((name) => ({ id: "L4", model: `cursor:${name}`, code: null, sends: 1, tools: ["Read"], usageRecords: 1, runs: ["completed 1 2"] })),
  ]);
  const long = report.scenarios.find(({ id }) => id === "L5")?.work;
  assert.equal(long?.steps.length, 31);
  assert.ok(long.steps.every(({ reported }) => reported !== null), "A step has no reported size.");
  for (const { observation, work, id } of report.scenarios) {
    assert.deepEqual([observation?.final, observation?.programStarts, observation?.refusedHosts, observation?.connections], [true, 0, 0, 0]);
    assert.equal(typeof work?.cancelMs, id === "E3" ? "number" : "object");
  }
  const text = await site.reportText();
  assert.ok(text === `${JSON.stringify(report, null, 2)}\n`, "The file must contain the report and nothing else.");
  assert.doesNotMatch(text, /(?:marble|granite|cobalt|lantern|harbor|finish)-[a-f0-9]{8}|sample word|lines\.txt|subagent|[\\/]/i);
  for (const pid of site.hosts()) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});
