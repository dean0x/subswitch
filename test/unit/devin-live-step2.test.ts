import assert from "node:assert/strict";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { runDevinGate } from "../../e2e/gates/devin-live-check.js";
import { runDevinStep2Scenarios, setup } from "../helpers/devin-step2-scenarios.js";

runDevinStep2Scenarios([
  "pass", "serial", "repeat", "start-cap", "prompt-cap", "leftover", "leftover-early-exit", "phrase", "short-hold", "env", "slow-cancel",
], { concurrency: 4 });

it("does not combine signals from separate tool calls and reads nested usage", async t => {
  const { args, io, out } = await setup(t);
  const code = await runDevinGate(args, io, "split-order");
  const report = JSON.parse(out.at(-1) ?? "{}");
  // The first call has no tool report. The order is the one of the second call, and the row still needs both.
  assert.deepEqual([code, report.checks.roundtrip, report.order.O3, report.usage.scope], [1, "not_seen", ["PUH"], "unknown_probably_session"]);
  assert.equal(report.causes.roundtrip, "order_not_seen");
  assert.equal(report.outcome, "not_seen");
  assert.deepEqual(report.notSeen, ["checks.edit", "checks.roundtrip"]);
  assert.deepEqual(report.unconfirmedForms, ["A", "O4"]);
});

it("makes a private evidence folder only below a folder that exists", async t => {
  const { args, io, root, out } = await setup(t);
  const inside = (path: string) => [...args.slice(0, -1), path];
  assert.equal(await runDevinGate(inside(join(root, "missing", "evidence")), io, "empty-edit"), 2);
  assert.equal(JSON.parse(out.at(-1) ?? "{}").code, "evidence_root_invalid");
  assert.deepEqual(await readdir(root), []);
  const made = join(root, "evidence");
  assert.equal(await runDevinGate(inside(made), io, "empty-edit"), 1);
  assert.equal((await lstat(made)).mode & 0o777, 0o700);
  assert.equal((await readdir(made)).length, 1);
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
  assert.match(out.join("\n"), /swe-2-flash-medium; 9 ACP starts; 14 prompts; 540 s per ACP;.*900 s total/u);
  assert.match(out.join("\n"), /extra usage and auto-reload/u);
  assert.ok(out.includes("Prompts 5 to 9 run first."));
  assert.ok(out.includes("6. Call ProbeLeft and ProbeRight together, before either returns. After both results, name 20 animals."));
  assert.ok(out.includes("7. Call ProbeSlow once. After its result, reply with one word."));
  assert.equal(out.filter(line => /^\d\. /u.test(line)).length, 9);
  assert.equal(out.filter(line => /^Repeat of [1-4],/u.test(line)).length, 4);
  assert.deepEqual(await readdir(root), []);
});
