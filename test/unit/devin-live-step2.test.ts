import assert from "node:assert/strict";
import { lstat, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { runDevinGate } from "../../e2e/gates/devin-live-check.js";

const setup = async (t: TestContext) => {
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
  ["unseen", "not_seen", 7, 3, "confirmed"], ["short-hold", "founder", 5, 3, "confirmed"],
  ["no-edit", "not_seen", 7, 3, "confirmed"], ["env", "pass", 7, 3, "confirmed"],
  ...["UPH", "UHP", "PUH", "PHU", "HUP", "HPU"].map(order => [order, "pass", 7, 3, "confirmed"] as const),
] as const;
describe("step 2 simulated CLI", { concurrency: 2 }, () => {
for (const [scenario, outcome, prompts, starts, form] of scenarios) {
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
    assert.equal(report.outcome, outcome);
    assert.deepEqual(report.counts, { prompts: scenario === "start-cap" ? 2 : prompts, starts });
    assert.equal(report.observedStarts, starts);
    assert.equal(report.observedPrompts, scenario === "start-cap" ? 2 : prompts);
    for (const name of ["A", "E", "O4"]) assert.equal(report.forms[name].state, form, name);
    if (outcome === "pass") assert.equal(Object.values(report.checks).filter(x => x === "pass").length, 7);
    if (scenario === "edit") assert.equal(report.checks.builtins, "not_seen");
    if (scenario === "no-edit") assert.deepEqual(Object.entries(report.checks).filter(([, state]) => state !== "pass"), [["edit", "not_seen"]]);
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

it("does not combine signals from separate tool calls and reads nested usage", async t => {
  const { args, io, out } = await setup(t);
  const code = await runDevinGate(args, io, "split-order");
  const report = JSON.parse(out.at(-1) ?? "{}");
  assert.deepEqual([code, report.checks.roundtrip, report.order.O3, report.usage.scope], [1, "not_seen", [], "looks_session"]);
});

for (const [flags, env, fault] of [
  [["--model", "opus"], {}, "invalid_input"], [["--live"], {}, "no_tty"],
  [["--live"], { CI: "" }, "ci"], [["--live"], { ANTHROPIC_BASE_URL: "https://invalid.example" }, "client_override"],
] as const) {
  it(`refuses ${fault} before any start`, async t => {
    const { args, io, root, out } = await setup(t);
    const code = await runDevinGate([...args, ...flags], { ...io, env }, "pass");
    assert.equal(code, 2);
    assert.equal(JSON.parse(out.at(-1) ?? "{}").code, fault);
    assert.deepEqual(await readdir(root), []);
  });
}

it("prints the closed model, limits and exact prompt list without a start", async t => {
  const { args, io, root, out } = await setup(t);
  assert.equal(await runDevinGate([...args, "--print", "--model", "swe-2-flash-medium"], io), 0);
  assert.match(out.join("\n"), /swe-2-flash-medium.*6 ACP starts.*8 prompts/u);
  assert.match(out.join("\n"), /extra usage and auto-reload/u);
  assert.equal(out.filter(line => /^\d\. /u.test(line)).length, 7);
  assert.deepEqual(await readdir(root), []);
});
