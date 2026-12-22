import assert from "node:assert/strict";
import { it } from "node:test";
import { parseOllamaAddress } from "../../src/ollama-address.js";
import { createOllamaStart, type OllamaProbeFault } from "../../src/ollama-install.js";
import { createOllamaStartGate } from "../../src/ollama-start-gate.js";
import type { OllamaStartContext, OllamaStartDeps } from "../../src/ollama-start-gate.js";
import { err, ok, type Result } from "../../src/result.js";

const value = <T>(result: Result<T, unknown>): T => {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.value;
};

function clock() {
  let now = 0;
  const timers = new Map<() => void, number>();
  const callbacks: Array<() => void> = [];
  return {
    now: () => now,
    callbacks,
    get pending() { return timers.size; },
    after(ms: number, run: () => void) {
      callbacks.push(run);
      timers.set(run, now + ms);
      return () => { timers.delete(run); };
    },
    advance(ms: number) {
      now += ms;
      for (const [run, at] of [...timers]) {
        if (at <= now && timers.delete(run)) run();
      }
    },
  };
}

const waiting = { deadline: 180_000 };
const success = ok(undefined);
const flush = async () => { await new Promise<void>((resolve) => setImmediate(resolve)); };

function fixture() {
  const time = clock();
  const address = value(parseOllamaAddress("127.0.0.2:11434"));
  const calls: Array<OllamaStartContext & { finish: (result: Result<void, "owner_refused">) => void }> = [];
  const gate = createOllamaStartGate<"owner_refused">(address, { ...time, start: (context) => new Promise((finish) => {
    calls.push({ ...context, finish });
  }) });
  return { gate, address, time, calls, accept: (enabled = true, ms?: number) => value(gate.apply(enabled, ms)) };
}

const refused = { code: "unreachable", connectCause: "refused" } as const;

function readiness(faults: readonly OllamaProbeFault[], startMs = 5_000) {
  const time = clock();
  const address = value(parseOllamaAddress("127.0.0.2:20675"));
  const plan = { kind: "other", launcher: "server", command: "/fixture", args: ["serve"] } as const;
  const deadlines: number[] = [];
  let spawns = 0;
  const start = createOllamaStart(time, () => ok(plan), async () => { spawns++; return success; }, async (context) => {
    const fault = faults[deadlines.length];
    deadlines.push(context.deadline);
    return fault === undefined ? ok("0.40.25") : err(fault);
  });
  const gate = createOllamaStartGate(address, { ...time, start });
  value(gate.activate());
  return { time, deadlines, get spawns() { return spawns; }, result: value(gate.apply(true, startMs)).request.start(waiting) };
}

for (const fault of [refused, { code: "owner_unverified" }, { code: "bad_reply" }, { code: "timeout" },
  { code: "unreachable", connectCause: "other" }] as const) {
  it(`continues startup checks after ${JSON.stringify(fault)} and bounds each poll`, async () => {
    const f = readiness([refused, fault], 3_400);
    await flush();
    f.time.advance(250);
    await flush();
    f.time.advance(250);
    await flush();
    f.time.advance(2_900);
    assert.deepEqual(await f.result, success);
    assert.deepEqual(f.deadlines, [3_400, 3_250, 3_400]);
    assert.equal(f.spawns, 1);
  });
}

for (const [fault, expected] of [[{ code: "bad_reply" }, "not_ollama"],
  [{ code: "owner_unverified" }, "owner_unverified"], [refused, "start_timeout"]] as const) {
  it(`keeps the last startup fault ${expected} until the deadline`, async () => {
    const f = readiness([refused, { code: "bad_reply" }, fault]);
    await flush();
    f.time.advance(250);
    await flush();
    f.time.advance(250);
    await flush();
    assert.equal(f.deadlines.length, 3);
    f.time.advance(4_500);
    assert.deepEqual(await f.result, err(expected));
    assert.equal(f.time.pending, 0);
  });
}

it("ends startup checks at once for an unsupported server version", async () => {
  const f = readiness([refused, { code: "too_old" }]);
  await flush();
  f.time.advance(250);
  assert.deepEqual(await f.result, err("too_old"));
  assert.equal(f.time.pending, 0);
});

