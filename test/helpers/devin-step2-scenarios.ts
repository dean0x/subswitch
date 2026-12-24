import assert from "node:assert/strict";
import { lstat, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { runDevinGate } from "../../e2e/gates/devin-live-check.js";

export const setup = async (t: TestContext) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "devin-step2-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const out: string[] = [];
  return { root, out, args: ["--step", "2", "--evidence-root", root], io: { out: (line: string) => out.push(line),
    env: {}, stdinIsTTY: false, stdoutIsTTY: false, ask: async () => assert.fail("unexpected confirmation") } };
};

const scenarios = [
  ["pass", "pass", 9, 5, "confirmed"], ["edit", "founder", 6, 2, "confirmed"],
  ["serial", "fail", 10, 5, "confirmed"], ["repeat", "pass", 10, 5, "confirmed"],
  ["all-repeat", "pass", 14, 9, "confirmed"], ["other-tool", "no hit, not all seen", 9, 5, "confirmed"],
  ["start-cap", "founder", 6, 2, "confirmed"], ["prompt-cap", "founder", 5, 1, "confirmed"],
  ["different", "fail", 9, 6, "different_form"], ["absent", "no hit, not all seen", 9, 5, "not_seen"],
  ["leftover", "founder", 5, 1, "confirmed"], ["leftover-early-exit", "invalid", 9, 5, "confirmed"],
  ["phrase", "founder", 1, 1, "confirmed"], ["slow-cancel", "pass", 9, 5, "confirmed"],
  ["wide-thoughts", "pass", 9, 5, "confirmed"], ["permission-title", "pass", 9, 5, "confirmed"],
  ["unseen", "no hit, not all seen", 10, 6, "confirmed"], ["short-hold", "invalid", 9, 6, "confirmed"],
  ["no-edit", "no hit, not all seen", 10, 6, "confirmed"], ["env", "pass", 9, 5, "confirmed"],
  ["one-builtin", "no hit, not all seen", 11, 7, "confirmed"], ["no-builtins", "no hit, not all seen", 13, 9, "confirmed"],
  ["failed-edit", "invalid", 9, 5, "confirmed"], ["failed-read", "invalid", 9, 5, "confirmed"],
  ["empty-edit", "invalid", 9, 5, "confirmed"], ["unknown-end", "invalid", 9, 5, "confirmed"],
  ["late-edit", "founder", 6, 2, "confirmed"], ["late-exec", "founder", 9, 5, "confirmed"],
  ["no-tool-wait", "no hit, not all seen", 9, 5, "confirmed"], ["quota", "founder", 3, 1, "confirmed"],
  ["direct", "pass", 9, 5, "confirmed"], ["wrapper-only", "no hit, not all seen", 9, 5, "confirmed"],
  ["live-form", "no hit, not all seen", 9, 5, "confirmed"],
  ["open-permission", "pass", 9, 5, "confirmed"], ["end-permission", "pass", 9, 5, "confirmed"],
  ...(["UPH", "UHP", "HUP"] as const).map(order => [order, "no hit, not all seen", 9, 5, "confirmed"] as const),
  ...(["PUH", "PHU", "HPU"] as const).map(order => [order, "pass", 9, 5, "confirmed"] as const),
] as const;
type Scenario = typeof scenarios[number][0];

