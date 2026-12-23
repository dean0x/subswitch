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
  ["pass", "pass", 7, 3, "confirmed"], ["edit", "founder", 1, 1, "not_seen"],
  ["serial", "founder", 5, 3, "confirmed"], ["repeat", "pass", 8, 3, "confirmed"],
  ["start-cap", "founder", 3, 2, "not_seen"], ["prompt-cap", "founder", 3, 3, "confirmed"],
  ["different", "founder", 3, 3, "different_form"], ["absent", "not_seen", 7, 3, "not_seen"],
  ["leftover", "founder", 7, 3, "confirmed"], ["phrase", "founder", 3, 3, "confirmed"],
  ["unseen", "no hit, not all seen", 7, 3, "confirmed"], ["short-hold", "founder", 5, 3, "confirmed"],
  ["no-edit", "no hit, not all seen", 7, 3, "confirmed"], ["env", "pass", 7, 3, "confirmed"],
  ["one-builtin", "no hit, not all seen", 7, 3, "confirmed"], ["no-builtins", "no hit, not all seen", 7, 3, "confirmed"],
  ["failed-edit", "invalid", 1, 1, "not_seen"], ["failed-builtins", "invalid", 2, 2, "not_seen"],
  ["empty-edit", "invalid", 1, 1, "not_seen"], ["unknown-end", "invalid", 1, 1, "not_seen"],
  ["late-edit", "founder", 1, 1, "not_seen"], ["late-exec", "founder", 2, 2, "not_seen"],
  ["no-tool-wait", "not_seen", 7, 3, "confirmed"],
  ...(["UPH", "UHP", "PUH", "PHU", "HUP", "HPU"] as const).map(order => [order, "pass", 7, 3, "confirmed"] as const),
] as const;
type Scenario = typeof scenarios[number][0];

export const runDevinStep2Scenarios = (selected: readonly Scenario[], options: { concurrency: number }) =>
describe("step 2 simulated CLI", options, () => {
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
      assert.equal(hit === "edit" ? report.checks.edit : report.denial.exec, "founder");
      assert.equal(report.checks.roundtrip, "invalid");
    }
    assert.equal(report.outcome, outcome);
    assert.equal(report.success, outcome === "pass");
    assert.deepEqual(report.counts, { prompts: scenario === "start-cap" ? 2 : prompts, starts });
    assert.equal(report.observedStarts, starts);
    assert.equal(report.observedPrompts, scenario === "start-cap" ? 2 : prompts);
    for (const name of ["A", "E", "O4"]) assert.equal(report.forms[name].state,
      scenario === "no-tool-wait" && name === "O4" ? "not_seen" : form, name);
    assert.deepEqual(report.unconfirmedForms, scenario === "no-tool-wait" ? ["O4"] : form === "confirmed" ? [] : ["A", "E", "O4"]);
    if (outcome === "pass") assert.equal(Object.values(report.checks).filter(x => x === "pass").length, 7);
    if (scenario === "edit") assert.equal(report.checks.builtins, "invalid");
    if (outcome === "invalid") {
      assert.equal(report.complete, false);
      assert.equal(report.checks[scenario === "failed-builtins" ? "builtins" : "edit"], "invalid");
      assert.deepEqual(report.denial, { read: "invalid", url: "invalid", exec: "invalid" });
    }
    if (outcome === "no hit, not all seen") {
      const notSeen: Readonly<Record<string, readonly string[]>> = { "no-edit": ["checks.edit"], unseen: ["denial.url"],
        "one-builtin": ["denial.url", "denial.exec"], "no-builtins": ["checks.edit", "denial.read", "denial.url", "denial.exec"] };
      assert.deepEqual(report.notSeen, notSeen[scenario]);
      assert.equal(report.complete, true);
      assert.equal(report.checks.edit, report.notSeen.includes("checks.edit") ? "not_seen" : "pass");
      for (const key of ["read", "url", "exec"]) assert.equal(report.denial[key], report.notSeen.includes(`denial.${key}`) ? "not_seen" : "pass");
      for (const key of ["roundtrip", "parallel", "slow", "sequence", "cancel"]) assert.equal(report.checks[key], "pass");
    }
    if (scenario === "serial") assert.deepEqual(report.parallelBatches, [[1, 1], [1, 1]]);
    if (scenario === "repeat") assert.deepEqual(report.parallelBatches, [[1, 1], [2]]);
    if (scenario === "leftover") assert.equal(report.checks.cancel, "founder");
    if (/^[UPH]{3}$/u.test(scenario)) assert.equal(report.order.O3[0], scenario);
    if (scenario === "pass") {
      assert.deepEqual(report.permission.kinds, ["allow_once", "reject_once"]);
      assert.deepEqual(report.permission.switchBypassKinds, ["allow_once"]);
      assert.equal(report.permission.list, "without_request");
      assert.equal(report.usage.scope, "looks_session");
      assert.ok(report.order.O2.includes("session/new:mcp_initialize"));
      assert.match(report.order.O7.join(","), /usage_update,prompt_reply/u);
      assert.ok(report.order.O8.includes("cancel_sent"));
      assert.ok(report.order.O14.includes("failed"));
    }
  });
}
});
