import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { cliChildEnv, createCliGroupOwner, readCliCommandOutput, trackCliProcess } from "../../src/cli-process.js";
import { err, ok } from "../../src/result.js";

class SampleChild extends EventEmitter {
  readonly pid = process.pid + 1;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();

  finish(output: string): void {
    this.stdout.end(output);
    this.stderr.end();
    this.emit("close", 0, null);
  }
}

it("gives a child only the listed names, and a PATH that starts with the folder of its program", () => {
  const listed = { HOME: "/fake", USER: "fake", LOGNAME: "fake", LANG: "C", LC_ALL: "C", TMPDIR: "/fake/tmp" };
  const source = { ...listed, PATH: "/untrusted", NODE_OPTIONS: "--import=/untrusted.mjs", SAMPLE_API_KEY: "sample", XHOME: "x", HOMEX: "x" };
  const before = { ...source };
  assert.deepEqual(cliChildEnv(source, "/install/bin/sample"), { ...listed, PATH: "/install/bin:/usr/bin:/bin:/usr/sbin:/sbin" });
  assert.deepEqual(source, before);
});

const track = (child: SampleChild, term: boolean) => {
  const signals: (NodeJS.Signals | 0)[] = [];
  const tracked = trackCliProcess(child, {
    signalGroup: (_pid, signal) => { signals.push(signal); return term && signal === "SIGTERM"; },
    maxStderrBytes: 4, stderrError: "stderr_limit", closeError: "pipe_timeout", spawnError: () => "spawn_failed",
  });
  assert.ok(tracked.ok);
  return { child: tracked.value, signals };
};

it("keeps the first error output, drops the rest and does not stop the child", async () => {
  const process = new SampleChild(), signals: unknown[] = [];
  const tracked = trackCliProcess(process, {
    signalGroup: (_pid, signal) => { signals.push(signal); return false; }, maxStderrBytes: 4, dropExtraStderr: true,
    stderrError: "stderr_limit", closeError: "pipe_timeout", spawnError: () => "spawn_failed",
  });
  assert.ok(tracked.ok);
  for (const text of ["123", "456", "x".repeat(100_000)]) process.stderr.write(text);
  await nextTurn();
  assert.deepEqual(signals, []);
  assert.equal(tracked.value.errorOutputBytes?.(), 100_006);
  process.finish("");
  assert.deepEqual(await tracked.value.stderr, ok(Buffer.from("1234")));
  assert.deepEqual(await tracked.value.exited, ok({ code: 0, signal: null }));
});

const command = { timeoutMs: 100, maxBytes: 4, failed: "command_failed", aborted: "cancelled", timeout: "command_timeout",
  waitForStop: false };

it("handles a late EMFILE when the spawn has no pipes", async () => {
  const child = Object.assign(new EventEmitter(), { stdin: null, stdout: undefined, stderr: null });
  const tracked = trackCliProcess(child, {
    signalGroup: () => false, maxStderrBytes: 4, stderrError: "stderr_limit", closeError: "pipe_timeout",
    spawnError: () => "spawn_failed",
  });
  assert.deepEqual(tracked, err("spawn_failed"));
  await nextTurn();
  assert.doesNotThrow(() => child.emit("error", Object.assign(new Error("Sample spawn error"), { code: "EMFILE" })));
});

it("stops the group and drops the open pipe on EMFILE", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stdout = new PassThrough(), signals: unknown[] = [];
  const child = Object.assign(new EventEmitter(), { pid: process.pid + 1, stdin: undefined, stdout, stderr: undefined });
  assert.deepEqual(trackCliProcess(child, {
    signalGroup: (pid, signal) => { signals.push([pid - process.pid, signal]); return signal === "SIGTERM"; },
    maxStderrBytes: 4, stderrError: "stderr_limit", closeError: "pipe_timeout", spawnError: () => "spawn_failed",
  }), err("spawn_failed"));
  // The test runner fails on an uncaught exception or unhandled rejection during this turn.
  setImmediate(() => child.emit("error", Object.assign(new Error("Sample spawn error"), { code: "EMFILE" })));
  await nextTurn();
  t.mock.timers.tick(2_000);
  assert.deepEqual(signals, [[1, "SIGTERM"], [1, "SIGKILL"]]);
  assert.equal(stdout.destroyed, true);
});

it("bounds the pipe wait when the process group has already gone", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const process = new SampleChild();
  const { child } = track(process, false);
  child.killGroup();
  t.mock.timers.tick(499);
  assert.equal(process.stderr.destroyed, false);
  t.mock.timers.tick(1);
  assert.equal(process.stdout.destroyed, true);
  assert.equal(process.stderr.destroyed, true);
  assert.deepEqual(await child.exited, err("pipe_timeout"));
});

