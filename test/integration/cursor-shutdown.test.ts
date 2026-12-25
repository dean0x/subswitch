import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { CURSOR_SESSION_ERRORS } from "../../src/cursor-errors.js";
import { cursorUsageRecordSchema } from "../../src/cursor-usage.js";
import { SDK_CALL, textDelta, toolEvent } from "../fixtures/cursor-sdk-events.js";
import { cleanUp } from "../helpers/clean-up.js";
import { installCursorServe, type FakeSdkServeInstall } from "../helpers/cursor-fake-sdk.js";
import { HOST_KEY } from "../helpers/cursor-host-child.js";
import { errorBody, follow, messageOf, request, script, until } from "../helpers/cursor-leg-fixture.js";
import { startRelayChild } from "../helpers/relay-child.js";

// The real `serve` program with the product route, the real host process and the fake SDK.
let install: FakeSdkServeInstall;
before(() => { install = installCursorServe(); });
beforeEach(() => install.configure({}));
after(() => install.remove());

const BOUND_MS = 3_000;
const SHUTTING_DOWN = CURSOR_SESSION_ERRORS.relay_shutting_down.text;

/** A slow open of the usage file. A relay that does not wait for the writer loses its lines. */
const SLOW_USAGE = `data:text/javascript,${encodeURIComponent(`
  import fs from "node:fs/promises";
  import { syncBuiltinESMExports } from "node:module";
  const { open } = fs;
  fs.open = async (path, ...args) => {
    if (String(path).endsWith("cursor-usage.jsonl")) await new Promise((resolve) => { setTimeout(resolve, 150); });
    return open(path, ...args);
  };
  syncBuiltinESMExports();
`)}`;

const isAlive = (pid: number): boolean => {
  try { return process.kill(pid, 0); } catch { return false; }
};

const start = async (t: TestContext) => {
  const earlier = install.hosts().length;
  const relay = await startRelayChild({
    install, extraImport: SLOW_USAGE,
    config: { logLevel: "info", anthropic: { baseUrl: "http://127.0.0.1:9" }, providers: { cursor: {} } },
    env: { CURSOR_API_KEY: HOST_KEY, NO_COLOR: "1", SUBSWITCH_LIMIT_RECORDING: "0" },
  });
  cleanUp(t, relay.cleanup);
  await relay.waitFor("run `subswitch doctor`");
  const state = join(relay.folders.cacheHome, "subswitch");
  const folder = join(state, "cursor-sdk", String(relay.port));
  const url = `http://127.0.0.1:${relay.port}`;
  const hosts = () => install.hosts().slice(earlier);
  return {
    hosts, url,
    post: (body: unknown) => fetch(`${url}/v1/messages`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(11_000),
    }),
    /** Wait until the fake SDK has this record. */
    waitForRecord: async (kind: string) => {
      const file = join(folder, "cwd/sdk-record.jsonl");
      let seen = "";
      const read = () => void readFile(file, "utf8").then((text) => { seen = text; }, () => {});
      await until(`the SDK record ${kind}`, () => { read(); return seen.includes(`"kind":"${kind}"`); });
    },
    /** Stop the relay. Nothing of its one host can stay. */
    stop: async (boundMs = BOUND_MS) => {
      assert.equal(hosts().length, 1);
      assert.ok(hosts().every(isAlive));
      assert.ok(relay.child.kill("SIGTERM"));
      const exit = await Promise.race([relay.exited, delay(boundMs, "still active", { ref: false })]);
      assert.deepEqual(exit, [0, null], "The relay must exit cleanly in its limit");
      assert.equal(hosts().length, 1);
      assert.equal(hosts().some(isAlive), false);
      assert.deepEqual(await readdir(join(folder, "store")), []);
      assert.doesNotMatch(relay.stderr, /Network call refused/);
    },
    usage: async () => {
      const text = await readFile(join(state, "cursor-usage", String(relay.port), "cursor-usage.jsonl"), "utf8");
      return text.trim().split("\n").map((line) => cursorUsageRecordSchema.parse(JSON.parse(line)));
    },
  };
};

const LIVE = [["update", textDelta("fixture stream")], ["hang"]] as const;

test("stops a second turn and a new chat while both streams are open", { timeout: 14_000 }, async (t) => {
  const relay = await start(t);
  const first = request(script(["update", textDelta("seed")]));
  const seed = await messageOf(await relay.post(first));
  const streams = await Promise.all([follow(first, seed, script(...LIVE)), request(script(...LIVE))]
    .map((body) => relay.post({ ...body, stream: true })));
  assert.deepEqual(streams.map((reply) => reply.status), [200, 200]);
  await relay.stop();
  for (const reply of streams) assert.ok((await reply.text()).includes(JSON.stringify(errorBody("api_error", SHUTTING_DOWN))));
  assert.deepEqual((await relay.usage()).map(({ model, source, outcome, inputTokens, outputTokens }) => [model, source, outcome, inputTokens, outputTokens]), [
    ["composer-2.5", "result", "end_turn", 55, 10],
    ["composer-2.5", "result", "stopped", 55, 10],
    ["composer-2.5", "result", "stopped", 55, 10],
  ]);
});

test("stops a run with a held call, and writes its usage before the exit", { timeout: 14_000 }, async (t) => {
  const relay = await start(t);
  const held = await messageOf(await relay.post(request(script(["update", toolEvent("alpha")], ["call", "alpha", {}, { toolCallId: SDK_CALL }], ["results"]))));
  assert.equal(held.stop_reason, "tool_use");
  await relay.stop();
  assert.deepEqual((await relay.usage()).map(({ source, outcome }) => [source, outcome]), [["result", "stopped"]]);
});

for (const [label, settings, record] of [
  ["the start of the host", { slowImport: true }, "import"],
  ["the create of a chat", { slowCreate: true }, "create"],
] as const) {
  test(`stops during ${label} with a local reply and no late run`, { timeout: 14_000 }, async (t) => {
    install.configure(settings);
    const relay = await start(t);
    const reply = relay.post(request(script(...LIVE)));
    void reply.catch(() => undefined);
    await relay.waitForRecord(record);
    await relay.stop();
    const response = await reply;
    assert.deepEqual([response.status, response.headers.get("x-should-retry")], [503, "false"]);
    assert.deepEqual(await response.json(), errorBody("api_error", SHUTTING_DOWN));
  });
}

test("keeps the listener open until a host with no answer to the cancel is gone", { timeout: 14_000 }, async (t) => {
  const relay = await start(t);
  const reply = await relay.post({ ...request(script(["stuckCancel"], ...LIVE)), stream: true });
  assert.equal(reply.status, 200);
  // The relay gives the host nearly all of the 3 s. The exit of the process comes after them.
  const stopped = relay.stop(BOUND_MS + 2_000);
  void stopped.catch(() => undefined);
  await relay.waitForRecord("cancel");
  const health = await fetch(`${relay.url}/__subswitch/health`, { signal: AbortSignal.timeout(1_000) });
  assert.equal(health.status, 200);
  await health.text();
  assert.ok(relay.hosts().every(isAlive));
  await stopped;
  assert.deepEqual((await relay.usage()).map(({ source, outcome }) => [source, outcome]), [["estimate", "stopped"]]);
});
