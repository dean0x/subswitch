import assert from "node:assert/strict";
import { test } from "node:test";
import { watchRelaySignals, type RelaySignal, type RelaySignalHandler } from "../../src/relay-signals.js";

function fixture(platform: NodeJS.Platform = "darwin") {
  const listeners = new Map<RelaySignal, () => void>();
  const seen: Parameters<RelaySignalHandler>[] = [];
  let time = 0;
  const activate = watchRelaySignals((signal, listener) => { listeners.set(signal, listener); }, platform, () => time);
  return {
    seen,
    listeners,
    activate: () => activate((signal, at) => seen.push([signal, at])),
    emit(signal: RelaySignal, at: number) {
      const listener = listeners.get(signal);
      assert.ok(listener, `no handler for ${signal}`);
      time = at;
      listener();
    },
  };
}

test("delivers a queued restart only at activation and uses the signal time", () => {
  const relay = fixture();
  relay.emit("SIGUSR2", 10);
  relay.emit("SIGUSR2", 20);
  assert.deepEqual(relay.seen, []);

  relay.activate();
  assert.deepEqual(relay.seen, [["SIGUSR2", 20]]);
  relay.emit("SIGTERM", 30);
  assert.deepEqual(relay.seen, [["SIGUSR2", 20], ["SIGTERM", 30]]);
});

test("replaces a queued restart with a stop", () => {
  const relay = fixture();
  relay.emit("SIGUSR2", 10);
  relay.emit("SIGTERM", 20);
  relay.activate();

  assert.deepEqual(relay.seen, [["SIGTERM", 20]]);
});

test("keeps the first stop when a restart and another stop follow it", () => {
  const relay = fixture();
  relay.emit("SIGTERM", 10);
  relay.emit("SIGUSR2", 20);
  relay.emit("SIGINT", 30);
  relay.activate();

  assert.deepEqual(relay.seen, [["SIGTERM", 10]]);
});

test("registers stop signals but not SIGUSR2 on Windows", () => {
  const relay = fixture("win32");
  assert.deepEqual([...relay.listeners.keys()].sort(), ["SIGHUP", "SIGINT", "SIGTERM"]);
});
