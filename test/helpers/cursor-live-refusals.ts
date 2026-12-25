import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { CheckCode } from "../../e2e/gates/cursor-live-check.js";
import type { FakeSdkSendScript } from "./cursor-fake-sdk.js";
import { fixture } from "./cursor-live-dry-run.js";

const CLIENT = fileURLToPath(new URL("../fixtures/cursor-live-refusal-client.mjs", import.meta.url));
export const BAD = "fictional-test-value";
export type Send = FakeSdkSendScript["sends"][number];
export const one = (send: Send): readonly FakeSdkSendScript[] => [{ sends: [send] }];
export const count = (steps: number): Send => Array.from({ length: steps }, (_, i) => ["counted", `model-${i}`]);
export const quiet: Send = [["text", "sample response"]];

export interface RefusalCase {
  readonly name: string;
  readonly code: CheckCode;
  readonly sends: number;
  readonly mode?: string;
  readonly bad?: string;
  readonly scripts?: readonly FakeSdkSendScript[];
  readonly sdk?: Readonly<Record<string, unknown>>;
  readonly abort?: true;
  readonly limitMs?: number;
  readonly statuses?: string;
}

const contents = (path: string) => readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error;
  return "";
});
async function interruptAfterSend(path: string, stop: () => void, controller: AbortController) {
  for (let i = 0; i < 200; i++) {
    if ((await contents(path)).length > 0) { stop(); return; }
    await delay(20);
  }
  controller.abort();
  assert.fail("The SDK did not start the send before the deadline.");
}

async function dry(t: TestContext, c: RefusalCase) {
  const parent = await mkdtemp(join(tmpdir(), "cursor-refusal-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const trace = join(parent, "sdk-sends");
  const pids = join(parent, "clients");
  const controller = new AbortController();
  const site = await fixture({ parent, scripts: c.scripts ?? one(quiet), signal: controller.signal,
    sdk: { ...c.sdk, sendTrace: trace }, client: { command: process.execPath, args: [CLIENT, c.mode ?? "standard", c.bad ?? BAD] } });
  t.after(site.remove);
  return { site, trace, pids, parent, controller };
}

function deadline(t: TestContext, limit: number) {
  const clock = AbortSignal.timeout.bind(AbortSignal);
  const expiry = new AbortController();
  t.mock.method(AbortSignal, "timeout", (ms: number) => ms === limit ? expiry.signal : clock(ms));
  return () => expiry.abort(new DOMException("Fixture deadline", "TimeoutError"));
}

async function assertRelayClosed(parent: string) {
  const port = Number((await contents(join(parent, "ports"))).trim());
  assert.ok(Number.isInteger(port) && port > 0 && port < 65_536);
  const socket = connect({ host: "127.0.0.1", port, signal: AbortSignal.timeout(1_000) });
  try { await assert.rejects(once(socket, "connect"), { code: "ECONNREFUSED" }); }
  finally { socket.destroy(); }
}

/** Node 22 applies the test timeout to a whole test file, so the refusal cases are in more than one file. */
export const testRefusal = (c: RefusalCase): void => {
  it(`stops the simulated check on ${c.name}`, async (t) => {
    const { site, trace, pids, parent, controller } = await dry(t, c);
    const stop = c.limitMs !== undefined ? deadline(t, c.limitMs) : c.abort === true ? () => controller.abort() : undefined;
    const [report] = await Promise.all([site.run(), ...(stop === undefined ? [] : [interruptAfterSend(trace, stop, controller)])]);
    assert.equal(report.success, false);
    assert.equal(report.mode, "simulated");
    assert.equal(report.code, c.code);
    assert.deepEqual(report.scenarios.map(({ id, code }) => [id, code]), [["L1", c.code]]);
    assert.equal(await contents(trace), "send\n".repeat(c.sends));
    assert.ok(!(await site.reportText()).includes(c.bad ?? BAD), "The report contains fixture text.");
    const clients = (await contents(pids)).trim().split("\n").filter(Boolean).map(Number);
    assert.equal(clients.length, 1);
    const hosts = site.hosts();
    const noHost = c.mode === "client" || c.mode === "bad-key" || c.mode === "bad-endpoint" || c.mode === "request-cap";
    assert.equal(hosts.length, noHost ? 0 : 1);
    for (const pid of [...clients, ...hosts]) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    if (c.statuses !== undefined) assert.ok((await contents(join(parent, "statuses"))).startsWith(c.statuses));
    if (stop !== undefined) await assertRelayClosed(parent);
  });
};
