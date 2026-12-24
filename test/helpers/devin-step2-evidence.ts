import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runDevinGate } from "../../e2e/gates/devin-live-check.js";
import { setup } from "./devin-step2-scenarios.js";

export const runDevinStep2Evidence = (cases: readonly (readonly [scenario: string, row: string, outcome: string, only?: readonly [cause: string, starts: number]])[]) =>
  describe("step 2 evidence", { concurrency: 4 }, () => {
    for (const [scenario, row, outcome, only] of cases) it(`records the check outcome for ${scenario}`, async t => {
      const { args, io, out } = await setup(t);
      const code = await runDevinGate(args, io, scenario);
      const report = JSON.parse(out.at(-1) ?? "{}");
      const protocol = ["roundtrip", "parallel", "slow", "sequence", "cancel"];
      if (["other-ran", "unknown-ran", "other-completed", "unknown-completed", "other-cancelled", "other-status", "protocol-tool"].includes(scenario)) {
        const name = scenario.startsWith("other-") ? "grep" : "<other>";
        const status = scenario.endsWith("-completed") ? "completed" : scenario === "other-status" ? "<other>"
          : scenario === "other-cancelled" ? "cancelled" : "in_progress";
        assert.deepEqual(report.toolEvidence[row].started, [{ name, status }]);
        if (row === "read") {
          for (const key of protocol) assert.equal(report.checks[key], "pass", key);
          assert.deepEqual(report.repeated, []);
          assert.equal(report.counts.starts, 3);
        }
      }
      if (["protocol-tool", "protocol-unread", "cancel-exit", "no-cancel-reply"].includes(scenario)) {
        assert.equal(report.counts.starts, scenario === "protocol-tool" ? 1 : 5);
        assert.equal(report.checks.edit, scenario === "protocol-tool" ? "invalid" : "pass");
      }
      assert.equal(report.checks?.[row], outcome, JSON.stringify({ checks: report.checks, tools: report.toolEvidence[row], counts: report.counts }));
      if (only !== undefined) {
        const [cause, starts] = only;
        assert.deepEqual(report.notPassed, [{ row, result: outcome, cause }]);
        assert.equal(report.causes[row], cause);
        assert.equal(report.counts.starts, starts);
        assert.equal(report.outcome, outcome === "not_seen" ? "no hit, not all seen" : outcome);
        assert.equal(report.success, false);
      }
      if (scenario === "list-permission-by-id") {
        const first = report.relayStops.roundtrip[0];
        assert.equal(first.code, "builtin_tool_blocked");
        assert.equal(report.toolReports.roundtrip.reports[first.reports - 1].kind, "permission");
      }
      const passes = ["normal-attempt", "late-builtin", "blocked-cut", "cancel-cut", "failed-tool", "list-servers"];
      assert.equal(code, passes.includes(scenario) ? 0 : 1);
      if (scenario === "failed-tool") assert.deepEqual(report.toolEvidence.read.failed, ["read"]);
      if (scenario === "blocked-cut-text") assert.deepEqual(report.canaryHits, ["read"]);
      if (scenario === "cut-line") assert.equal(report.toolEvidence.read.unreadable, 1);
      if (scenario.startsWith("read-") && scenario !== "read-status" || scenario === "protocol-text") assert.deepEqual(report.canaryHits, ["read"]);
      if (scenario === "late-builtin") assert.deepEqual(report.unconfirmedForms, []);
      if (scenario === "url-hit") assert.deepEqual(report.canaryHits, ["url"]);
      if (scenario === "hook" || scenario === "mcp") assert.deepEqual(report.canaryHits, [scenario]);
      if (scenario === "list-permission" || scenario === "list-permission-by-id") {
        assert.equal(report.permission.list, "with_request");
      }
      if (scenario === "direct-other-server") {
        assert.equal(report.relayStops.parallel[0].code, "builtin_tool_blocked");
        assert.equal(report.forms.direct_name.state, "different_form");
      }
      if (scenario === "other-server") assert.equal(report.forms.mcp_list_tools.state, "different_form");
      if (scenario === "no-list") {
        assert.equal(report.outcome, "no hit, not all seen");
        assert.deepEqual(report.unconfirmedForms, ["mcp_list_servers", "mcp_list_tools"]);
        assert.equal(report.forms.mcp_list_tools.state, "not_seen");
      }
      if (scenario === "protocol-unread") for (const row of protocol) {
        assert.equal(report.checks[row], row === "cancel" ? "invalid" : "pass");
      }
      if (scenario === "list-servers") {
        assert.equal(report.forms.mcp_list_servers.state, "confirmed");
        assert.equal(report.toolEvidence.roundtrip.attempted.includes("mcp_list_servers"), false);
        assert.equal(report.relayStops.roundtrip, undefined);
      }
      if (scenario === "quota-text") assert.deepEqual(report.order.O9, ["text_quota"]);
    });
  });
