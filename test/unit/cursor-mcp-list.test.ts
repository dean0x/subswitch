import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import { createCursorMcpPreflight } from "../../src/cursor-mcp-list.js";
import { CursorRegistry, registeredRunner } from "../../src/cursor-registry.js";
import type { CursorArgv, CursorProcess, CursorRunner } from "../../src/cursor-runner.js";
import { err, ok } from "../../src/result.js";

const refused = err("preflight_failed");
const passed = ok(undefined);

const fixture = () => {
  let now = 0;
  const forms: CursorArgv[] = [];
  const calls: Array<ReturnType<typeof child>> = [];
  const runner: CursorRunner = { start: (form) => {
    forms.push(form);
    const call = child();
    calls.push(call);
    return ok(call.process);
  } };
  return { runner, forms, calls, clock: () => now, advance: (ms: number) => { now += ms; } };
};

const child = () => {
  const stdout = new PassThrough();
  let stops = 0;
  let finish = (_result: Awaited<CursorProcess["exited"]>): void => {};
  const exited: CursorProcess["exited"] = new Promise((resolve) => { finish = resolve; });
  const end = (output: string | Buffer, code = 0, signal: NodeJS.Signals | null = null): void => {
    stdout.end(output);
    finish(ok({ code, signal }));
  };
  const process: CursorProcess = { stdin: new PassThrough(), stdout, stderr: Promise.resolve(ok(Buffer.alloc(0))),
    exited, killGroup: () => { stops++; end("", 0, "SIGTERM"); } };
  return { process, stdout, end, get stops() { return stops; } };
};

it("accepts only complete ready and error lines, or an empty list", async () => {
  for (const output of ["", "a-B_2: ready\r\nother: Error: Not available: reason\r\n", "a: ready"]) {
    const f = fixture();
    const pending = createCursorMcpPreflight(f.runner, f.clock).check();
    f.calls[0]?.end(output);
    assert.deepEqual(await pending, passed);
    assert.deepEqual(f.forms, [{ kind: "mcp-list" }]);
    assert.equal(f.calls[0]?.process.stdin.writableEnded, true);
  }
});

for (const output of ["banner\na: ready", "bad.name: ready", `${"a".repeat(65)}: ready`, "a: error: message",
  "a: Error: ", "a: ready\n\n", "a: ready \n", "a: Error: bad\rtext", "a: Error: bad\u0000text",
  Buffer.from([0x61, 0x3a, 0x20, 0x45, 0x72, 0x72, 0x6f, 0x72, 0x3a, 0x20, 0xff])]) {
  it(`refuses output outside the list grammar: ${JSON.stringify(output)}`, async () => {
    const f = fixture();
    const pending = createCursorMcpPreflight(f.runner, f.clock).check();
    f.calls[0]?.end(output);
    assert.deepEqual(await pending, refused);
    assert.equal(f.forms.length, 1);
  });
}

it("refuses a bridge name even when the listed server has an error", async () => {
  for (const status of ["ready", "Error: not available"]) {
    const f = fixture();
    const pending = createCursorMcpPreflight(f.runner, f.clock).check();
    f.calls[0]?.end(`ok: ready\nsubswitch_cursor_bridge: ${status}\n`);
    assert.deepEqual(await pending, refused);
  }
});

it("refuses a failed start or nonzero exit and does not cache it", async () => {
  const startFailure = createCursorMcpPreflight({ start: () => err("binary_missing") }, () => 0);
  assert.deepEqual(await startFailure.check(), refused);
  const f = fixture();
  const preflight = createCursorMcpPreflight(f.runner, f.clock);
  const first = preflight.check();
  f.calls[0]?.end("a: ready\n", 1);
  assert.deepEqual(await first, refused);
  const next = preflight.check();
  f.calls[1]?.end("");
  assert.deepEqual(await next, passed);
});

it("refuses and stops a process over the 64 KiB stdout cap", async () => {
  const f = fixture();
  const preflight = createCursorMcpPreflight(f.runner, f.clock);
  const atCap = preflight.check();
  f.calls[0]?.end(`a: Error: ${"x".repeat(65_526)}`);
  assert.deepEqual(await atCap, passed);
  f.advance(30_000);
  const overCap = preflight.check();
  f.calls[1]?.stdout.write(Buffer.alloc(65_537, 0x61));
  assert.deepEqual(await overCap, refused);
  assert.equal(f.calls[1]?.stops, 1);
});

it("stops a list that does not finish within 10 seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  const pending = createCursorMcpPreflight(f.runner, f.clock).check();
  t.mock.timers.tick(9_999);
  assert.equal(f.calls[0]?.stops, 0);
  t.mock.timers.tick(1);
  assert.deepEqual(await pending, refused);
  assert.equal(f.calls[0]?.stops, 1);
});

it("shares a flight and caches a pass for 30 seconds from completion", async () => {
  const f = fixture();
  const preflight = createCursorMcpPreflight(f.runner, f.clock);
  const first = preflight.check();
  const second = preflight.check();
  assert.equal(f.forms.length, 1);
  f.advance(9_000);
  f.calls[0]?.end("one: ready\n");
  assert.deepEqual(await Promise.all([first, second]), [passed, passed]);
  f.advance(29_999);
  assert.deepEqual(await preflight.check(), passed);
  assert.equal(f.forms.length, 1);
  f.advance(1);
  const next = preflight.check();
  f.calls[1]?.end("warning\n");
  assert.deepEqual(await next, refused);
  assert.equal(f.forms.length, 2);
});

it("refuses all waiters when the registry stops the shared child", async () => {
  const f = fixture();
  const registry = new CursorRegistry({ maxConcurrentRuns: 2, removeWorkspace: () => {},
    conversations: { closeAll: () => {} }, usage: { flush: () => {} } });
  const preflight = createCursorMcpPreflight(registeredRunner(f.runner, registry), f.clock);
  const checks = [preflight.check(), preflight.check()];
  await registry.closeAll(100);
  assert.deepEqual(await Promise.all(checks), [refused, refused]);
  assert.equal(f.forms.length, 1);
  assert.equal(f.calls[0]?.stops, 1);
});

it("refuses a cancelled waiter without stopping the shared child", async () => {
  const f = fixture();
  const preflight = createCursorMcpPreflight(f.runner, f.clock);
  const controller = new AbortController();
  const cancelled = preflight.check(controller.signal);
  const active = preflight.check();
  controller.abort();
  assert.deepEqual(await cancelled, refused);
  assert.equal(f.calls[0]?.stops, 0);
  f.calls[0]?.end("");
  assert.deepEqual(await active, passed);
  assert.deepEqual(await preflight.check(controller.signal), refused);
  assert.equal(f.forms.length, 1);
});
