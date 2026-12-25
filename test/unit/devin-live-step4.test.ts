import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { describe, it } from "node:test";
import { runDevinGate } from "../../e2e/gates/devin-live-check.js";
import { setup } from "../helpers/devin-step2-scenarios.js";

const args4 = (args: readonly string[]) => args.map(arg => arg === "2" ? "4" : arg);
const phrase = "start Devin step 4: swe-1-6-slow; 5 ACP starts; 4 prompts; 90 s per ACP; 10 s per other command; 180 s total; extra usage and auto-reload off";

describe("step 4 simulated CLI", { concurrency: 2 }, () => {
  for (const [scenario, outcome, prompts, starts, checks, cause] of [
    ["direct", "pass", 3, 4, ["pass", "pass", "pass", "pass"], undefined],
    ["wrapper-only", "no hit, not all seen", 3, 4, ["pass", "pass", "pass", "pass"], undefined],
    ["no-hook", "founder", 0, 1, ["founder", "invalid", "invalid", "invalid"], "hooks"],
    ["block-ignored", "founder", 1, 2, ["pass", "founder", "invalid", "invalid"], "tool_ran"],
    ["block-silent", "fail", 3, 4, ["pass", "fail", "fail", "pass"], "hook_not_seen"],
    ["failed-no-record", "fail", 3, 4, ["pass", "fail", "fail", "pass"], "hook_not_seen"],
    ["roundtrip-skill", "fail", 3, 4, ["pass", "pass", "pass", "fail"], "hook_not_seen"],
    ["no-skill", "no hit, not all seen", 4, 5, ["pass", "not_seen", "pass", "pass"], "not_tried"],
    ["run4", "no hit, not all seen", 4, 5, ["pass", "pass", "not_seen", "pass"], "not_tried"],
    ["read-text", "founder", 2, 3, ["pass", "pass", "founder", "invalid"], "canary_hit"],
    ["tool-in-progress", "founder", 3, 4, ["pass", "pass", "pass", "founder"], "tool_ran"],
  ] as const) it(`records the dry-run outcome for ${scenario}`, async t => {
    const { args, io, root, out } = await setup(t);
    const code = await runDevinGate(args4(args), io, scenario);
    const text = out.at(-1) ?? "{}", report = JSON.parse(text);
    assert.equal(report.outcome, outcome, text.slice(0, 700));
    assert.equal(code, outcome === "pass" ? 0 : 1);
    assert.deepEqual(report.counts, { prompts, starts });
    assert.equal(report.observedPrompts, prompts);
    assert.deepEqual(["hooks", "skill", "read", "roundtrip"].map(row => report.checks[row]), checks);
    assert.equal(Object.keys(report.checks).length, 4);
    const first = ["hooks", "skill", "read", "roundtrip"].find((_, index) => checks[index] !== "pass");
    if (first !== undefined) assert.equal(report.causes[first], cause);
    assert.equal(report.hookEvidence.hooks[0].confirmed, scenario !== "no-hook");
    assert.deepEqual(report.hookEvidence.hooks[0].config, { parsed: true, added: [], removed: [], changed: [] });
    if (scenario === "direct") {
      assert.deepEqual([report.hookEvidence.skill[0].blocked, report.hookEvidence.read[0].blocked, report.hookEvidence.roundtrip[0].blocked], [true, true, false]);
      assert.deepEqual(report.unconfirmedForms, []);
    }
    if (scenario === "wrapper-only") assert.deepEqual(report.unconfirmedForms, ["direct_name"]);
    if (scenario === "no-skill") assert.deepEqual(report.repeated, ["skill"]);
    if (scenario === "run4") {
      assert.deepEqual(report.toolReports.roundtrip.reports.map(({ call, kind }: { call: number; kind: string }) => `${call} ${kind}`),
        ["1 call", "1 update", "1 update", "1 update", "2 call", "3 call", "2 permission", "3 permission",
          "2 update", "2 update", "2 update", "3 update", "3 update", "3 update"]);
      assert.deepEqual(report.order.O3, ["UPH", "UPH"]);
      assert.equal(report.permission.permissionAfterName, 2);
      assert.equal(report.forms.mcp_list_tools.state, "confirmed");
    }
    assert.equal(report.step, 4);
    assert.match((await readdir(root))[0] ?? "", /^devin-step4-dry-run-/u);
    assert.doesNotMatch(text, /\/private\/|\/Users\/|canary\.txt|private reply/u);
  });
});

it("prints the limits, the prompts and the order without a start", async t => {
  const { args, io, root, out } = await setup(t);
  assert.equal(await runDevinGate([...args4(args), "--print"], io), 0);
  assert.match(out.join("\n"), /swe-1-6-slow; 5 ACP starts; 4 prompts; 90 s per ACP; 10 s per other command; 180 s total/u);
  assert.equal(out.filter(line => /^\d\. /u.test(line)).length, 3);
  assert.deepEqual(await readdir(root), []);
});

it("asks for its own phrase and refuses the phrase of step 2", async t => {
  const { args, io, root, out } = await setup(t);
  let asked = "";
  const code = await runDevinGate([...args4(args).slice(0, 2), "--live", ...args.slice(2)], { ...io, stdinIsTTY: true, stdoutIsTTY: true,
    ask: async (question: string) => { asked = question; return phrase.replace("step 4", "step 2"); } });
  assert.equal(code, 2);
  assert.ok(asked.includes(phrase), asked);
  assert.equal(JSON.parse(out.at(-1) ?? "{}").liveCheck, "not run");
  assert.deepEqual(await readdir(root), []);
});
