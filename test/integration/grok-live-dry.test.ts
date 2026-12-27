import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { runGate } from "../../e2e/gates/grok-live-check.js";
import { createBudget } from "../../e2e/gates/grok-live-budget.js";
import { probeRelay } from "../../e2e/gates/grok-live-relay.js";
import { wireEvidence } from "../../e2e/gates/grok-live-wire.js";

const root = async (t: TestContext) => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "grok-live-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

it("prints the go line and caps without setup", async () => {
  const lines: string[] = [];
  assert.equal(await runGate(["--print"], {}, line => lines.push(line)), 0);
  const printed = JSON.parse(lines[0] ?? "null");
  assert.equal(printed.goFile, "grok-live-2.go");
  assert.equal(printed.caps.modelCalls, 40);
});

it("refuses CI before it touches the scratch folder", async t => {
  const dir = await root(t), lines: string[] = [];
  assert.equal(await runGate(["--live", "--scratch-root", dir, "--expect-head", "a".repeat(40)], { CI: "1" }, line => lines.push(line)), 2);
  assert.deepEqual(JSON.parse(lines[0] ?? "null"), { success: false, reason: "ci" });
  assert.deepEqual(await readdir(dir), []);
});

it("passes each rehearsal row against the production relay and a fake program", async t => {
  const dir = await root(t), lines: string[] = [];
  const status = await runGate(["--dry-run", "--scratch-root", dir], {}, line => lines.push(line));
  assert.equal(status, 0, lines[0]);
  const report = JSON.parse(lines[0] ?? "null");
  assert.deepEqual(report.counts, { starts: 2, prompts: 3, modelCalls: 11, versions: 2, selfTests: 12 });
  assert.equal(report.reports[2].refused, 4);
  assert.deepEqual(report.reports.map((row: { chat: number }) => row.chat), [1, 2, 1]);
  assert.equal(report.reserve, "not_sent");
  for (const row of Object.values(report.rows) as { result: string }[]) assert.equal(row.result, "pass");
});

it("refuses an upstream model request without a Grok start", async t => {
  const dir = await root(t), configFile = join(dir, "probe.json"), cache = join(dir, "cache");
  await Promise.all([writeFile(configFile, "{}"), mkdir(cache)]);
  const faults: string[] = [], stop = (fault: string) => faults.push(fault), budget = createBudget(stop);
  const built = await probeRelay({ configFile, cache, home: dir, path: dir, fakePath: join(dir, "grok"), key: "test-key",
    signal: AbortSignal.timeout(5_000), wire: wireEvidence(budget, stop), budget, stop, dry: true, beforeAgent: () => false });
  assert.ok(built.ok);
  t.after(async () => { await built.value.stop(); });
  const response = await fetch(`http://127.0.0.1:${built.value.port}/v1/messages`, { method: "POST", signal: AbortSignal.timeout(3000),
    headers: { authorization: "Bearer test-key", "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 1, messages: [{ role: "user", content: "test" }] }) });
  assert.equal(response.status, 403);
  await response.arrayBuffer();
  assert.equal(built.value.anthropicRequests(), 1);
  assert.deepEqual(faults, ["anthropic_request"]);
  assert.equal(budget.counts().starts, 0);
});

it("keeps the model refusal separate and uses only the remaining start", async t => {
  const dir = await root(t), lines: string[] = [];
  const status = await runGate(["--dry-run", "--scratch-root", dir], {}, line => lines.push(line), undefined, "grok-4.7");
  assert.equal(status, 1, lines[0]);
  const report = JSON.parse(lines[0] ?? "null");
  assert.deepEqual(report.modelChecks.map((item: { verdict: string }) => item.verdict), ["refused", "confirmed"]);
  assert.equal(report.rows.second_model.next, "release_possible");
  assert.equal(report.rows.edit.result, "pass");
  assert.equal(report.rows.large_result.result, "pass");
  assert.equal(report.rows.wait.result, "not_run");
  assert.equal(report.rows.own_tools.result, "pass");
  assert.equal(report.counts.starts, 2);
  assert.equal(report.counts.prompts, 2);
});

for (const signal of ["SIGINT", "SIGHUP"] as const) {
  it(`stops the client and removes the chat after ${signal} during the first tool call`, async t => {
    const dir = await root(t), lines: string[] = [];
    const status = await runGate(["--dry-run", "--scratch-root", dir], {}, line => lines.push(line), () => process.emit(signal));
    assert.equal(status, 1, lines[0]);
    const report = JSON.parse(lines[0] ?? "null");
    assert.equal(report.fault, "signal");
    assert.equal(report.counts.prompts, 1);
    assert.equal(report.counts.starts, 1);
    assert.equal(report.rows.cleanup.result, "pass", lines[0]);
  });
}
