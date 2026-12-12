import assert from "node:assert/strict";
import { it } from "node:test";
import { answered, fixture, refusalScenarios } from "../helpers/cursor-live-dry-run.js";

it("admits four requests to the unknown model and refuses the fifth without more CLI starts", async (t) => {
  const site = await fixture(t, "paid-cap");
  const code = await site.run();
  const report = await site.report();
  assert.ok(Array.isArray(report));
  const [, toolStep, paid] = report;
  assert.deepEqual({ code, step: paid?.step, requests: paid?.diagnosis.cursorRequests, outcome: paid?.outcome,
    firstRefusal: paid?.refusals.first, cliStarts: paid?.cliStarts }, {
    code: 1, step: "paid_refusal", requests: 4, outcome: "start_cap", firstRefusal: "admission_cap", cliStarts: toolStep?.cliStarts,
  });
});

it("stops before the Grok run if a retry gets a different 400", async (t) => {
  const site = await fixture(t, "invalid-retry", ["--paid-grok"]);
  const code = await site.run();
  const report = await site.report();
  assert.ok(Array.isArray(report));
  assert.equal(code, 1, JSON.stringify(report));
  assert.equal(report.length, 1);
  assert.equal(report[0].diagnosis.cursorRequests, 2);
  assert.equal(report[0].refusals.first, "status");
  assert.deepEqual(report[0].cliStarts, { run: 0, status: 0, "mcp-list": 0, "mcp-enable": 0 });
});

for (const reason of refusalScenarios) {
  it(`reports ${reason} as the first client refusal`, async (t) => {
    const site = await fixture(t, reason);
    const code = await site.run();
    const report = await site.report();
    assert.ok(Array.isArray(report));
    assert.equal(code, 1);
    const step = report.at(-1);
    assert.equal(step?.step, reason === "after_stop" ? "tool_round_trip" : "plain_stream");
    assert.equal(step?.refusals.first, reason);
    assert.deepEqual(step?.client, answered);
  });
}
