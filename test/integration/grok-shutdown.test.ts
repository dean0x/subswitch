import assert from "node:assert/strict";
import { it } from "node:test";
import { GROK_GUARD_PATH } from "../../src/grok-contract.js";
import { GROK_EVENT_HEADER, GROK_GUARD_HEADER } from "../../src/grok-guard.js";
import { ended, grokRelay, toolRequest, user } from "../helpers/grok-relay-fixture.js";

const HOOK_EVENT = JSON.stringify({ toolName: "GetDynamicTools", toolInput: {} });

it("gives 404 for a guard request after its chat stopped", async t => {
  const f = await grokRelay(t, { fake: { turns: [[{ do: "call", tool: "Read", input: { path: "a" } }]] } });
  assert.equal((await f.post(toolRequest)).stop, "tool_use");
  const [secret] = await f.guardKeys();
  assert.ok(secret !== undefined);
  const ask = async () => {
    const response = await f.fetch(GROK_GUARD_PATH, { method: "POST", body: HOOK_EVENT,
      headers: { [GROK_GUARD_HEADER]: secret, [GROK_EVENT_HEADER]: "PreToolUse" } });
    await response.arrayBuffer();
    return response.status;
  };
  assert.notEqual(await ask(), 404);
  await f.writeUser({ enabled: false });
  await f.later({ messages: [user("again")] });
  let status = await ask();
  for (let i = 0; i < 200 && status !== 404; i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
    status = await ask();
  }
  assert.equal(status, 404);
});

it("ends a program that ignores the end of its input when the relay shuts down", async t => {
  const f = await grokRelay(t, { fake: { stays: true, turns: [[{ do: "say", text: "one" }]] } });
  assert.equal((await f.post()).status, 200);
  assert.deepEqual(f.programs.map(ended), [false]);
  await f.close();
  assert.deepEqual(f.programs.map(ended), [true]);
});