it("allows work only after activation", async () => {
  const f = fixture();
  const { request, background } = f.accept();
  assert.equal(request.allowed(), false);
  assert.deepEqual(await request.start(waiting), err("inactive"));
  assert.deepEqual(background.scheduleRefresh(() => assert.fail("refresh before activation")), err("inactive"));
  assert.equal(f.calls.length, 0);
  value(f.gate.activate());
  assert.equal(request.allowed(), true);
});

it("keeps requests and refreshes inactive when the relay record is unavailable", async () => {
  const f = fixture();
  const { request, background } = f.accept();
  value(f.gate.activate(false));
  assert.equal(request.allowed(), false);
  assert.deepEqual(await request.start(waiting), err("relay_record_unavailable"));
  assert.deepEqual(background.scheduleRefresh(() => assert.fail("refresh without a relay record")), err("relay_record_unavailable"));
  assert.equal(f.calls.length, 0);
  assert.equal(f.time.pending, 0);
});

it("uses the default start limit when the supplied duration is invalid", async () => {
  for (const invalid of [0, -1, Number.NaN, Infinity]) {
    const f = fixture();
    value(f.gate.activate());
    const result = f.accept(true, invalid).request.start(waiting);
    await flush();
    assert.equal(f.calls[0]?.deadline, 30_000);
    f.time.advance(30_000);
    assert.deepEqual(await result, err("start_timeout"));
    f.gate.close();
    assert.equal(f.time.pending, 0);
  }
});

it("keeps the relay address fixed across generations", async () => {
  const f = fixture();
  Object.assign(f.address, { port: 1 });
  value(f.gate.activate());
  f.accept();
  const start = f.accept().request.start(waiting);
  await flush();
  assert.deepEqual(f.calls[0]?.address, { host: "127.0.0.2", port: 11434, family: 4 });
  f.calls[0]?.finish(success);
  assert.deepEqual(await start, success);
});

it("shares one in-flight start across generations and releases only the cancelled waiter", async () => {
  const f = fixture();
  value(f.gate.activate());
  const client = new AbortController();
  const first = f.accept().request.start({ ...waiting, signal: client.signal });
  await flush();
  const second = f.accept().request.start(waiting);
  await flush();
  client.abort();
  assert.deepEqual(await first, err("aborted"));
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]?.signal.aborted, false);
  f.calls[0]?.finish(success);
  assert.deepEqual(await second, success);
  assert.equal(f.time.pending, 0);
});

it("does not request a start for a client that is already cancelled", async () => {
  const f = fixture();
  value(f.gate.activate());
  const wait = f.accept().request.start({ ...waiting, signal: AbortSignal.abort() });
  await flush();
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await wait, err("aborted"));
});

it("ends an early waiter at its own deadline and keeps the flight even without waiters", async () => {
  const f = fixture();
  value(f.gate.activate());
  const { request } = f.accept();
  const early = request.start({ deadline: 100 });
  await flush();
  f.time.advance(100);
  assert.deepEqual(await early, err("deadline"));
  assert.equal(f.calls[0]?.signal.aborted, false);
  const later = request.start(waiting);
  await flush();
  assert.equal(f.calls.length, 1);
  f.calls[0]?.finish(success);
  assert.deepEqual(await later, success);
});

it("keeps a queued start until its bound when its only client cancels", async () => {
  const f = fixture();
  value(f.gate.activate());
  const client = new AbortController();
  const pending = f.accept().request.start({ ...waiting, signal: client.signal });
  client.abort();
  assert.deepEqual(await pending, err("aborted"));
  await flush();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]?.signal.aborted, false);
  f.time.advance(30_000);
  assert.equal(f.calls[0]?.signal.aborted, true);
  assert.equal(f.time.pending, 0);
});

it("bounds concurrent waiters and admits a new waiter after cancellation", async () => {
  const f = fixture();
  value(f.gate.activate());
  const client = new AbortController();
  const { request } = f.accept();
  const full = Array.from({ length: 1_024 }, () => request.start({ ...waiting, signal: client.signal }));
  const extra = request.start(waiting);
  await flush();
  client.abort();
  const next = request.start(waiting);
  await flush();
  assert.equal(f.calls.length, 1);
  f.calls[0]?.finish(success);
  assert.deepEqual(await extra, err("busy"));
  assert.deepEqual(await next, success);
  assert.ok((await Promise.all(full)).every((r) => !r.ok && r.error === "aborted"));
});

