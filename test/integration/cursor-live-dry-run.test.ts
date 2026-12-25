import assert from "node:assert/strict";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { fixture } from "../helpers/cursor-live-dry-run.js";

it("passes the three simulated scenarios and writes only closed report fields", async (t) => {
  const site = await fixture();
  t.after(site.remove);
  const old = join(site.scratchRoot, "cache/subswitch/cursor-sdk/home/.cursor/projects/earlier-port/agent-transcripts/chat");
  const transcript = join(old, "old-transcript.jsonl");
  await mkdir(old, { recursive: true, mode: 0o700 });
  await writeFile(transcript, "fictional old text\n", { mode: 0o600 });
  const report = await site.run();
  assert.ok((await lstat(transcript)).isFile());
  assert.equal(report.mode, "simulated");
  assert.equal(report.code, null);
  assert.equal(report.success, true);
  assert.deepEqual(report.budget, { sends: 4, modelCallsReserved: 18, modelCallsCounted: 7 });
  assert.deepEqual(report.scenarios.map(({ id, code, guard, usageRecords }) => ({ id, code, sends: guard?.sends,
    calls: guard?.modelCalls, tools: guard?.toolsUsed, usageRecords })), [
    { id: "L1", code: null, sends: 1, calls: 2, tools: ["Read"], usageRecords: 1 },
    { id: "L2", code: null, sends: 2, calls: 3, tools: ["Read", "ToolSearch", "mcp__plugin_sample-words_words__lookup"], usageRecords: 2 },
    { id: "L3", code: null, sends: 1, calls: 2, tools: ["Read"], usageRecords: 1 },
  ]);
  for (const { id, guard, observation } of report.scenarios) {
    const calls = id === "L2" ? 3 : 2;
    assert.deepEqual(guard?.tokens, { input: 100 * calls, output: 10 * calls, cacheRead: 40 * calls, cacheWrite: 5 * calls });
    assert.equal(guard?.laterText, id === "L2" ? "in_history" : "after_result");
    assert.equal(observation?.final, true);
    assert.equal(observation?.programStarts, 0);
    assert.equal(observation?.refusedHosts, 0);
    assert.equal(observation?.connections, 0);
  }
  const text = await site.reportText();
  assert.ok(text === `${JSON.stringify(report, null, 2)}\n`, "The file must contain the report and nothing else.");
  assert.doesNotMatch(text, /(?:marble|lantern|harbor|finish)-[a-f0-9]{8}|sample word|First load one tool|Also put the word|[\\/]/i);
  const hosts = site.hosts();
  assert.equal(hosts.length, 3);
  for (const pid of hosts) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

it("stops after the first scenario if a new transcript stays in the SDK home", async (t) => {
  const site = await fixture({ sdk: { leakTranscript: true } });
  t.after(site.remove);
  const report = await site.run();
  assert.equal(report.success, false);
  assert.equal(report.code, "sdk_home_files");
  assert.deepEqual(report.scenarios.map(({ id, code }) => [id, code]), [["L1", "sdk_home_files"]]);
  assert.doesNotMatch(await site.reportText(), /fictional-(?:project|transcript)|The sample word/);
});
