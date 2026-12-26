import assert from "node:assert/strict";
import { access, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { it } from "node:test";
import { object } from "../../src/plain-object.js";
import { devinRelay, ended, offReply, toolRequest } from "../helpers/devin-relay-fixture.js";

const promptStarted = async (f: Awaited<ReturnType<typeof devinRelay>>) => {
  for (let attempt = 0; attempt < 200; attempt++) {
    const command = f.commands.at(-1);
    if (command?.sessions !== undefined && await access(join(command.sessions, "prompt.started")).then(() => true, () => false)) return command.child;
    await delay(10);
  }
  return undefined;
};

for (const [scenario, off] of [["plain", false], ["wait", false], ["wait", true]] as const) {
  it(`shutdown ends the Devin process of ${scenario === "plain" ? "an idle chat" : "an open prompt"}${off ? " with the route off" : ""}`, async t => {
    const listeners = process.listenerCount("exit");
    const f = await devinRelay(t, { scenario });
    const reply = f.post();
    if (scenario === "plain") assert.equal((await reply).status, 200);
    const child = scenario === "plain" ? f.commands.at(-1)?.child : await promptStarted(f);
    assert.ok(child?.pid !== undefined);
    const group = -child.pid;
    if (off) {
      await f.writeUser({ enabled: false });
      await offReply(await f.later());
    }
    assert.equal(ended(child), false);
    // An exit of the relay also ends the process group.
    assert.equal(process.listenerCount("exit"), listeners + 1);
    const start = performance.now();
    await f.shutdown();
    assert.ok(performance.now() - start < 3500);
    assert.ok(ended(child));
    assert.throws(() => process.kill(group, 0), { code: "ESRCH" });
    await reply;
    assert.equal(process.listenerCount("exit"), listeners);
  });
}

it("TP-15, TP-55, TP-114: shutdown closes Devin sessions and refuses a new request", async t => {
  const f = await devinRelay(t, { scenario: "one" });
  const reply = await f.post(toolRequest);
  assert.equal(reply.status, 200, await reply.clone().text());
  assert.equal(object(await reply.json())?.stop_reason, "tool_use");
  const command = f.commands.at(-1);
  assert.ok(command?.sessions);
  assert.equal(command.sessions, join(dirname(command.cwd), "sessions"));
  await access(join(command.sessions, "session.json"));
  const start = performance.now(), drained = f.shutdown();
  const refused = await f.post();
  assert.equal(refused.status, 503);
  assert.match(await refused.text(), /The relay will stop/u);
  await drained;
  assert.ok(performance.now() - start < 3500);
  assert.ok(ended(command.child));
  assert.deepEqual(await readdir(join(f.state, "devin", String(f.port))), []);
});

for (const scenario of ["wait", "stuck"] as const) {
  it(`TP-55: abort leaves no Devin process after ${scenario}`, async t => {
    const f = await devinRelay(t, { scenario });
    const abort = new AbortController();
    const reply = assert.rejects(f.post({}, { signal: abort.signal }), { name: "AbortError" });
    const child = await promptStarted(f);
    assert.ok(child);
    const start = performance.now();
    abort.abort();
    await reply;
    for (let attempt = 0; !ended(child) && attempt < 575; attempt++) await delay(10);
    assert.ok(ended(child));
    // The simulated CLI ends itself later than this: after 5 s for "wait" and after 8 s for "stuck".
    assert.ok(performance.now() - start < (scenario === "wait" ? 2_000 : 7_000));
  });
}