it("does not start for a waiter whose deadline has passed", async () => {
  const f = fixture();
  value(f.gate.activate());
  const wait = f.accept().request.start({ deadline: 0 });
  await flush();
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await wait, err("deadline"));
});

it("revokes starts, request reads, background writes and refresh timers on accepted off", async () => {
  const f = fixture();
  value(f.gate.activate());
  const { request, background } = f.accept();
  const pending = request.start(waiting);
  await flush();
  const refresh = () => assert.fail("refresh after off");
  value(background.scheduleRefresh(refresh));
  const oldTimer = f.time.callbacks.at(-1);
  const off = f.accept(false);
  assert.equal(f.gate.enabled, false);
  assert.equal(request.signal.aborted, true);
  assert.equal(background.signal.aborted, true);
  assert.equal(f.calls[0]?.signal.aborted, true);
  assert.equal(f.time.pending, 0);
  assert.deepEqual(await pending, err("aborted"));
  assert.equal(background.allowed(), false);
  assert.equal(request.allowed(), false);
  assert.deepEqual(await off.request.start(waiting), err("off"));
  oldTimer?.();
});

it("does not invoke a queued start after off and re-enable", async () => {
  const f = fixture();
  value(f.gate.activate());
  const pending = f.accept().request.start(waiting);
  f.accept(false);
  f.accept();
  await flush();
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await pending, err("aborted"));
});

it("does not let an old handler claim the new epoch on its first use", async () => {
  const f = fixture();
  value(f.gate.activate());
  const old = f.accept();
  const off = f.accept(false);
  const current = f.accept();
  assert.equal(f.gate.enabled, true);
  assert.notEqual(old.request.epoch, current.request.epoch);
  assert.equal(old.request.allowed(), false);
  assert.deepEqual(await old.request.start(waiting), err("aborted"));
  assert.deepEqual(await off.request.start(waiting), err("off"));
  assert.equal(current.request.allowed(), true);
  assert.equal(f.calls.length, 0);
});

it("retirement ends background work and its waiter, without revoking the request epoch", async () => {
  const f = fixture();
  value(f.gate.activate());
  const old = f.accept();
  const pending = old.background.start(waiting);
  value(old.background.scheduleRefresh(() => assert.fail("refresh after retirement")));
  const retiredTimer = f.time.callbacks.at(-1);
  await flush();
  const current = f.accept();
  assert.equal(old.background.signal.aborted, true);
  assert.equal(old.background.allowed(), false);
  assert.deepEqual(await pending, err("aborted"));
  assert.equal(f.time.pending, 1);
  retiredTimer?.();
  assert.equal(old.request.epoch, current.request.epoch);
  assert.equal(old.request.allowed(), true);
  assert.equal(current.background.allowed(), true);
  current.retire();
  assert.equal(current.background.allowed(), false);
  assert.equal(f.calls[0]?.allowed(), true);
  f.calls[0]?.finish(success);
});

it("checks the start permission at use time after a transition", async () => {
  const f = fixture();
  value(f.gate.activate());
  const pending = f.accept().request.start(waiting);
  await flush();
  const start = f.calls[0];
  assert.ok(start);
  assert.equal(start.allowed(), true);
  f.accept(false);
  const current = f.accept();
  const next = current.request.start(waiting);
  await flush();
  assert.equal(start.allowed(), false);
  start.finish(err("owner_refused"));
  await flush();
  const joined = current.request.start(waiting);
  await flush();
  assert.equal(f.calls.length, 2);
  f.calls[1]?.finish(success);
  assert.deepEqual(await pending, err("aborted"));
  assert.deepEqual(await Promise.all([next, joined]), [success, success]);
});

it("rechecks snapshot write and rename permissions after waits", async () => {
  const f = fixture();
  value(f.gate.activate());
  const { background } = f.accept();
  assert.equal(background.allowed(), true); // Before staging.
  await flush();
  assert.equal(background.allowed(), true); // At write.
  f.accept(false);
  f.accept();
  await flush();
  assert.equal(background.allowed(), false); // At rename.
});

