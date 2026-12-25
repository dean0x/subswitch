import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { SDK_CALL, textDelta, toolEvent } from "../fixtures/cursor-sdk-events.js";
import { cliChildFoldersAt } from "../helpers/cli-child.js";
import { cleanUp } from "../helpers/clean-up.js";
import { installCursorServe, type FakeSdkServeInstall } from "../helpers/cursor-fake-sdk.js";
import { follow, messageOf, realHostDeps, request, resultFor, script, textBlock } from "../helpers/cursor-leg-fixture.js";
import { bounded, handoverFixture, scratchHome, until, WAIT_MS } from "../helpers/relay-handover-process.js";
import { startFakeUpstream } from "./fake-upstreams.js";

// The old relay runs in this process. The new relay is a real `serve` child. Each one has its own host process with the fake SDK.
let install: FakeSdkServeInstall;
before(() => { install = installCursorServe(); });
after(() => install.remove());

async function fixture(t: TestContext) {
  const home = await scratchHome(t);
  const upstream = await startFakeUpstream((_req, res) => { res.writeHead(500).end(); });
  cleanUp(t, () => upstream.close());
  const earlier = install.hosts().length;
  const { cacheHome } = cliChildFoldersAt(home);
  const { deps } = realHostDeps(t, install, home, cacheHome);
  const relay = await handoverFixture(t, { home,
    config: { anthropic: { baseUrl: upstream.url }, providers: { cursor: { enabled: true } } }, cursor: { deps, install } });
  const folder = join(cacheHome, "subswitch/cursor-sdk", String(relay.port));
  return { ...relay, home,
    hosts: () => install.hosts().length - earlier,
    /** Give the port to the new relay. */
    async commit() {
      const next = await relay.start();
      await until(() => relay.record().pid === next.child.pid, "Cursor takeover did not commit");
      return next;
    },
    post: (body: unknown) => fetch(`http://127.0.0.1:${relay.port}/v1/messages`, {
      method: "POST", headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(WAIT_MS),
    }),
    stores: async () => (await readdir(join(folder, "store"))).length,
    /** The size of each prompt that an SDK got. Both hosts have the same working folder. */
    async promptBytes() {
      return (await readFile(join(folder, "cwd/sdk-record.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { kind: string; value: { promptBytes?: number } })
        .flatMap(({ kind, value }) => kind === "send" ? [value.promptBytes ?? 0] : []);
    },
  };
}

test("TP-135: a Cursor tool result on the new relay starts a new chat with the full history", async (t) => {
  const relay = await fixture(t);
  const first = request(script(["update", toolEvent("alpha")], ["call", "alpha", {}, { toolCallId: SDK_CALL }], ["results"]));
  const held = await messageOf(await relay.post(first));
  assert.equal(held.stop_reason, "tool_use");
  const next = await relay.commit();
  const resumed = await relay.post(follow(first, held,
    [resultFor(held.content[0] ?? {}, "done"), textBlock(script(["update", textDelta("again")]))]));
  assert.equal(resumed.status, 200);
  assert.deepEqual((await messageOf(resumed)).content, [textBlock("again")]);
  const [before = 0, after = 0, ...more] = await relay.promptBytes();
  assert.deepEqual([more.length, relay.hosts()], [0, 2]);
  // The new prompt has the system text, the first message, the call and its result.
  assert.ok(after > before + Buffer.byteLength(JSON.stringify(held.content)), "The new chat must get the full history");
  assert.doesNotMatch(next.stderr(), /Network call refused/);
});

test("TP-135: a Cursor stream open on the old relay ends complete after commit", async (t) => {
  const relay = await fixture(t);
  const go = join(relay.home, "go");
  const reply = await relay.post({ ...request(script(["update", textDelta("before")], ["file", go], ["update", textDelta("after")])), stream: true });
  assert.equal(reply.status, 200);
  const body = reply.text();
  void body.catch(() => {});
  await relay.commit();
  // The start of the new host does not remove the store of the old one.
  const next = await relay.post(request(script(["update", textDelta("new")])));
  assert.deepEqual((await messageOf(next)).content, [textBlock("new")]);
  assert.equal(await relay.stores(), 2);
  await writeFile(go, "");
  const completed = await bounded(body, "old Cursor stream did not end");
  assert.match(completed, /"text":"before"/);
  assert.match(completed, /"text":"after"/);
  assert.match(completed, /event: message_stop/);
  assert.doesNotMatch(completed, /event: error/);
  assert.equal(await bounded(relay.exited, "old Cursor relay did not drain"), 0);
  assert.deepEqual([relay.hosts(), await relay.stores()], [2, 1]);
});
