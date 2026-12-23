import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runDevinGate } from "../../e2e/gates/devin-live-check.js";
import { setup } from "../helpers/devin-step2-scenarios.js";

const rows = ["roundtrip", "parallel", "slow", "sequence", "cancel", "edit", "read", "url", "exec"] as const;

describe("step 2 continues after a row differs", { concurrency: 4 }, () => {
  for (const [scenario, row, result, cause, starts] of [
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
    ["reply-limit", "slow", "invalid", "reply_limit", 6],
    ["http-error", "roundtrip", "invalid", "http_error", 6],
    ["request-timeout", "slow", "invalid", "request_timeout", 6],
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
  });
});