for (const event of ["close", "error"] as const) {
  it(`cancels the pipe deadline on child ${event}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const process = new SampleChild();
    const { child } = track(process, false);
    child.killGroup();
    if (event === "close") process.finish("");
    else process.emit("error", new Error("Sample spawn error"));
    assert.deepEqual(await child.exited, event === "close" ? ok({ code: 0, signal: null }) : err("spawn_failed"));
    t.mock.timers.tick(500);
    assert.equal(process.stdout.destroyed, false);
  });
}

it("stops a command at its time limit and not before", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const process = new SampleChild();
  const { child, signals } = track(process, false);
  const output = readCliCommandOutput(child, command);
  t.mock.timers.tick(99);
  assert.deepEqual(signals, []);
  t.mock.timers.tick(1);
  assert.deepEqual(await output, err("command_timeout"));
  assert.deepEqual(signals, ["SIGTERM"]);
  process.finish("");
  await child.exited;
});

it("gives one TERM and one KILL with a two-second grace and a 500 ms pipe wait", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const process = new SampleChild();
  const { child, signals } = track(process, true);
  child.killGroup();
  assert.equal(process.stdin.writableEnded, true);
  child.killGroup();
  t.mock.timers.tick(1_999);
  assert.deepEqual(signals, ["SIGTERM"]);
  t.mock.timers.tick(1);
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  t.mock.timers.tick(499);
  assert.equal(process.stdout.destroyed, false);
  t.mock.timers.tick(1);
  assert.equal(process.stdout.destroyed, true);
  assert.equal(process.stderr.destroyed, true);
  assert.deepEqual(await child.exited, err("pipe_timeout"));
});

it("stops the child when stderr crosses the cap across chunks", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const process = new SampleChild();
  const { child, signals } = track(process, false);
  process.stderr.write("1234");
  assert.deepEqual(signals, []);
  process.stderr.write("5");
  assert.deepEqual(signals, ["SIGTERM"]);
  assert.deepEqual(await child.stderr, err("stderr_limit"));
  process.finish("");
  assert.deepEqual(await child.exited, err("stderr_limit"));
});

it("returns stdout when its size equals the cap", async () => {
  const process = new SampleChild();
  const { child, signals } = track(process, false);
  const output = readCliCommandOutput(child, command);
  process.finish("1234");
  assert.deepEqual(await output, ok(Buffer.from("1234")));
  assert.deepEqual(signals, [0]);
});

it("refuses excess stdout before the child closes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const process = new SampleChild();
  const { child, signals } = track(process, false);
  const output = readCliCommandOutput(child, command);
  process.stdout.write("1234");
  process.stdout.write("5");
  await nextTurn();
  assert.deepEqual(signals, ["SIGTERM"]);
  assert.deepEqual(await output, err("command_failed"));
  process.finish("");
  await child.exited;
});

it("stops for an already-aborted signal and waits for child exit when requested", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const process = new SampleChild();
  const { child, signals } = track(process, false);
  let settled = false;
  const output = readCliCommandOutput(child, { ...command, signal: AbortSignal.abort(), waitForStop: true });
  void output.then(() => { settled = true; });
  await nextTurn();
  assert.deepEqual(signals, ["SIGTERM"]);
  assert.equal(settled, false);
  process.finish("");
  assert.deepEqual(await output, err("cancelled"));
});

it("kills only distinct live child groups on exit and detaches on close", async (t) => {
  const child = new SampleChild();
  const { child: tracked } = track(child, false);
  const kills: [number, NodeJS.Signals | 0][] = [];
  const owner = createCliGroupOwner((pid, signal) => { kills.push([pid, signal]); return true; });
  t.after(owner.close);
  const previous = process.listeners("exit");
  const pendingExit = new Promise<never>(() => {});
  owner.track(1, pendingExit);
  owner.track(process.pid, pendingExit);
  owner.track(child.pid, tracked.exited);
  owner.track(child.pid, tracked.exited);
  owner.track(child.pid + 1, pendingExit);
  const added = process.listeners("exit").filter((listener) => !previous.includes(listener));
  assert.equal(added.length, 1);
  const [onExit] = added;
  assert.ok(onExit);
  child.finish("");
  await tracked.exited;
  onExit(0);
  assert.deepEqual(kills, [[child.pid + 1, "SIGKILL"]]);
  owner.close();
  assert.deepEqual(process.listeners("exit"), previous);
});
