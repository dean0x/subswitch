import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { it } from "node:test";
import { runDevinGate } from "../../e2e/gates/devin-live-check.js";
import { runDevinStep2Scenarios, setup } from "../helpers/devin-step2-scenarios.js";

runDevinStep2Scenarios([
  "pass", "serial", "repeat", "start-cap", "prompt-cap", "leftover", "phrase", "short-hold", "env",
], { concurrency: 4 });

it("does not combine signals from separate tool calls and reads nested usage", async t => {
  const { args, io, out } = await setup(t);
  const code = await runDevinGate(args, io, "split-order");
  const report = JSON.parse(out.at(-1) ?? "{}");
  assert.deepEqual([code, report.checks.roundtrip, report.order.O3, report.usage.scope], [1, "not_seen", [], "looks_session"]);
  assert.equal(report.outcome, "not_seen");
  assert.deepEqual(report.notSeen, ["checks.edit", "checks.roundtrip"]);
  assert.deepEqual(report.unconfirmedForms, ["A", "O4"]);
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
