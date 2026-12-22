import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it, type TestContext } from "node:test";
import { prepareAgyWorkspaces } from "../../src/agy-workspace.js";
import { err } from "../../src/result.js";
import { readAgyProcessStartTime } from "../../src/server.js";
import { hookFileFs } from "../helpers/agy-hook-files.js";
import { agyRelayFixture, agyRequest } from "../helpers/agy-relay-fixture.js";

it("drains held agy calls, revokes the session, cancels and cleans up before shutdown completes", async (t) => {
  const relay = await agyRelayFixture(t, { prompts: [[{ kind: "mcp", tools: ["Read", "List"] }]], cancel: "unclean", eof: "hold" });
  const response = await relay.post({ ...agyRequest("call the tools", false), tools: ["Read", "List"].map((name) => ({ name, input_schema: { type: "object" } })) });
  assert.equal(response.status, 200);
  assert.partialDeepStrictEqual(await response.json(), { stop_reason: "tool_use", content: [{ type: "tool_use" }, { type: "tool_use" }] });

  const start = performance.now();
  await relay.shutdown();
  assert.ok(performance.now() - start < 3000);
  assert.deepEqual(await readdir(join(relay.dir, "agy", String(relay.port))), []);
  const trace = await relay.trace();
  assert.equal(trace.match(/"kind":"mcp_result","isError":true/g)?.length, 2);
  assert.match(trace, /"kind":"mcp_close","status":404/);
  assert.match(trace, /"kind":"session\/cancel"/);
  const usageDir = join(relay.dir, "agy-usage", String(relay.port));
  const [file] = await readdir(usageDir);
  assert.ok(file);
  assert.match(await readFile(join(usageDir, file), "utf8"), /"outcome":"error"/);

  const refused = await relay.post(agyRequest("not a new turn"));
  assert.equal(refused.status, 503);
  assert.match(await refused.text(), /The relay will stop/);
  assert.equal(relay.starts, 1);
});

const scratch = async (t: TestContext) => {
  const path = await mkdtemp(join(tmpdir(), "agy-stop-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
};

const heldChild = async (t: TestContext, path: string) => {
  await writeFile(path, 'setTimeout(() => {}, 8000); process.stdout.write("ready\\n");\n');
  const child = spawn(process.execPath, [path], { detached: true, stdio: "pipe" });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); });
  const exited = once(child, "exit", { signal: AbortSignal.timeout(5000) });
  void exited.catch(() => undefined);
  await once(child.stdout, "data", { signal: AbortSignal.timeout(2000) });
  child.stdin.end();
  const { pid } = child;
  assert.ok(pid && pid > 1);
  return { pid, exited };
};

it("stops a stale child that ignores stdin EOF before it removes the workspace", async (t) => {
  const dir = await scratch(t);
  const child = await heldChild(t, join(dir, "held.mjs"));
  const entryPath = join(dir, "hook.mjs");
  await writeFile(entryPath, "", { mode: 0o600 });
  const port = 43226;
  const prepared = await prepareAgyWorkspaces(dir, port, { entryPath, fileFs: hookFileFs, sweep: () => false });
  assert.ok(prepared.ok);
  const workspace = await prepared.value.create();
  assert.ok(workspace.ok);
  try {
    const startTime = await readAgyProcessStartTime(child.pid);
    assert.ok(startTime.ok);
    assert.ok((await prepared.value.markPending(workspace.value)).ok);
    assert.ok((await prepared.value.markStarted(workspace.value, child.pid, startTime.value)).ok);
    const signals: (NodeJS.Signals | 0)[] = [];
    const swept = await prepareAgyWorkspaces(dir, port, { entryPath, fileFs: hookFileFs, processes: {
      groupId: async () => 1,
      startTime: readAgyProcessStartTime,
      signalGroup: (pid, signal) => {
        assert.equal(pid, child.pid);
        signals.push(signal);
        try { return process.kill(-pid, signal) ? "sent" : "unknown"; }
        catch (error) { return error instanceof Error && "code" in error && error.code === "ESRCH" ? "gone" : "unknown"; }
      },
    } });
    assert.ok(swept.ok);
    assert.deepEqual(await child.exited, [null, "SIGTERM"]);
    assert.deepEqual(await readAgyProcessStartTime(child.pid), err("process_missing"));
    assert.deepEqual(await readAgyProcessStartTime(0), err("query_failed"));
    assert.deepEqual(await readdir(dirname(dirname(workspace.value.cwd))), [], JSON.stringify(signals));
  } finally { await prepared.value.remove(workspace.value); }
});

for (const exit of ["process.exit(7)", "throw new Error('fixture')"]) it(`stops all tracked groups on ${exit}`, async (t) => {
  const dir = await scratch(t);
  const first = await heldChild(t, join(dir, "first.mjs"));
  const second = await heldChild(t, join(dir, "second.mjs"));
  const relayFile = join(dir, "relay.mjs");
  const module = new URL("../../src/agy-runner.ts", import.meta.url);
  await writeFile(relayFile, `import { createAgyGroupOwner } from ${JSON.stringify(module.href)};
    const previous = process.listenerCount("exit");
    const owner = createAgyGroupOwner((pid, signal) => process.kill(-pid, signal));
    const pending = new Promise(() => {});
    owner.track(${first.pid}, pending);
    owner.close();
    if (process.listenerCount("exit") !== previous) process.exit(3);
    owner.track(${first.pid}, pending);
    owner.track(${second.pid}, pending);
    if (process.listenerCount("exit") !== previous + 1) process.exit(4);
    ${exit};\n`);
  const relay = spawn(process.execPath, ["--import", "tsx", relayFile], { stdio: "ignore" });
  t.after(() => { if (relay.exitCode === null && relay.signalCode === null) relay.kill("SIGTERM"); });
  assert.deepEqual(await once(relay, "exit", { signal: AbortSignal.timeout(2000) }), [exit.startsWith("throw") ? 1 : 7, null]);
  assert.deepEqual(await Promise.all([first.exited, second.exited]), [[null, "SIGKILL"], [null, "SIGKILL"]]);
});
