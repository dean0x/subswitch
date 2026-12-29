import assert from "node:assert/strict";
import { it } from "node:test";
import type { AcpBridgeCall, AcpBridgeOwner, AcpBridgeTurn } from "../../src/acp-bridge.js";
import { guardedBind, type GrokLegError } from "../../src/grok-leg.js";
import { err, ok } from "../../src/result.js";

const call = (name: string, input: Record<string, unknown>): AcpBridgeCall =>
  ({ name, input, session: {}, requestId: 1, isOpen: () => true, answer: () => true });

/** A bound chat with a guard record that permitted one `Read` call. */
const rig = ({ record: known = true } = {}) => {
  const held: AcpBridgeCall[] = [], events: string[] = [];
  let permitted = true, exit = (): void => {};
  const record = {
    take: (name: string, input: Record<string, unknown>) => {
      if (!permitted || name !== "Read" || input["path"] !== "a") return false;
      permitted = false;
      return true;
    },
    end: () => { events.push("record ended"); },
  };
  let turn: AcpBridgeTurn<GrokLegError> = { tools: [], callWindow: () => "open", lost: () => {}, fail: () => {},
    hold: given => { held.push(given); return ok(undefined); } };
  let owner: AcpBridgeOwner<GrokLegError> | undefined;
  const bind = guardedBind(given => {
    owner = given;
    return ok({ server: { type: "http", name: given.bridgeName, url: "http://127.0.0.1:1/", headers: [] },
      revoke: () => { events.push("binding revoked"); } });
  }, name => known && name === "bridge" ? record : undefined);
  const bound = bind({ port: 1, bridgeName: "bridge", conversationId: "one", maxHeldCalls: 1, maxTurnCalls: 1, holdTimeoutMs: 1,
    process: { exited: new Promise<void>(resolve => { exit = resolve; }) }, currentTurn: () => turn });
  return { bound, held, events, owner: () => owner, exit: () => { exit(); },
    nextTurn: () => { turn = { ...turn }; } };
};

it("binds no chat that has no guard record", () => {
  const f = rig({ record: false });
  assert.deepEqual(f.bound, err("controls_unavailable"));
  assert.equal(f.owner(), undefined);
});

const unguarded: readonly (readonly [string, AcpBridgeCall])[] = [
  ["another tool name", call("Bash", { path: "a" })],
  ["another input", call("Read", { path: "b" })],
];
for (const [label, given] of unguarded) {
  it(`does not give the chat a bridge call with ${label} than the guard permitted`, () => {
    const f = rig();
    assert.deepEqual(f.owner()?.currentTurn()?.hold(given), err("controls_unavailable"));
    assert.deepEqual(f.held, []);
  });
}

it("gives the chat one bridge call for one permission", () => {
  const f = rig();
  const given = call("Read", { path: "a" });
  assert.deepEqual(f.owner()?.currentTurn()?.hold(given), ok(undefined));
  assert.deepEqual(f.owner()?.currentTurn()?.hold(given), err("controls_unavailable"));
  assert.deepEqual(f.held, [given]);
});

it("gives the bridge one object for one turn", () => {
  const f = rig();
  const first = f.owner()?.currentTurn();
  assert.equal(f.owner()?.currentTurn(), first);
  f.nextTurn();
  assert.notEqual(f.owner()?.currentTurn(), first);
});

it("ends the guard record with the binding", () => {
  const f = rig();
  assert.ok(f.bound.ok);
  f.bound.value.revoke();
  assert.deepEqual(f.events, ["record ended", "binding revoked"]);
});

it("ends the guard record when the program ends", async () => {
  const f = rig();
  f.exit();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.events, ["record ended"]);
});
