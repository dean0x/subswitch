import assert from "node:assert/strict";
import { it } from "node:test";
import { createProviderLifecycle } from "../../src/provider-lifecycle.js";
import { err } from "../../src/result.js";

const input = (revision = 0, close?: () => Promise<void>) => ({
  config: { revision }, deps: input,
  create: () => ({ handleMessages: async () => undefined, handleCountTokens: () => {}, ...(close === undefined ? {} : { close }) }),
});

it("starts the slot closes in this turn and the instance closes in order in the next microtask", async () => {
  const events: string[] = [];
  const close = (name: string) => async () => { events.push(name); };
  const lifecycle = createProviderLifecycle(() => ({ close: close("first slot") }), {
    apply: () => err("closed"), activate: () => err("closed"), close: () => { events.push("runtime"); },
  }, () => ({ close: close("second slot") }));
  const initial = lifecycle.replace({ together: input(1, close("retired")) });
  assert.ok(initial.ok);
  const release = initial.value.acquire();
  assert.ok(lifecycle.replace({ together: input(2, close("current")) }, true, undefined, true).ok);

  const stopped = lifecycle.shutdown();
  assert.equal(lifecycle.shutdown(), stopped);
  assert.deepEqual(events, ["runtime", "first slot", "second slot"]);
  await Promise.resolve();
  assert.deepEqual(events, ["runtime", "first slot", "second slot", "current", "retired"]);
  await stopped;
  release();
});

it("waits for the other slot when a slot close throws", async () => {
  const events: string[] = [];
  const lifecycle = createProviderLifecycle(() => ({
    close() { events.push("first slot"); throw new Error("fixture close"); },
  }), undefined, () => ({ close: async () => { events.push("second slot"); } }));
  assert.ok(lifecycle.replace({ together: input() }, true, undefined, true).ok);
  await lifecycle.shutdown();
  assert.deepEqual(events, ["first slot", "second slot"]);
});

it("makes each needed slot once in table order and keeps live port and sweep access", async () => {
  const made: string[] = [];
  const factory = <Id extends string>(id: Id) => (port: () => number | undefined, sweep: () => boolean) => {
    made.push(id);
    return { id, port, sweep, close: async () => {} };
  };
  const lifecycle = createProviderLifecycle(factory("first"), undefined, factory("second"));
  const inputs = { together: input() };
  assert.ok(lifecycle.replace(inputs).ok);
  assert.deepEqual(made, []);
  assert.ok(lifecycle.replace(inputs, true, undefined, true).ok);
  const { agy: first, devin: second } = lifecycle;
  assert.ok(first && second);
  assert.equal(first.port(), undefined);
  assert.equal(second.sweep(), true);

  lifecycle.recordBoundPort(3142);
  lifecycle.disableSweep();
  assert.ok(lifecycle.replace(inputs).ok);
  assert.ok(lifecycle.replace(inputs, true, undefined, true).ok);
  assert.equal(lifecycle.agy, first);
  assert.equal(lifecycle.devin, second);
  assert.deepEqual(made, ["first", "second"]);
  assert.deepEqual([first.port(), second.port()], [3142, 3142]);
  assert.deepEqual([first.sweep(), second.sweep()], [false, false]);
  await lifecycle.shutdown();
});

it("does not make either slot on a deferred replacement or after shutdown starts", async () => {
  let made = 0;
  const factory = () => { made++; return { close: async () => {} }; };
  const inputs = { together: input() };
  let duringClose: unknown;
  const lifecycle = createProviderLifecycle(factory, {
    apply: () => err("closed"), activate: () => err("closed"),
    close(): void { duringClose = lifecycle.replace(inputs, true, undefined, true); },
  }, factory);
  assert.deepEqual(lifecycle.replace(inputs, true, { enabled: true, startTimeoutMs: 100 }, true), err("deferred"));
  assert.equal(made, 0);

  const stopped = lifecycle.shutdown();
  assert.deepEqual(duringClose, err("deferred"));
  assert.deepEqual(lifecycle.replace(inputs, true, undefined, true), err("deferred"));
  assert.equal(made, 0);
  await stopped;
});

it("closes the Grok slot when its route turns off, makes a new one for the next turn on, and shutdown waits for the close", async () => {
  const events: string[] = [];
  let finish = (): void => {};
  let made = 0;
  const factory = () => ({ close: async () => {} });
  const lifecycle = createProviderLifecycle(factory, undefined, factory, () => {
    const number = ++made;
    return { close: () => new Promise<void>(resolve => {
      events.push(`close ${number}`);
      if (number === 1) finish = resolve;
      else resolve();
    }) };
  });
  const inputs = { together: input() };
  const replace = (grok: boolean) => lifecycle.replace(inputs, false, undefined, false, grok);
  assert.ok(replace(true).ok);
  assert.ok(replace(false).ok);
  assert.deepEqual([events, lifecycle.grok], [["close 1"], undefined]);
  assert.ok(replace(true).ok);
  assert.equal(made, 2);

  let drained = false;
  const stopped = lifecycle.shutdown().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false);
  finish();
  await stopped;
  assert.deepEqual(events, ["close 1", "close 2"]);
});
