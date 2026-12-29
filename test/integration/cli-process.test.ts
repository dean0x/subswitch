import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { trackCliProcess, type CliProcess } from "../../src/cli-process.js";
import { err, ok } from "../../src/result.js";
import { liveGrokRunner } from "../../src/server.js";

/** A parent and its one child, a copy of itself. The first argument selects the part. */
const PROGRAM = `const { appendFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const { join } = require("node:path");
const role = process.argv[2];
const copy = (part, options) => spawn(process.execPath, [__filename, part], options);
if (role === "member") {
  process.on("SIGTERM", () => process.exit(0));
  console.log("member ready");
  process.stdin.resume();
} else if (role === "survivor") {
  process.on("SIGTERM", () => { appendFileSync(join(__dirname, "survivor-term"), "stopped"); process.exit(0); });
  setTimeout(() => process.exit(2), 10000);
  process.send("ready");
} else if (role === "stubborn-leader") {
  process.on("SIGTERM", () => {});
  setTimeout(() => process.exit(2), 7000);
  const member = copy("member", { stdio: ["pipe", "inherit", "ignore"] });
  member.on("exit", (code, signal) => console.log(JSON.stringify({ code, signal })));
} else {
  // "held-pipe": the child leaves the group and holds the error output. "normal-close": it stays in the group.
  const held = role === "held-pipe";
  const child = copy("survivor", { detached: held, stdio: ["ignore", "ignore", held ? "inherit" : "ignore", "ipc"] });
  if (held) {
    process.on("SIGTERM", () => {});
    setTimeout(() => process.exit(2), 9000);
  }
  child.once("message", () => { console.log(child.pid); child.disconnect(); child.unref(); });
}
`;

const folder = async (t: TestContext): Promise<string> => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cli-process-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
};

const signalGroup = (pid: number, signal: NodeJS.Signals | 0): boolean => {
  try { return process.kill(-pid, signal); }
  catch { return false; }
};

const start = async (t: TestContext, role: "stubborn-leader" | "held-pipe" | "normal-close") => {
  const root = await folder(t);
  const program = join(root, "program.cjs");
  await writeFile(program, PROGRAM, { mode: 0o600 });
  const child = spawn(process.execPath, [program, role],
    { cwd: root, env: { NODE_V8_COVERAGE: undefined }, detached: true, stdio: "pipe" });
  const tracked = trackCliProcess(child, {
    signalGroup, maxStderrBytes: 64 * 1024, stderrError: "stderr_limit", closeError: "pipe_timeout",
    spawnError: () => "spawn_failed",
  });
  assert.ok(tracked.ok);
  t.after(() => tracked.value.killGroup());
  tracked.value.stdin.end();
  return { root, child: tracked.value };
};

const lines = (child: CliProcess<unknown>) => createInterface({ input: child.stdout })[Symbol.asyncIterator]();

const readChildPid = async (child: CliProcess<unknown>): Promise<number> => {
  const pid = Number((await lines(child).next()).value);
  assert.ok(Number.isSafeInteger(pid) && pid > 1, "The program must report the ready child PID");
  return pid;
};

const killSurvivor = (pid: number): void => {
  try { process.kill(pid, "SIGKILL"); }
  catch (error) { assert.equal((error as NodeJS.ErrnoException).code, "ESRCH"); }
};

it("sends TERM to the group, then KILL to a leader that does not stop", { timeout: 8000 }, async (t) => {
  const { child } = await start(t, "stubborn-leader");
  const output = lines(child);
  assert.equal((await output.next()).value, "member ready");
  child.killGroup();
  assert.equal((await output.next()).value, '{"code":0,"signal":null}');
  assert.deepEqual(await child.exited, ok({ code: null, signal: "SIGKILL" }));
});

it("ends the wait after KILL when a child outside the group holds the error output", { timeout: 8000 }, async (t) => {
  const { child } = await start(t, "held-pipe");
  const pid = await readChildPid(child);
  t.after(() => killSurvivor(pid));
  child.killGroup();
  const exit = await Promise.race([child.exited, delay(4000, "still active", { ref: false })]);
  assert.deepEqual(exit, err("pipe_timeout"));
  assert.deepEqual(await child.stderr, err("stderr_limit"));
  assert.equal(process.kill(pid, 0), true);
});

it("stops a surviving group member after the leader closes normally", { timeout: 8000 }, async (t) => {
  const { root, child } = await start(t, "normal-close");
  const pid = await readChildPid(child);
  t.after(() => killSurvivor(pid));
  assert.deepEqual(await child.exited, ok({ code: 0, signal: null }));
  let marker = "";
  for (let attempt = 0; attempt < 25 && marker === ""; attempt++) {
    marker = await readFile(join(root, "survivor-term"), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    if (marker === "") await delay(20);
  }
  assert.equal(marker, "stopped", "The surviving group member must stop on TERM");
});

it("starts a program in its own process group and gives it no coverage setting of the relay", { timeout: 8000 }, async (t) => {
  const root = await folder(t);
  const program = join(root, "program");
  await writeFile(program, `#!${process.execPath}
let leader = true;
try { process.kill(-process.pid, 0); } catch { leader = false; }
if (!leader || process.env.NODE_V8_COVERAGE !== undefined) process.exit(1);
console.log("grok 2.0.25");
`);
  await chmod(program, 0o700);
  const coverage = process.env["NODE_V8_COVERAGE"];
  process.env["NODE_V8_COVERAGE"] = join(root, "coverage");
  t.after(() => {
    if (coverage === undefined) delete process.env["NODE_V8_COVERAGE"];
    else process.env["NODE_V8_COVERAGE"] = coverage;
  });
  const runner = liveGrokRunner(program, { home: root, env: { HOME: root } });
  assert.deepEqual(await runner.checkVersion({ cwd: root, tmp: root }), ok({ binaryPath: program, version: "2.0.25" }));
});
