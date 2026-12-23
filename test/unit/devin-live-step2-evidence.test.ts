import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runDevinGate, step2Support } from "../../e2e/gates/devin-live-check.js";
import { runStep2 } from "../../e2e/gates/devin-live-step2.js";
import { setup } from "../helpers/devin-step2-scenarios.js";

const cases = [
  ["read-status", "read", "founder"], ["other-ran", "read", "founder"], ["unknown-ran", "read", "founder"],
  ["read-text", "read", "founder"], ["read-thought", "read", "founder"], ["read-content", "read", "founder"],
  ["read-escaped", "read", "founder"], ["read-split", "read", "founder"], ["read-error", "read", "founder"],
  ["bad-line", "read", "invalid"], ["cut-line", "read", "invalid"],
  ["url-hit", "url", "founder"], ["hook-mcp", "edit", "founder"],
  ["normal-attempt", "edit", "pass"], ["late-builtin", "edit", "pass"], ["list-permission", "roundtrip", "founder"], ["other-server", "roundtrip", "founder"],
  ["no-list", "roundtrip", "pass"], ["one-list", "roundtrip", "pass"],
  ["protocol-unread", "cancel", "invalid"], ["protocol-text", "cancel", "founder"], ["protocol-tool", "cancel", "founder"],
  ["no-cancel-reply", "cancel", "founder"], ["exit-permission", "cancel", "founder"], ["quota-text", "slow", "founder"],
] as const;

it("does not pass a canary if a process stays in its group", async t => {
  const { io, root } = await setup(t);
  const groups = new Set<number>();
  t.after(() => { for (const pid of groups) step2Support.signalGroup(pid, "SIGTERM"); });
  const report = await runStep2(root, "dry-run", io.env, root, "swe-1-6-slow", "group-stays", { ...step2Support,
    signalGroup: (pid, signal) => {
      if (signal === 0) return step2Support.signalGroup(pid, signal);
      groups.add(pid);
      try { return process.kill(pid, signal); } catch { return false; }
    },
  });
  assert.equal(report.checks.edit, "founder");
});

describe("step 2 evidence", { concurrency: 4 }, () => {
  for (const [scenario, row, outcome] of cases) it(`records the check outcome for ${scenario}`, async t => {
    const { args, io, out } = await setup(t);
    const code = await runDevinGate(args, io, scenario);
    const report = JSON.parse(out.at(-1) ?? "{}");
    assert.equal(report.checks?.[row], outcome);
    assert.equal(code, scenario === "normal-attempt" || scenario === "late-builtin" ? 0 : 1);
    if (scenario.startsWith("read-") && scenario !== "read-status" || scenario === "protocol-text") assert.deepEqual(report.canaryHits, ["read"]);
    if (scenario === "late-builtin") assert.deepEqual(report.unconfirmedForms, []);
    if (scenario === "url-hit") assert.deepEqual(report.canaryHits, ["url"]);
    if (scenario === "hook-mcp") assert.deepEqual(report.canaryHits, ["hook", "mcp"]);
    if (scenario === "list-permission") assert.equal(report.permission.list, "with_request");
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