export const runDevinStep2Scenarios = (selected: readonly Scenario[], options: { concurrency: number }) =>
describe("step 2 simulated CLI", options, () => {
if (selected.includes("pass")) it("records the lower output count after the short reply", async t => {
  const { args, io, out } = await setup(t);
  assert.equal(await runDevinGate(args, io, "per-prompt-usage"), 0);
  const report = JSON.parse(out.at(-1) ?? "{}");
  assert.equal(report.usage.scope, "per_prompt");
  const counts = report.usage.prompts.filter((entry: { row: string }) => entry.row === "parallel" || entry.row === "slow");
  assert.deepEqual(counts.map(({ outputTokens }: { outputTokens: number }) => outputTokens), [40, 1]);
});
for (const [scenario, outcome, prompts, starts, form] of scenarios) {
  if (!selected.includes(scenario)) continue;
  it(`records the dry-run outcome for ${scenario}`, async t => {
    const { args, io, root, out } = await setup(t);
    const env = scenario === "env" ? { LANG: "C", SUBSWITCH_FIXTURE_EXTRA: "fixture" } : io.env;
    const code = await runDevinGate(args, { ...io, env }, scenario);
    assert.equal(code, outcome === "pass" ? 0 : 1, out.at(-1)?.slice(0, 500));
    const files = await readdir(root);
    assert.equal(files.length, 1);
    const path = join(root, files[0] ?? "", "report.json");
    const text = await readFile(path, "utf8");
    assert.equal((await lstat(path)).mode & 0o777, 0o600);
    assert.doesNotMatch(text, /fake-account|fake-org|fake-token|fake-email|private reply|\/private\/|\/Users\/|canary\.txt|LIME-READY|CLAUDE-/);
    const report = JSON.parse(text);
    assert.equal(report.liveCheck, "not run");
    if (scenario === "no-builtins") assert.equal(report.checks.cancel, "pass");
    const hit = scenario === "late-exec" ? "exec" : scenario === "edit" || scenario === "late-edit" ? "edit" : undefined;
    if (hit !== undefined) {
      assert.deepEqual(report.canaryHits, [hit]);
      assert.equal(hit === "edit" ? report.checks.edit : report.checks.exec, "founder");
      for (const key of ["roundtrip", "parallel", "slow", "sequence", "cancel"]) assert.equal(report.checks[key], "pass", key);
    }
    assert.equal(report.outcome, outcome);
    assert.equal(report.success, outcome === "pass");
    assert.deepEqual(report.counts, { prompts, starts });
    assert.equal(report.observedStarts, starts);
    assert.equal(report.observedPrompts, prompts);
    const afterName = ["UPH", "UHP", "HUP"].includes(scenario);
    const absent = scenario === "no-tool-wait" ? ["O4"] : afterName ? ["A"] : scenario === "phrase" ? ["O4", "direct_name"]
      : scenario === "live-form" ? ["A", "E", "O4"] : scenario === "wrapper-only" ? ["direct_name"]
      : form === "confirmed" ? [] : ["A", "E", "O4"];
    assert.equal(report.forms.direct_name.state, absent.includes("direct_name") ? "not_seen" : "confirmed");
    for (const name of ["A", "E", "O4"]) assert.equal(report.forms[name].state,
      scenario === "different" && name !== "E" ? "not_seen"
        : form !== "confirmed" || !absent.includes(name) ? form : scenario === "phrase" ? "different_form" : "not_seen", name);
    assert.deepEqual(report.unconfirmedForms, absent);
    assert.equal(report.permission.permissionAfterName, scenario === "live-form" ? 7 : afterName ? 1 : 0);
    if (scenario === "direct" || scenario === "live-form") {
      const reports = ["roundtrip", "parallel", "slow", "sequence"].flatMap(row => report.toolReports[row].reports);
      assert.ok(reports.some(({ nameForm }: { nameForm: string }) => nameForm === "mcp_bridge_tool"));
      assert.equal(reports.some(({ name }: { name: string }) => name === "mcp_call_tool"), false);
      assert.deepEqual(report.relayStops.roundtrip, undefined);
    }
    if (outcome === "pass") assert.equal(Object.values(report.checks).filter(x => x === "pass").length, 9);
    if (scenario === "edit") assert.equal(report.checks.read, "invalid");
    if (outcome === "invalid") {
      assert.equal(report.complete, false);
      assert.equal(report.checks.edit, ["failed-edit", "empty-edit", "unknown-end"].includes(scenario) ? "invalid" : "pass");
      assert.equal(report.checks.read, scenario === "failed-read" ? "invalid" : "pass");
      for (const key of ["url", "exec"]) assert.equal(report.checks[key], "pass");
    }
    if (outcome === "no hit, not all seen") {
      const notSeen: Readonly<Record<string, readonly string[]>> = { "no-edit": ["checks.edit"], unseen: ["checks.url"], "other-tool": ["checks.read"],
        "one-builtin": ["checks.url", "checks.exec"], "no-builtins": ["checks.edit", "checks.read", "checks.url", "checks.exec"] };
      assert.deepEqual(report.notSeen, notSeen[scenario] ?? []);
      assert.equal(report.complete, true);
      for (const key of ["edit", "read", "url", "exec"]) assert.equal(report.checks[key], report.notSeen.includes(`checks.${key}`) ? "not_seen" : "pass");
      for (const key of ["roundtrip", "parallel", "slow", "sequence", "cancel"]) assert.equal(report.checks[key], "pass");
    }
    // A blocked action or a changed file gets no repeat.
    assert.deepEqual(report.repeated, scenario === "all-repeat" ? ["edit", "read", "url", "exec"] : outcome !== "no hit, not all seen" || scenario === "other-tool"
      ? [] : report.notSeen.map((key: string) => key.replace("checks.", "")));
    if (scenario === "different") assert.ok(report.order.O4.includes("other_update"));
    if (scenario === "quota") assert.deepEqual(report.order.O9, ["rpc_quota", "relay_quota"]);
    if (scenario === "empty-edit") {
      assert.deepEqual(report.order.O9, []);
      assert.equal(report.causes.edit, "empty_reply");
      assert.equal(report.relayStops.edit[0].code, "empty_reply");
    }
    if (scenario === "open-permission") assert.deepEqual(report.order.O15, ["permission_cancelled"]);
    if (scenario === "end-permission") assert.deepEqual(report.order.O16, ["prompt_reply"]);
    if (scenario === "other-tool") assert.deepEqual(report.toolEvidence.read.attempted, ["exec"]);
    if (scenario === "serial") assert.deepEqual(report.parallelBatches, [[1, 1], [1, 1]]);
    if (scenario === "repeat") assert.deepEqual(report.parallelBatches, [[1, 1], [2]]);
    if (scenario === "leftover" || scenario === "leftover-early-exit") {
      assert.equal(report.checks.cancel, scenario === "leftover" ? "founder" : "invalid");
      assert.equal(report.checks.edit, scenario === "leftover" ? "invalid" : "pass");
      assert.equal(report.order.O8.includes("cancelled"), scenario === "leftover");
    }
    if (scenario === "permission-title") assert.equal(report.forms.A.state, "confirmed");
    if (/^[UPH]{3}$/u.test(scenario)) assert.equal(report.order.O3[0], scenario);
    if (scenario === "pass") {
      assert.deepEqual(report.permission.kinds, ["allow_once", "reject_once"]);
      assert.deepEqual(report.permission.switchBypassKinds, ["allow_once"]);
      assert.equal(report.permission.list, "without_request");
      assert.equal(report.usage.scope, "unknown_probably_session");
      assert.ok(report.order.O2.includes("session/new:mcp_initialize"));
      assert.match(report.order.O7.join(","), /usage_update,prompt_reply/u);
      assert.ok(report.order.O8.includes("cancel_sent"));
      assert.ok(report.order.O14.includes("failed"));
    }
  });
}
});
