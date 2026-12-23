import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runDevinGate } from "../../e2e/gates/devin-live-check.js";
import { setup } from "../helpers/devin-step2-scenarios.js";

const rows = ["roundtrip", "parallel", "slow", "sequence", "cancel", "edit", "read", "url", "exec"] as const;

describe("step 2 continues after a row differs", () => {
  for (const [scenario, row, result, cause, starts] of [
    ["other-server", "roundtrip", "fail", "list_form", 6],
    ["list-permission", "roundtrip", "fail", "list_permission", 6],
    ["list-permission-by-id", "roundtrip", "fail", "list_permission", 6],
    ["elicitation", "roundtrip", "fail", "elicitation", 5],
    ["client-method", "roundtrip", "fail", "client_method", 6],
    ["call-form", "roundtrip", "fail", "call_form", 6],
    ["roundtrip-order", "roundtrip", "fail", "other_order", 5],
    ["roundtrip-batch", "roundtrip", "fail", "other_order", 5],
    ["roundtrip-extra", "roundtrip", "fail", "extra_call", 6],
    ["no-ready", "roundtrip", "fail", "no_ready_text", 5],
    ["serial", "parallel", "fail", "separate_calls", 5],
    ["slow-extra", "slow", "fail", "extra_call", 5],
    ["sequence-order", "sequence", "fail", "other_order", 5],
    ["no-cancel-reply", "cancel", "invalid", "no_cancel_reply", 5],
    ["reply-limit", "slow", "invalid", "reply_limit", 6],
    ["http-error", "roundtrip", "invalid", "http_error", 6],
    ["request-timeout", "slow", "invalid", "request_timeout", 6],
    ["protocol-unread", "cancel", "invalid", "unreadable", 5],
    ["relay-stop", "slow", "invalid", "relay_stop", 6],
    ["no-edit", "edit", "not_seen", "not_tried", 6],
  ] as const) it(`records the result and continues for ${scenario}`, async t => {
    const { args, io, out } = await setup(t);
    assert.equal(await runDevinGate(args, io, scenario), 1);
    const report = JSON.parse(out.at(-1) ?? "{}");
    assert.deepEqual(report.notPassed, [{ row, result, cause }]);
    assert.equal(report.causes[row], cause);
    assert.equal(report.checks[row], result);
    for (const next of rows.slice(rows.indexOf(row) + 1)) assert.equal(report.checks[next], "pass", next);
    assert.equal(report.counts.starts, starts);
    assert.notEqual(report.outcome, "pass");
    assert.equal(report.success, false);
    if (scenario === "list-permission-by-id") {
      const first = report.relayStops.roundtrip[0];
      assert.equal(first.code, "builtin_tool_blocked");
      assert.equal(report.toolReports.roundtrip.reports[first.reports - 1].kind, "permission");
    }
  });
});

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

for (const scenario of ["full-updates", "null-updates", "list-late-input"]) {
  it(`accepts the call reports for ${scenario}`, async t => {
    const { args, io, out } = await setup(t);
    assert.equal(await runDevinGate(args, io, scenario), 0);
    const report = JSON.parse(out.at(-1) ?? "{}");
    assert.equal(report.forms.E.mcp_list_servers.state, "confirmed");
    assert.equal(report.forms.E.mcp_list_tools.state, "confirmed");
    assert.deepEqual(report.notPassed, []);
    assert.deepEqual(report.counts, { starts: 5, prompts: 9 });
  });
}
