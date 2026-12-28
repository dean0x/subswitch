import assert from "node:assert/strict";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it, type TestContext } from "node:test";
import type { GrokFakeRecord } from "../helpers/grok-fake-acp.js";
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
  assert.deepEqual(report.counts, { starts: 2, prompts: 4, modelCalls: 12, versions: 2, selfTests: 12 });
  assert.equal(report.reports[2].refused, 4);
  assert.deepEqual(report.reports.map((row: { failedWithText: object }) => row.failedWithText),
    [{ count: 0, names: [] }, { count: 0, names: [] }, { count: 1, names: ["search_replace"] }, { count: 0, names: [] }]);
  assert.deepEqual(report.reports.map((row: { startsWithSlash: boolean }) => row.startsWithSlash), [false, false, false, true]);
  assert.ok(report.reports[0].completedBridgeCalls > 0);
  assert.deepEqual(report.listedCommands, ["help", "context"]);
  assert.match(report.head, /^[0-9a-f]{40}$/u);
  assert.equal(report.sha, report.head);
  assert.deepEqual(report.reports.map((row: { chat: number }) => row.chat), [1, 2, 1, 1]);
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
  const status = await runGate(["--dry-run", "--scratch-root", dir], {}, line => lines.push(line), { fakeModel: "grok-4.7" });
  assert.equal(status, 1, lines[0]);
  const report = JSON.parse(lines[0] ?? "null");
  assert.deepEqual(report.modelChecks.map((item: { verdict: string }) => item.verdict), ["refused", "confirmed"]);
  assert.equal(report.rows.second_model.next, "release_possible");
  assert.equal(report.rows.edit.result, "pass");
  assert.equal(report.rows.large_result.result, "pass");
  assert.equal(report.rows.wait.result, "not_run");
  assert.equal(report.rows.own_tools.result, "pass");
  assert.equal(report.counts.starts, 2);
  assert.equal(report.counts.prompts, 3);
  assert.equal(report.rows.slash_text.result, "pass");
});

for (const [fakeCommand, result, cause] of [["runs", "fail", "own_command"], ["none", "not_proven", "not_proven"]] as const) {
  it(`does not pass the text with a slash when the program ${fakeCommand === "runs" ? "runs its own command" : "lists no command"}`, async t => {
    const dir = await root(t), lines: string[] = [];
    assert.equal(await runGate(["--dry-run", "--scratch-root", dir], {}, line => lines.push(line), { fakeCommand }), 1);
    const { slash_text: row, own_tools } = JSON.parse(lines[0] ?? "null").rows;
    assert.deepEqual([own_tools.result, row.result, row.cause], ["pass", result, cause]);
  });
}

for (const signal of ["SIGINT", "SIGHUP"] as const) {
  it(`stops the client and removes the chat after ${signal} during the first tool call`, async t => {
    const dir = await root(t), lines: string[] = [];
    const status = await runGate(["--dry-run", "--scratch-root", dir], {}, line => lines.push(line),
      { onFirstTool: () => process.emit(signal) });
    assert.equal(status, 1, lines[0]);
    const report = JSON.parse(lines[0] ?? "null");
    assert.equal(report.fault, "signal");
    assert.equal(report.counts.prompts, 1);
    assert.equal(report.counts.starts, 1);
    assert.equal(report.rows.cleanup.result, "pass", lines[0]);
  });
}

for (const { name, rehearsal, fault, starts, prompts } of [
  // The client holds its first tool call until the check stops it, so only the time limit can end this run.
  { name: "the total time limit", rehearsal: { totalMs: 5_000, onFirstTool: (signal: AbortSignal) => once(signal, "abort") },
    fault: "time_limit", starts: 1, prompts: 1 },
  // One call for the prompt and one for each of the first two tool calls.
  { name: "the model call cap", rehearsal: { caps: { modelCalls: 3 } }, fault: "model_calls_cap", starts: 1, prompts: 1 },
  // The subagent starts the second chat. Its prompt is over the cap.
  { name: "the prompt cap", rehearsal: { caps: { prompts: 1 } }, fault: "prompts_cap", starts: 2, prompts: 1 },
] as const) {
  it(`stops everything at ${name}`, async t => {
    const dir = await root(t), lines: string[] = [];
    const status = await runGate(["--dry-run", "--scratch-root", dir], {}, line => lines.push(line), rehearsal);
    assert.equal(status, 1, lines[0]);
    const report = JSON.parse(lines[0] ?? "null");
    assert.equal(report.fault, fault, lines[0]);
    // The limit of one prompt gives the same code, but only after 18 seconds.
    assert.ok(report.elapsedMs < 15_000, "the injected limit did not stop the run");
    assert.deepEqual([report.counts.starts, report.counts.prompts], [starts, prompts]);
    assert.equal(report.rows.cleanup.cause, "pass", lines[0]);
    // The records of the fake program and the folders are evidence apart from the report.
    const [runFolder = ""] = await readdir(dir);
    const records = (await readFile(join(dir, runFolder, "grok-home", "grok-fake.log"), "utf8")).trim().split("\n")
      .map(line => JSON.parse(line) as GrokFakeRecord);
    assert.equal(records.filter(row => row.kind === "request" && row["method"] === "session/prompt").length, prompts);
    const started = records.filter(row => row.kind === "start");
    assert.ok(started.length > starts);
    for (const { pid } of started) assert.throws(() => process.kill(Number(pid), 0), { code: "ESRCH" });
    for (const { cwd } of started) await assert.rejects(access(dirname(String(cwd))), { code: "ENOENT" }, "a private chat folder stays");
  });
}
