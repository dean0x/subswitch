import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { trackCliProcess, type CliProcess } from "../../src/cli-process.js";
import { err, ok } from "../../src/result.js";

const program = fileURLToPath(new URL("../fixtures/cli-process-group.mjs", import.meta.url));

const start = async (t: TestContext, mode: "ignores-term" | "held-pipe" | "normal-close") => {
  const home = await mkdtemp(join(tmpdir(), "cli-process-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const marker = join(home, "survivor-term");
  const tracked = trackCliProcess(spawn(process.execPath, [program, mode, marker], { cwd: home, env: {}, detached: true, stdio: "pipe" }), {
    signalGroup: (pid, signal) => {
      try { return process.kill(-pid, signal); } catch { return false; }
    },
    maxStderrBytes: 1024, stderrError: "stderr_limit", closeError: "pipe_timeout", spawnError: () => "spawn_failed",
  });
  assert.ok(tracked.ok);
  t.after(() => tracked.value.killGroup());
  return { child: tracked.value, marker };
};

const readSurvivorPid = async (child: CliProcess<string>): Promise<number> => {
  const lines = createInterface({ input: child.stdout });
  try {
    const pid = Number((await lines[Symbol.asyncIterator]().next()).value);
    assert.ok(Number.isSafeInteger(pid) && pid > 1, "The fixture must report the ready descendant PID");
    return pid;
  } finally {
    lines.close();
  }
};

const killSurvivor = (pid: number | undefined): void => {
  if (pid === undefined) return;
  try { process.kill(pid, "SIGKILL"); }
  catch (error) { assert.equal((error as NodeJS.ErrnoException).code, "ESRCH"); }
};

it("sends TERM to the group, then KILL to a parent that does not stop", { timeout: 8000 }, async (t) => {
  const { child } = await start(t, "ignores-term");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  assert.equal((await lines.next()).value, "descendant ready");
  child.killGroup();
  assert.equal((await lines.next()).value, '{"code":0,"signal":null}');
  assert.deepEqual(await child.exited, ok({ code: null, signal: "SIGKILL" }));
});

it("ends its wait after KILL when a detached descendant holds the error output", { timeout: 8000 }, async (t) => {
  const { child } = await start(t, "held-pipe");
  let pid: number | undefined;
  try {
    pid = await readSurvivorPid(child);
    child.killGroup();
    const exit = await Promise.race([child.exited, delay(4000, "still active", { ref: false })]);
    assert.deepEqual(exit, err("pipe_timeout"));
    assert.deepEqual(await child.stderr, err("stderr_limit"));
    assert.equal(process.kill(pid, 0), true);
  } finally {
    killSurvivor(pid);
  }
});

it("stops a surviving group member after the leader closes normally", { timeout: 8000 }, async (t) => {
  const { child, marker } = await start(t, "normal-close");
  let pid: number | undefined;
  try {
    pid = await readSurvivorPid(child);
    assert.deepEqual(await child.exited, ok({ code: 0, signal: null }));
    let actual = "";
    for (let attempt = 0; attempt < 25 && actual === ""; attempt++) {
      actual = await readFile(marker, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      if (actual === "") await delay(20);
    }
    assert.equal(actual, "stopped", "The surviving group member must stop on TERM");
  } finally {
    killSurvivor(pid);
  }
});