it("releases the slot at the 30 second start limit and backs off after timeout", async () => {
  const f = fixture();
  value(f.gate.activate());
  const { request } = f.accept();
  const pending = request.start(waiting);
  await flush();
  f.time.advance(29_999);
  assert.equal(f.calls[0]?.allowed(), true);
  f.time.advance(1);
  assert.equal(f.calls[0]?.allowed(), false);
  assert.equal(f.calls[0]?.signal.aborted, true);
  assert.deepEqual(await pending, err("start_timeout"));
  assert.deepEqual(await request.start(waiting), err("start_failed"));
  assert.equal(f.time.pending, 0);
});

it("caps a configured start at 120 seconds", async () => {
  const f = fixture();
  value(f.gate.activate());
  const pending = f.accept(true, 999_999).request.start(waiting);
  await flush();
  f.time.advance(119_999);
  assert.equal(f.calls[0]?.allowed(), true);
  f.time.advance(1);
  assert.equal(f.calls[0]?.allowed(), false);
  assert.deepEqual(await pending, err("start_timeout"));
});

it("starts the 30 second backoff at failure and keeps it on ordinary reload", async () => {
  const f = fixture();
  value(f.gate.activate());
  const initial = f.accept().request.start(waiting);
  await flush();
  f.time.advance(5_000);
  f.calls[0]?.finish(err("owner_refused"));
  assert.deepEqual(await initial, err("owner_refused"));
  const { request } = f.accept();
  f.time.advance(29_999);
  const tooEarly = request.start(waiting);
  await flush();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(await tooEarly, err("start_failed"));
  f.time.advance(1);
  const next = request.start(waiting);
  await flush();
  assert.equal(f.calls.length, 2);
  f.calls[1]?.finish(success);
  assert.deepEqual(await next, success);
});

it("runs only one scheduled refresh at 60 seconds", () => {
  const f = fixture();
  value(f.gate.activate());
  const { background } = f.accept();
  let runs = 0;
  value(background.scheduleRefresh(() => { runs++; }));
  assert.deepEqual(background.scheduleRefresh(() => { runs++; }), err("timer_pending"));
  f.time.advance(59_999);
  assert.equal(runs, 0);
  f.time.advance(1);
  assert.equal(runs, 1);
  assert.equal(f.time.pending, 0);
});

it("rejects a non-finite wait deadline without a start", async () => {
  const f = fixture();
  value(f.gate.activate());
  const wait = f.accept().request.start({ deadline: Infinity });
  await flush();
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await wait, err("deadline"));
});

it("refuses late start completion before the timeout callback runs", async () => {
  const time = clock();
  let now = 0;
  let allowedAtDeadline: boolean | undefined;
  let context: OllamaStartContext | undefined;
  const gate = createOllamaStartGate(value(parseOllamaAddress("[::1]:11434")), {
    after: time.after, now: () => now, start: (start) => {
      context = start;
      now = 30_000;
      allowedAtDeadline = start.allowed();
      return Promise.resolve(success);
    },
  });
  value(gate.activate());
  assert.deepEqual(await value(gate.apply(true)).request.start(waiting), err("start_timeout"));
  assert.equal(allowedAtDeadline, false);
  assert.equal(context?.signal.aborted, true);
});

it("maps a rejected start to a fixed failure and clears its timers", async () => {
  const time = clock();
  const start: OllamaStartDeps<never>["start"] = () => Promise.reject(new Error("adapter failed"));
  const gate = createOllamaStartGate(value(parseOllamaAddress("[::1]:11434")), { ...time, start });
  value(gate.activate());
  assert.deepEqual(await value(gate.apply(true)).request.start(waiting), err("start_failed"));
  assert.equal(time.pending, 0);
});

it("closes all pending work and never reactivates", async () => {
  const f = fixture();
  value(f.gate.activate());
  const { request, background } = f.accept();
  const pending = request.start({ deadline: 200 });
  value(background.scheduleRefresh(() => assert.fail("refresh after close")));
  await flush();
  f.gate.close();
  f.gate.close();
  assert.equal(f.gate.enabled, false);
  assert.equal(request.signal.aborted, true);
  assert.equal(background.signal.aborted, true);
  assert.equal(f.calls[0]?.signal.aborted, true);
  assert.deepEqual(await pending, err("aborted"));
  assert.equal(f.time.pending, 0);
  assert.deepEqual(f.gate.activate(), err("closed"));
  assert.deepEqual(f.gate.apply(true), err("closed"));
});
