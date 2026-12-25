import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { CheckCode } from "../../e2e/gates/cursor-live-check.js";
import type { FakeSdkSendScript } from "../helpers/cursor-fake-sdk.js";
import { fixture } from "../helpers/cursor-live-dry-run.js";

const CLIENT = fileURLToPath(new URL("../fixtures/cursor-live-refusal-client.mjs", import.meta.url));
const BAD = "fictional-test-value";
type Send = FakeSdkSendScript["sends"][number];
const one = (send: Send): readonly FakeSdkSendScript[] => [{ sends: [send] }];
const count = (steps: number): Send => Array.from({ length: steps }, (_, i) => ["counted", `model-${i}`]);
const quiet: Send = [["text", "sample response"]];

interface Case {
  readonly name: string;
  readonly code: CheckCode;
  readonly sends: number;
  readonly mode?: string;
  readonly bad?: string;
  readonly scripts?: readonly FakeSdkSendScript[];
  readonly sdk?: Readonly<Record<string, unknown>>;
  readonly abort?: true;
}
const cases: readonly Case[] = [
  { name: "foreign tool", code: "foreign_tool", sends: 1, scripts: one([["update", { type: "shell-tool-call-delta", command: BAD }]]) },
  { name: "wrong argument", code: "tool_call", sends: 1, scripts: one([["tool", "model", "r", "Read", { file_path: BAD }], ["hang"]]) },
  { name: "wrong result", code: "tool_result", sends: 1, mode: "wrong-result",
    scripts: one([["read", "model", "a", "alpha.txt"], ["read", "model", "b", "beta.txt"], ["hang"]]) },
  { name: "private prompt", code: "private_text", sends: 0, mode: "private", bad: `${BAD}@example.invalid` },
  { name: "foreign rule", code: "rule_text", sends: 0, mode: "rule", bad: `Bash(${BAD})` },
  { name: "send cap", code: "send_cap", sends: 8, mode: "send-cap",
    scripts: [{ sends: Array.from({ length: 9 }, () => [...count(1), ...quiet]) }] },
  { name: "model-call budget", code: "model_call_cap", sends: 4, mode: "call-cap",
    scripts: [{ sends: Array.from({ length: 5 }, () => quiet) }] },
  { name: "per-send model-call cap", code: "run_limit_reached", sends: 1, scripts: one(count(13)) },
  { name: "provider refusal", code: "provider_refusal", sends: 1,
    scripts: one([["reject", { code: "OPENAI", message: `blocked under the model provider's usage guidelines: ${BAD}` }]]) },
  { name: "usage limit", code: "usage_limit", sends: 1, scripts: one([["reject", { code: "PRO_USER_USAGE_LIMIT", message: BAD }]]) },
  { name: "refused host", code: "refused_host", sends: 1, scripts: one([["lookup", "127.0.0.1"], ["hang"]]) },
  { name: "program attempt", code: "program_start", sends: 1, sdk: { observerProgram: true }, scripts: one([["observeProgram"], ["hang"]]) },
  { name: "client error", code: "client_failed", sends: 0, mode: "client" },
  { name: "signal during the run", code: "interrupted", sends: 1, abort: true, scripts: one([["hang"]]) },
];

const contents = (path: string) => readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error;
  return "";
});
async function interruptAfterSend(path: string, controller: AbortController) {
  for (let i = 0; i < 200; i++) {
    if ((await contents(path)).length > 0) { controller.abort(); return; }
    await delay(20);
  }
  controller.abort();
  assert.fail("The SDK did not start the send before the deadline.");
}

async function dry(t: TestContext, c: Case) {
  const parent = await mkdtemp(join(tmpdir(), "cursor-refusal-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const trace = join(parent, "sdk-sends");
  const pids = join(parent, "clients");
  const controller = new AbortController();
  const site = await fixture({ parent, scripts: c.scripts ?? one(quiet), signal: controller.signal,
    sdk: { ...c.sdk, sendTrace: trace }, client: { command: process.execPath, args: [CLIENT, c.mode ?? "standard", c.bad ?? BAD] } });
  t.after(site.remove);
  return { site, trace, pids, controller };
}

for (const c of cases) {
  it(`stops the simulated check on ${c.name}`, async (t) => {
    const { site, trace, pids, controller } = await dry(t, c);
    const [report] = await Promise.all([site.run(), ...(c.abort === true ? [interruptAfterSend(trace, controller)] : [])]);
    assert.equal(report.success, false);
    assert.equal(report.mode, "simulated");
    assert.equal(report.code, c.code);
    assert.deepEqual(report.scenarios.map(({ id, code }) => [id, code]), [["L1", c.code]]);
    assert.equal(await contents(trace), "send\n".repeat(c.sends));
    assert.ok(!(await site.reportText()).includes(c.bad ?? BAD), "The report contains fixture text.");
    const clients = (await contents(pids)).trim().split("\n").filter(Boolean).map(Number);
    assert.equal(clients.length, 1);
    const hosts = site.hosts();
    assert.equal(hosts.length, c.mode === "client" ? 0 : 1);
    for (const pid of [...clients, ...hosts]) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  });
}
