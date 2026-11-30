import assert from "node:assert/strict";
import { once } from "node:events";
import fs, { readFile, readdir } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createServer, type Socket } from "node:net";
import { basename, join } from "node:path";
import { it, mock, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { cursorUsageRecordSchema } from "../../src/cursor-usage.js";
import { assistant, init, result } from "../fixtures/cursor-events.js";
import { writeFakeCursorAgent, type FakeCursorScenario } from "../helpers/cursor-fake-agent.js";
import { startRelayChild } from "../helpers/relay-child.js";

const TEST_FAKE = "SUBSWITCH_TEST_CURSOR_FAKE";
const text = "fixture stream";
const events = [init, assistant(text)];
const run = { events, hold: true, workspaceSession: true };
const user = (content: string) => ({ role: "user", content });
const model = "cursor:composer-2.5";
const boundMs = 3000;
const traceRow = z.object({ kind: z.string(), pid: z.int().positive().optional(), cwd: z.string(), argv: z.array(z.string()).optional() });

const preload = (home: string): void => {
  // The source child has no built MCP entry. Only the fake agent uses this fixture path.
  const entry = fileURLToPath(new URL("../../src/cursor-mcp.js", import.meta.url));
  const { lstat, open } = fs;
  mock.method(fs, "lstat", (path: Parameters<typeof lstat>[0], options?: Parameters<typeof lstat>[1]) =>
    lstat(path === entry ? join(home, "fake-cursor-agent") : path, options));
  fs.open = async (...args) => {
    if (typeof args[0] === "string" && basename(args[0]) === "cursor-usage.jsonl") await delay(150);
    return open(...args);
  };
  syncBuiltinESMExports();
};

const start = async (t: TestContext, scenario: FakeCursorScenario) => {
  const cursor = { binaryPath: "", requestTimeoutMs: 12_000, streamIdleTimeoutMs: 12_000 };
  const relay = await startRelayChild({
    config: { logLevel: "info", anthropic: { baseUrl: "http://127.0.0.1:9" }, providers: { cursor } },
    env: { [TEST_FAKE]: "1", NO_COLOR: "1", SUBSWITCH_LIMIT_RECORDING: "0" },
    extraImport: import.meta.url, recordFsUnder: "xdg-cache/subswitch/cursor",
    prepare: async ({ home }) => { cursor.binaryPath = await writeFakeCursorAgent(home, scenario); },
  });
  t.after(relay.cleanup);
  await relay.waitFor("run `subswitch doctor`");
  const port = String(relay.port);
  const state = join(relay.folders.cacheHome, "subswitch");
  const workspace = join(state, "cursor", port);
  const trace = async () => {
    const body = await readFile(join(relay.folders.home, "trace.jsonl"), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    return body.trim().split("\n").filter(Boolean).map((line) => traceRow.parse(JSON.parse(line)));
  };
  const post = (prompt: string, stream = true, history: readonly unknown[] = []) => fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, stream, max_tokens: 128, messages: [...history, user(prompt)] }),
    signal: AbortSignal.timeout(11_000),
  });
  const stop = async () => {
    assert.ok(relay.child.kill("SIGTERM"));
    const exit = await Promise.race([relay.exited, delay(boundMs, "still active", { ref: false })]);
    assert.deepEqual(exit, [0, null], "The relay must exit cleanly within the provider bound");
  };
  const empty = async () => {
    assert.deepEqual(await readdir(workspace), []);
    assert.deepEqual(await readdir(join(state, "cursor-config", port)), ["cli"]);
  };
  const usage = async () => {
    const body = await readFile(join(state, "cursor-usage", port, "cursor-usage.jsonl"), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    return body.trim().split("\n").filter(Boolean).map((line) => cursorUsageRecordSchema.parse(JSON.parse(line)));
  };
  const execLog = relay.folders.execLog;
  const fsCalls = async () => (await readFile(execLog, "utf8")).split("\n");
  return { port: relay.port, post, stop, empty, workspace, trace, usage, fsCalls };
};
type Relay = Awaited<ReturnType<typeof start>>;

const waitForStart = async (relay: Relay, kind: string): Promise<void> => {
  for (let i = 0; i < 150; i++) {
    if ((await relay.trace()).some((row) => row.kind === kind)) return;
    await delay(20);
  }
  assert.fail(`The fake ${kind} did not start`);
};

const assertStopped = (trace: Awaited<ReturnType<Relay["trace"]>>, starts: Awaited<ReturnType<Relay["trace"]>>): void => {
  const terminated = trace.filter((row) => row.kind === "term").map((row) => row.cwd).sort();
  assert.deepEqual(terminated, starts.map((row) => row.cwd).sort());
  for (const { pid } of starts) {
    assert.ok(pid !== undefined && pid > 1);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  }
};

const assertOneStopped = async (relay: Relay, kind: string): Promise<void> => {
  const trace = await relay.trace();
  const starts = trace.filter((row) => row.kind === kind);
  assert.equal(starts.length, 1);
  assertStopped(trace, starts);
};

