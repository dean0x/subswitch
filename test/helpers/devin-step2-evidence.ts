import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { runDevinGate } from "../../e2e/gates/devin-live-check.js";
import { step2Facts } from "../../e2e/gates/devin-live-step2-facts.js";
import { setup } from "./devin-step2-scenarios.js";

function usageScopeEvidence() {
  for (const [label, chats, scope] of [
    ["a lower output count", [[10, 20, 5]], "per_prompt"],
    ["three higher output counts", [[10, 20, 30]], "unknown_probably_session"],
    ["only two higher output counts", [[10, 20]], "unknown"],
    ["a lower output count in a new chat", [[20], [10]], "unknown"],
  ] as const) it(`sets the usage scope for ${label}`, () => {
    const facts = step2Facts(() => {}, () => false, () => {}, new Set());
    for (const [chat, prompts] of chats.entries()) {
      const stdin = new PassThrough(), stdout = new PassThrough();
      facts.attach({ stdout, stdin }, () => {});
      for (const [index, outputTokens] of prompts.entries()) {
        const id = index + 1, inputTokens = 40;
        stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "session/prompt", params: { sessionId: "fixture" } }) + "\n");
        stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens, outputTokens,
          cachedReadTokens: 2, cachedWriteTokens: 3, thoughtTokens: 4, totalTokens: inputTokens + outputTokens, extra: "discard" } } }) + "\n");
      }
      assert.equal(facts.report().observedStarts, chat + 1);
    }
    const report = JSON.parse(JSON.stringify(facts.report()));
    assert.equal(report.usage.scope, scope);
    assert.deepEqual(report.usage.prompts, chats.flatMap((prompts, index) => prompts.map(outputTokens => ({ chat: index + 1,
      row: "roundtrip", inputTokens: 40, outputTokens, cacheReadTokens: 2, cacheWriteTokens: 3, thoughtTokens: 4, totalTokens: 40 + outputTokens }))));
  });
}

function rowRecoveryEvidence() {
  for (const [scenario, row, result, cause] of [
    ["first-cause", "roundtrip", "fail", "elicitation"],
    ["parallel-stop", "parallel", "invalid", "relay_stop"],
  ] as const) it(`keeps the result and continues for ${scenario}`, async t => {
    const { args, io, out } = await setup(t);
    assert.equal(await runDevinGate(args, io, scenario), 1);
    const report = JSON.parse(out.at(-1) ?? "{}");
    assert.deepEqual(report.notPassed, [{ row, result, cause }]);
    assert.equal(report.counts.starts, 6);
    for (const next of ["slow", "sequence", "cancel", "edit", "read", "url", "exec"]) assert.equal(report.checks[next], "pass");
    assert.equal(report.outcome, result);
    if (scenario === "parallel-stop") assert.deepEqual(report.parallelBatches, [[1, 1]]);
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
}

export const runDevinStep2Evidence = (cases: readonly (readonly [scenario: string, row: string, outcome: string])[]) => {
  if (cases.some(([scenario]) => scenario === "cancel-cut")) {
    usageScopeEvidence();
    rowRecoveryEvidence();
  }
  return describe("step 2 evidence", { concurrency: 4 }, () => {
    for (const [scenario, row, outcome] of cases) it(`records the check outcome for ${scenario}`, async t => {
      const { args, io, out } = await setup(t);
      const code = await runDevinGate(args, io, scenario);
      const report = JSON.parse(out.at(-1) ?? "{}");
      const protocol = ["roundtrip", "parallel", "slow", "sequence", "cancel"];
      if (["other-ran", "unknown-ran", "other-completed", "unknown-completed", "other-cancelled", "other-status", "protocol-tool"].includes(scenario)) {
        const name = "<other>";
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
        assert.equal(report.counts.starts, scenario === "protocol-tool" ? 1 : 5);
        assert.equal(report.checks.edit, scenario === "protocol-tool" ? "invalid" : "pass");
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
        assert.equal(report.counts.starts, 6);
      }
      if (scenario === "other-server") assert.equal(report.forms.E.state, "different_form");
      if (scenario === "no-list" || scenario === "one-list") {
        assert.equal(report.outcome, "no hit, not all seen");
        assert.deepEqual(report.unconfirmedForms, ["E"]);
        assert.deepEqual(report.forms.E.seen, scenario === "no-list" ? [] : ["mcp_list_servers"]);
      }
      if (scenario === "protocol-unread") for (const row of protocol) {
        assert.equal(report.checks[row], row === "cancel" ? "invalid" : "pass");
      }
      if (scenario === "exit-permission") assert.deepEqual(report.order.O16, ["process_exit"]);
      if (scenario === "quota-text") assert.deepEqual(report.order.O9, ["text_quota"]);
    });
  });
};
