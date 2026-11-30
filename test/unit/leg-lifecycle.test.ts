import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { it } from "node:test";
import { withLegLifecycle } from "../../src/translated-leg.js";

const timeouts = { requestTimeoutMs: 100, streamIdleTimeoutMs: 20 };
const response = (): ServerResponse => new ServerResponse(new IncomingMessage(new Socket()));

it("aborts when the client closes before the response finishes", async () => {
  const res = response();

  await withLegLifecycle(res, timeouts, async (signal) => {
    res.emit("close");
    assert.equal(signal.aborted, true);
  });
});

it("does not abort when a finished response closes", async () => {
  const res = response();
  Object.defineProperty(res, "writableFinished", { value: true });

  await withLegLifecycle(res, timeouts, async (signal) => {
    res.emit("close");
    assert.equal(signal.aborted, false);
  });
});

it("aborts at the total deadline even after idle resets", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  await withLegLifecycle(response(), timeouts, async (signal, resetIdle) => {
    t.mock.timers.tick(90);
    resetIdle();
    t.mock.timers.tick(9);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1);
    assert.equal(signal.aborted, true);
  });
});

it("aborts at the idle deadline after the last reset", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  await withLegLifecycle(response(), timeouts, async (signal, resetIdle) => {
    resetIdle();
    t.mock.timers.tick(15);
    resetIdle();
    t.mock.timers.tick(19);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1);
    assert.equal(signal.aborted, true);
  });
});

it("clears both deadlines when the body rejects", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const failure = new Error("body failed");
  let signal: AbortSignal | undefined;

  await assert.rejects(withLegLifecycle(response(), timeouts, async (activeSignal, resetIdle) => {
    signal = activeSignal;
    resetIdle();
    return Promise.reject(failure);
  }), failure);

  t.mock.timers.tick(100);
  assert.equal(signal?.aborted, false);
});

it("detaches the close listener when the body resolves", async () => {
  const res = response();
  const signal = await withLegLifecycle(res, timeouts, async (signal) => signal);

  res.emit("close");

  assert.equal(signal.aborted, false);
});
