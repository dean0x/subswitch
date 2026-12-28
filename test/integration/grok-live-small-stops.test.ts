/** Each hard stop of the small mode ends the whole run, and the report names the stop. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { it } from "node:test";
import { rehearseSmall, type SmallRehearsal } from "../helpers/grok-live-rehearsal.js";

for (const { name, rehearsal, fault, counts, rows } of [
  // The program closes the call, and the new chat would be one start too many.
  { name: "the start cap", rehearsal: { callLimitMs: 600, caps: { starts: 1 } }, fault: "starts_cap", counts: [1, 3],
    rows: { slash_first: "pass", slash_later: "pass", wait: "not_proven:starts_cap" } },
  // The message for the wait is over the cap.
  { name: "the prompt cap", rehearsal: { caps: { prompts: 2 } }, fault: "prompts_cap", counts: [1, 2],
    rows: { slash_first: "pass", slash_later: "pass", wait: "not_run:prompts_cap" } },
  // One call for each of the three prompts, and one for the tool call of the wait.
  { name: "the model call cap", rehearsal: { caps: { modelCalls: 4 } }, fault: "model_calls_cap", counts: [1, 3],
    rows: { slash_first: "pass", slash_later: "pass", wait: "not_proven:model_calls_cap" } },
  // The client holds its Bash call until the check stops it, so only the time limit can end this run.
  { name: "the total time limit", rehearsal: { totalMs: 8_000, onFirstTool: (signal: AbortSignal) => once(signal, "abort") },
    fault: "time_limit", counts: [1, 3], rows: { slash_first: "pass", slash_later: "pass", wait: "not_proven:time_limit" } },
] as readonly { name: string; rehearsal: SmallRehearsal; fault: string; counts: number[]; rows: object }[]) {
  it(`stops the small run at ${name}`, async t => {
    const { status, text, report, causes, records } = await rehearseSmall(t, rehearsal);
    assert.equal(status, 1, text);
    assert.equal(report.fault, fault, text);
    assert.deepEqual([report.counts.starts, report.counts.prompts], counts);
    assert.deepEqual(causes, { ...rows, anthropic: "pass", cleanup: "pass" });
    assert.ok(report.elapsedMs < 15_000, "the injected limit did not stop the run");
    const started = (await records()).filter(row => row.kind === "start");
    for (const { pid } of started) assert.throws(() => process.kill(Number(pid), 0), { code: "ESRCH" });
  });
}
