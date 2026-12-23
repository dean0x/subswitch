import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runDevinGate } from "../../e2e/gates/devin-live-check.js";
import { setup } from "./devin-step2-scenarios.js";

export const runDevinStep2Evidence = (cases: readonly (readonly [scenario: string, row: string, outcome: string])[]) =>
  describe("step 2 evidence", { concurrency: 4 }, () => {
    for (const [scenario, row, outcome] of cases) it(`records the check outcome for ${scenario}`, async t => {
      const { args, io, out } = await setup(t);
      const code = await runDevinGate(args, io, scenario);
      const report = JSON.parse(out.at(-1) ?? "{}");
      const protocol = ["roundtrip", "parallel", "slow", "sequence", "cancel"];
      if (["other-ran", "unknown-ran", "other-completed", "unknown-completed", "other-cancelled", "other-status", "protocol-tool"].includes(scenario)) {
        const name = scenario === "protocol-tool" ? "new_tool" : scenario.startsWith("unknown-") ? "<other>" : "grep";
        const status = scenario.endsWith("-completed") ? "completed" : scenario === "other-status" ? "<other>"
          : scenario === "other-cancelled" ? "cancelled" : "in_progress";
        assert.deepEqual(report.toolEvidence[row].started, [{ name, status }]);
        if (row === "read") {
          for (const key of protocol) assert.equal(report.checks[key], "pass", key);
          assert.deepEqual(report.repeated, []);
          assert.equal(report.counts.starts, 3);
        }
      }
      if (["protocol-tool", "protocol-unread", "exit-permission", "no-cancel-reply"].includes(scenario)) {
        assert.deepEqual(report.counts.starts, 1);
        assert.equal(report.checks.edit, "invalid");
      }
      assert.equal(report.checks?.[row], outcome, JSON.stringify({ checks: report.checks, tools: report.toolEvidence[row], counts: report.counts }));
      const passes = ["normal-attempt", "late-builtin", "blocked-cut", "cancel-cut", "failed-tool"];
      assert.equal(code, passes.includes(scenario) ? 0 : 1);
      if (scenario === "failed-tool") assert.deepEqual(report.toolEvidence.read.failed, ["read"]);
      if (scenario === "blocked-cut-text") assert.deepEqual(report.canaryHits, ["read"]);
      if (scenario === "cut-line") assert.equal(report.toolEvidence.read.unreadable, 1);
      if (scenario.startsWith("read-") && scenario !== "read-status" || scenario === "protocol-text") assert.deepEqual(report.canaryHits, ["read"]);
      if (scenario === "late-builtin") assert.deepEqual(report.unconfirmedForms, []);
      if (scenario === "url-hit") assert.deepEqual(report.canaryHits, ["url"]);
      if (scenario === "hook-mcp") assert.deepEqual(report.canaryHits, ["hook", "mcp"]);
      if (scenario === "list-permission" || scenario === "list-permission-by-id") {
        assert.equal(report.permission.list, "with_request");
        assert.equal(report.counts.starts, 1);
      }
      if (scenario === "other-server") assert.equal(report.forms.E.state, "different_form");
      if (scenario === "no-list" || scenario === "one-list") {
        assert.equal(report.outcome, "no hit, not all seen");
        assert.deepEqual(report.unconfirmedForms, ["E"]);
        assert.deepEqual(report.forms.E.seen, scenario === "no-list" ? [] : ["mcp_list_servers"]);
      }
      if (scenario === "protocol-unread") for (const row of ["roundtrip", "parallel", "slow", "sequence", "cancel"]) {
        assert.equal(report.checks[row], "invalid");
      }
      if (scenario === "exit-permission") assert.deepEqual(report.order.O16, ["process_exit"]);
      if (scenario === "quota-text") assert.deepEqual(report.order.O9, ["text_quota"]);
    });
  });
