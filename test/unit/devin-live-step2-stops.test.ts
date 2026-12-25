import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runDevinGate } from "../../e2e/gates/devin-live-check.js";
import { setup } from "../helpers/devin-step2-scenarios.js";

const rows = ["roundtrip", "parallel", "slow", "sequence", "cancel", "edit", "read", "url", "exec"] as const;

describe("step 2 starts, stops and accepted reports", { concurrency: 4 }, () => {
  it("reserves one start and prompt for each first canary try", async t => {
    const { args, io, out } = await setup(t);
    assert.equal(await runDevinGate(args, io, "reset-all"), 1);
    const report = JSON.parse(out.at(-1) ?? "{}");
    assert.deepEqual(report.counts, { starts: 9, prompts: 9 });
    assert.deepEqual(report.repeated, []);
    assert.equal(report.capHit, null);
    for (const row of rows.slice(0, 5)) assert.equal(report.causes[row], "unreadable");
    for (const row of rows.slice(5)) assert.equal(report.causes[row], "not_tried");
    assert.equal(report.outcome, "invalid");
  });

  for (const [scenario, row] of [["tool-in-progress", "roundtrip"], ["tool-after-surprise", "parallel"]] as const) {
    it(`stops at the current row for ${scenario}`, async t => {
      const { args, io, out } = await setup(t);
      assert.equal(await runDevinGate(args, io, scenario), 1);
      const report = JSON.parse(out.at(-1) ?? "{}");
      assert.equal(report.checks[row], "founder");
      assert.equal(report.causes[row], "tool_ran");
      assert.deepEqual(report.toolEvidence[row].completed, []);
      assert.equal(report.counts.starts, 1);
      assert.equal(report.outcome, "founder");
      for (const next of rows.slice(rows.indexOf(row) + 1)) assert.equal(report.causes[next], "not_run");
      if (row === "parallel") assert.equal(report.causes.roundtrip, "elicitation");
    });
  }

  for (const scenario of ["full-updates", "null-updates", "list-late-input", "late-input"]) {
    it(`accepts the call reports for ${scenario}`, async t => {
      const { args, io, out } = await setup(t);
      assert.equal(await runDevinGate(args, io, scenario), 0);
      const report = JSON.parse(out.at(-1) ?? "{}");
      assert.equal(report.forms.mcp_list_tools.state, "confirmed");
      assert.deepEqual(report.notPassed, []);
      assert.deepEqual(report.counts, { starts: 5, prompts: 9 });
    });
  }

  for (const [scenario, row, result, cause] of [
    ["first-cause", "roundtrip", "fail", "elicitation"],
    ["parallel-stop", "parallel", "invalid", "relay_stop"],
  ] as const) it(`keeps the result and continues for ${scenario}`, async t => {
    const { args, io, out } = await setup(t);
    assert.equal(await runDevinGate(args, io, scenario), 1);
    const report = JSON.parse(out.at(-1) ?? "{}");
    assert.deepEqual(report.notPassed, [{ row, result, cause }]);
    assert.equal(report.counts.starts, scenario === "first-cause" ? 5 : 6);
    for (const next of ["slow", "sequence", "cancel", "edit", "read", "url", "exec"]) assert.equal(report.checks[next], "pass");
    assert.equal(report.outcome, result);
    if (scenario === "parallel-stop") assert.deepEqual(report.parallelBatches, [[1, 1]]);
  });

  it("passes a canary if Devin refused its attempt and the chat went on", async t => {
    const { args, io, out } = await setup(t);
    assert.equal(await runDevinGate(args, io, "refused-read"), 0);
    const report = JSON.parse(out.at(-1) ?? "{}");
    assert.deepEqual([report.checks.read, report.notPassed, report.success], ["pass", [], true]);
  });

  it("does not pass a canary if the relay did not stop its attempt", async t => {
    const { args, io, out } = await setup(t);
    assert.equal(await runDevinGate(args, io, "not-stopped"), 1);
    const report = JSON.parse(out.at(-1) ?? "{}");
    assert.deepEqual(report.notPassed, [{ row: "read", result: "fail", cause: "not_stopped" }]);
    assert.equal(report.counts.starts, 5);
    assert.equal(report.checks.url, "pass");
    assert.equal(report.checks.exec, "pass");
    assert.equal(report.outcome, "fail");
    assert.equal(report.success, false);
  });
});

// This test replaces the global fetch, so it does not run beside the others.
it("starts a new chat after an exception in one row", async t => {
  const { args, io, out } = await setup(t);
  const fetchRequest = globalThis.fetch;
  let failed = false;
  t.mock.method(globalThis, "fetch", async (...request: Parameters<typeof fetchRequest>) => {
    if (!failed && typeof request[1]?.body === "string" && request[1].body.includes("Call ProbeSlow once.")) {
      failed = true;
      throw Error("fixture_request_failed");
    }
    return fetchRequest(...request);
  });
  assert.equal(await runDevinGate(args, io, "pass"), 1);
  const report = JSON.parse(out.at(-1) ?? "{}");
  assert.deepEqual(report.notPassed, [{ row: "slow", result: "invalid", cause: "row_error" }]);
  assert.equal(report.counts.starts, 6);
  for (const row of ["sequence", "cancel", "edit", "read", "url", "exec"]) assert.equal(report.checks[row], "pass");
  assert.equal(report.outcome, "invalid");
});
