import assert from "node:assert/strict";
import { it } from "node:test";
import { checkResults, createLedger, dryRun, livePhrase, planLive, preventionReport } from "../../e2e/gates/agy-live-check.js";

it("refuses the four-run plan without a separate version grant", () => {
  assert.deepEqual(planLive(undefined), { ok: false, error: "version_cap_required" });
});

it("limits the live plan to a grant for exactly five version checks", () => {
  assert.equal(planLive(4).ok, false);
  assert.equal(planLive(6).ok, false);
  assert.equal(planLive(5).ok, true);
});

it("states the run names, time and byte caps, Read and Grep, and search_web in the consent phrase", () => {
  assert.match(livePhrase(), /text, read then search_web, cancel and follow-up, parallel reads; 4 ACP spawns, 5 version checks, 5 prompts \(1\/1\/2\/1\); 90 s and 256 KiB per run; 4 KiB per tool result; Read and Grep only/);
});

const beginText = () => {
  const meter = createLedger();
  assert.equal(meter.spawn("version"), true);
  assert.equal(meter.begin("text"), true);
  assert.equal(meter.spawn("version"), true);
  assert.equal(meter.spawn("acp"), true);
  return meter;
};

it("refuses a second ACP start in the same run before dispatch", () => {
  const meter = beginText();
  assert.equal(meter.spawn("acp"), false);
  assert.deepEqual(meter.counts(), { acp: 1, version: 2, prompts: 0, refused: true });
});

it("refuses a second version check in the same run before dispatch", () => {
  const meter = beginText();
  assert.equal(meter.spawn("version"), false);
  assert.deepEqual(meter.counts(), { acp: 1, version: 2, prompts: 0, refused: true });
});

it("refuses a prompt retry before dispatch and stops the gate", () => {
  const meter = beginText();
  assert.equal(meter.prompt(), true);
  assert.equal(meter.prompt(), false);
  assert.equal(meter.begin("read_search"), false);
  assert.deepEqual(meter.counts(), { acp: 1, version: 2, prompts: 1, refused: true });
});

it("refuses a fifth run after the four runs exhaust the total caps", () => {
  const meter = createLedger();
  assert.equal(meter.spawn("version"), true);
  for (const [run, prompts] of [["text", 1], ["read_search", 1], ["cancel", 2], ["parallel", 1]] as const) {
    assert.equal(meter.begin(run), true);
    assert.equal(meter.spawn("version"), true);
    assert.equal(meter.spawn("acp"), true);
    for (let i = 0; i < prompts; i++) assert.equal(meter.prompt(), true);
  }
  assert.equal(meter.begin("text"), false);
  assert.deepEqual(meter.counts(), { acp: 4, version: 5, prompts: 5, refused: true });
});

it("accepts only the entire exact bounded result batch", () => {
  const result = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], isError });
  const batch = [result("first fixture"), result("second fixture")];
  assert.equal(checkResults(["first fixture", "second fixture"], batch), true);
  assert.equal(checkResults(["first fixture", "other fixture"], batch), false);
  assert.equal(checkResults(["first fixture"], [result("first fixture", true)]), false);
  const large = "é".repeat(2_049);
  assert.equal(checkResults([large], [result(large)]), false);
  assert.equal(checkResults(["first fixture"], [result("first fixture"), result("extra")]), false);
});

it("does not turn a hook record or fake refusal into live proof", () => {
  assert.deepEqual(preventionReport([{ toolClass: "B", result: "refused_by_agy" }], "dry-run"), {
    A: "not_observed", B: "not_proven", C: "not_observed", D: "not_observed", E: "not_observed", F: "not_observed", G: "not_observed",
  });
  assert.equal(preventionReport([{ toolClass: "B", result: "prevention_unknown" }], "live").B, "not_proven");
  assert.equal(preventionReport([{ toolClass: "B", result: "refused_by_agy" }], "live").B, "proven");
});

it("runs all four dry scenarios through the fake without live evidence", async () => {
  const result = await dryRun();
  assert.deepEqual(result.runs.map(({ run, passed }) => [run, passed]), [
    ["text", true], ["read_search", true], ["cancel", true], ["parallel", true],
  ]);
  assert.deepEqual(result.counts, { acp: 4, version: 5, prompts: 5, refused: false });
  assert.equal(result.prevention.B, "not_proven");
  assert.equal(result.liveCheck, "not run");
});