const assertRefused = async (reply: Response): Promise<void> => {
  assert.equal(reply.status, 503);
  assert.equal(reply.headers.get("x-should-retry"), "false");
  assert.deepEqual(await reply.json(), { type: "error", error: { type: "api_error", message: "The relay is shutting down." } });
};

if (process.env[TEST_FAKE] === "1") {
  preload(process.env["HOME"] ?? assert.fail("The relay child needs its fixture home"));
} else {
  it("stops a resume and a second group while both streams are open", { timeout: 14_000 }, async (t) => {
    const relay = await start(t, { runs: { seed: { events: [...events, result], workspaceSession: true }, resume: run, fresh: run } });
    const seed = await relay.post("seed", false);
    assert.equal(seed.status, 200);
    await seed.text();
    const history = [user("seed"), { role: "assistant", content: [{ type: "text", text }] }];
    const streams = await Promise.all([relay.post("resume", true, history), relay.post("fresh")]);
    assert.deepEqual(streams.map((reply) => reply.status), [200, 200]);
    const trace = await relay.trace();
    const active = trace.filter(({ kind }) => kind === "-p").slice(1);
    assert.equal(active.length, 2);
    assert.equal(active.filter((row) => row.argv?.includes("--resume")).length, 1);
    await relay.stop();
    for (const reply of streams) assert.match(await reply.text(), /The relay is shutting down\./);
    await relay.empty();
    assertStopped(await relay.trace(), active);
  });

  it("removes an unadopted workspace and flushes the stopped run estimate before exit", { timeout: 14_000 }, async (t) => {
    const relay = await start(t, { runs: { first: run } });
    const reply = await relay.post("first");
    assert.equal(reply.status, 200);
    await relay.stop();
    await assertOneStopped(relay, "-p");
    await relay.empty();
    const records = await relay.usage();
    assert.equal(records.length, 1);
    const record = records[0];
    assert.ok(record);
    assert.equal(record.model, "composer-2.5");
    assert.equal(record.source, "estimate");
    assert.equal(record.outcome, "stopped");
    assert.ok(record.inputTokens > 8000);
    assert.equal(record.outputTokens, 4);
  });

  for (const kind of ["list", "enable"] as const) {
    it(`stops a slow MCP ${kind} without a late run`, { timeout: 14_000 }, async (t) => {
      const relay = await start(t, { [kind]: { hold: true, exit: 2 } });
      const reply = relay.post("late");
      void reply.catch(() => undefined);
      await waitForStart(relay, kind);
      await relay.stop();
      await assertRefused(await reply);
      await assertOneStopped(relay, kind);
      assert.equal((await relay.trace()).some((row) => row.kind === "-p"), false);
      await relay.empty();
    });
  }

  it("refuses a successful preflight after shutdown without a new workspace or AGENTS file", { timeout: 14_000 }, async (t) => {
    const relay = await start(t, { list: { hold: true, termStdout: "subswitch_cursor_bridge: ready\n" } });
    const reply = relay.post("late");
    void reply.catch(() => undefined);
    await waitForStart(relay, "list");
    await relay.stop();
    await assertRefused(await reply);
    const calls = await relay.fsCalls();
    assert.ok(calls.includes(`fs/promises.mkdir ${relay.workspace}`), "The recorder must see workspace setup");
    assert.equal(calls.some((call) => call.includes(`${relay.workspace}/`)), false);
    assert.deepEqual((await relay.trace()).map(({ kind }) => kind), ["list", "term"]);
    await relay.empty();
  });

  it("stops the surviving descendant when the group leader exits on TERM", { timeout: 14_000 }, async (t) => {
    const listener = createServer();
    const signal = AbortSignal.timeout(11_000);
    const accepted = once(listener, "connection", { signal });
    void accepted.catch(() => undefined);
    listener.listen(0, "127.0.0.1");
    t.after(() => listener.close());
    await once(listener, "listening", { signal });
    const address = listener.address();
    assert.ok(address !== null && typeof address === "object");
    const relay = await start(t, { runs: { descendant: { ...run, orphanPort: address.port } } });
    const reply = await relay.post("descendant");
    assert.equal(reply.status, 200);
    const [socket] = await accepted as [Socket];
    t.after(() => socket.destroy());
    const closed = once(socket, "close");
    const stopped = relay.stop();
    void stopped.catch(() => undefined);
    await waitForStart(relay, "term");
    const health = await fetch(`http://127.0.0.1:${relay.port}/__subswitch/health`, { signal: AbortSignal.timeout(1000) })
      .catch(() => undefined);
    assert.equal(health?.status, 200, "The listener must stay open until the group stops");
    await health?.text();
    await stopped;
    await assertOneStopped(relay, "-p");
    assert.deepEqual(await Promise.race([closed, delay(200, "descendant alive", { ref: false })]), [false]);
  });
}
