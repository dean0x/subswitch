import assert from "node:assert/strict";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, lstat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawn } from "node:child_process";
import { text } from "node:stream/consumers";
import { createInterface } from "node:readline";
import { it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { CursorRegistry, registeredRunner } from "../../src/cursor-registry.js";
import type { CursorArgv, CursorProcess, WorkspaceDir } from "../../src/cursor-runner.js";
import { liveCursorDeps } from "../../src/server.js";
import { ok } from "../../src/result.js";
import { cleanUp } from "../helpers/clean-up.js";
import { writeFakeCursorAgent } from "../helpers/cursor-fake-agent.js";
import { installCursorHost } from "../helpers/cursor-fake-sdk.js";
import { startHost } from "../helpers/cursor-host-child.js";

const PORT = 3123;
const UUID = "12345678-1234-1234-1234-123456789abc";
const setup = async (t: TestContext) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "cursor-process-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const binary = await writeFakeCursorAgent(home);
  const configured = join(home, "configured-binary");
  await symlink(binary, configured);
  return { home, binary, configured };
};

const runFixture = async (t: TestContext) => {
  const { home, binary, configured } = await setup(t);
  const env = { HOME: home, USER: "fixture", LOGNAME: "fixture", LANG: "C", LC_ALL: "C", TMPDIR: home,
    PATH: "/ignored", CURSOR_CONFIG_DIR: "/ignored", CURSOR_API_KEY: "fixture", NODE_OPTIONS: "--invalid-fixture-option",
    SUBSWITCH_CONFIG: "/ignored", TEST_TOKEN: "fixture", TEST_KEY: "fixture", LCALL: "ignored" };
  const ready = await liveCursorDeps({ binaryPath: configured, port: PORT }, env, home);
  assert.ok(ready.ok);
  return { ...ready.value, binary, configured, env, home };
};

const workspace = async (stateDir: string): Promise<WorkspaceDir> => {
  const cwd = join(stateDir, "cursor", String(PORT), UUID);
  const configDir = join(stateDir, "cursor-config", String(PORT), UUID);
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  await mkdir(configDir, { mode: 0o700 });
  return { cwd, configDir } as WorkspaceDir;
};

it("uses the pinned binary, the cwd and config for each form, and only the allowed env", { timeout: 8000 }, async (t) => {
  const { runner, stateDir, binary, configured, env } = await runFixture(t);
  const oldCoverage = process.env["NODE_V8_COVERAGE"];
  process.env["NODE_V8_COVERAGE"] = join(env.HOME, "fixture-coverage");
  t.after(() => {
    if (oldCoverage === undefined) delete process.env["NODE_V8_COVERAGE"];
    else process.env["NODE_V8_COVERAGE"] = oldCoverage;
  });
  const configPort = join(stateDir, "cursor-config", String(PORT));
  const neutralCwd = join(stateDir, "cursor-cwd");
  const neutralConfig = join(configPort, "cli");
  assert.deepEqual(await readdir(configPort), ["cli"]);
  assert.deepEqual(await readdir(neutralCwd), []);
  await rm(configured);
  const work = await workspace(stateDir);
  const prompt = "--force\n--approve-mcps $(not-a-command)\nFAKE-CURSOR";
  const expectedEnv = { HOME: env.HOME, USER: "fixture", LOGNAME: "fixture", LANG: "C", LC_ALL: "C", TMPDIR: env.TMPDIR,
    PATH: `${dirname(binary)}:/usr/bin:/bin:/usr/sbin:/sbin` };
  const calls: readonly (readonly [CursorArgv, readonly string[], string, string, string])[] = [
    [{ kind: "run", model: "composer-2.5", workspace: work },
      ["-p", "--output-format", "stream-json", "--stream-partial-output", "--model", "composer-2.5", "--trust", "--sandbox", "enabled"],
      work.cwd, work.configDir, prompt],
    [{ kind: "mcp-enable", workspace: work }, ["mcp", "enable", "subswitch_cursor_bridge"], work.cwd, work.configDir, ""],
    [{ kind: "models" }, ["models"], neutralCwd, neutralConfig, ""],
    [{ kind: "mcp-list" }, ["mcp", "list"], neutralCwd, neutralConfig, ""],
    [{ kind: "status" }, ["status"], neutralCwd, neutralConfig, ""],
    [{ kind: "version" }, ["--version"], neutralCwd, neutralConfig, ""],
  ];
  for (const [form, argv, cwd, configDir, stdin] of calls) {
    const started = runner.start(form);
    assert.ok(started.ok);
    const output = text(started.value.stdout);
    started.value.stdin.end(stdin);
    const record: unknown = JSON.parse(await output);
    assert.deepEqual(await started.value.exited, ok({ code: 0, signal: null }));
    assert.deepEqual(record, { argv, cwd, env: { ...expectedEnv, CURSOR_CONFIG_DIR: configDir }, stdin });
    assert.equal((await lstat(cwd)).mode & 0o777, 0o700);
    assert.equal((await lstat(configDir)).mode & 0o777, 0o700);
  }
  for (const path of [dirname(configPort), configPort]) assert.equal((await lstat(path)).mode & 0o777, 0o700);
});

it("reports a fixed missing-binary error if the resolved path disappears", { timeout: 5000 }, async (t) => {
  const { runner, binary } = await runFixture(t);
  await rm(binary);
  const started = runner.start({ kind: "version" });
  const exit = started.ok ? await started.value.exited : started;
  assert.deepEqual(exit, { ok: false, error: "binary_missing" });
});

it("refuses live startup when a config folder is not private", async (t) => {
  const { home, configured } = await setup(t);
  const cache = join(home, "cache");
  const stateDir = join(cache, "subswitch");
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await symlink(home, join(stateDir, "cursor-config"));
  assert.deepEqual(await liveCursorDeps({ binaryPath: configured, port: PORT }, { XDG_CACHE_HOME: cache }, home),
    { ok: false, error: "state_folder" });
});

it("sends TERM to the group then KILL to a parent that does not stop", { timeout: 8000 }, async (t) => {
  const { runner, stateDir } = await runFixture(t);
  const started = runner.start({ kind: "run", model: "composer-2.5", workspace: await workspace(stateDir) });
  assert.ok(started.ok);
  const child = started.value;
  t.after(() => child.killGroup());
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.stdin.end("fixture-group");
  assert.equal((await lines.next()).value, "descendant ready");
  child.killGroup();
  assert.equal((await lines.next()).value, '{"code":0,"signal":null}');
  assert.deepEqual(await child.exited, ok({ code: null, signal: "SIGKILL" }));
});

const readSurvivorPid = async (child: CursorProcess, prompt: string): Promise<number> => {
  const lines = createInterface({ input: child.stdout });
  try {
    const first = lines[Symbol.asyncIterator]().next();
    child.stdin.end(prompt);
    const pid = Number((await first).value);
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

it("frees a registry slot after KILL when a detached descendant holds stderr", { timeout: 8000 }, async (t) => {
  const { runner, stateDir } = await runFixture(t);
  const registry = new CursorRegistry({ maxConcurrentRuns: 1, removeWorkspace: () => {},
    conversations: { closeAll: () => {} }, usage: { flush: () => {} } });
  const registered = registeredRunner(runner, registry);
  const run = registered.start({ kind: "run", model: "composer-2.5", workspace: await workspace(stateDir) });
  assert.ok(run.ok);
  let pid: number | undefined;
  try {
    pid = await readSurvivorPid(run.value, "fixture-held-pipe");
    assert.ok(registered.start({ kind: "status" }).ok);
    assert.deepEqual(registered.start({ kind: "version" }), { ok: false, error: "concurrent_runs_exceeded" });
    run.value.killGroup();
    const exit = await Promise.race([run.value.exited, delay(4000, "still active", { ref: false })]);
    assert.deepEqual(exit, { ok: false, error: "run_failed" });
    assert.deepEqual(await run.value.stderr, { ok: false, error: "run_failed" });
    const next = registered.start({ kind: "version" });
    assert.ok(next.ok);
    next.value.stdin.end();
    assert.deepEqual(await next.value.exited, ok({ code: 0, signal: null }));
    assert.equal(process.kill(pid, 0), true);
  } finally {
    killSurvivor(pid);
    await registry.closeAll(3000);
  }
});

it("stops a surviving group member after the leader closes normally", { timeout: 8000 }, async (t) => {
  const { runner, home, stateDir } = await runFixture(t);
  const run = runner.start({ kind: "run", model: "composer-2.5", workspace: await workspace(stateDir) });
  assert.ok(run.ok);
  let pid: number | undefined;
  try {
    pid = await readSurvivorPid(run.value, "fixture-normal-close");
    assert.deepEqual(await run.value.exited, ok({ code: 0, signal: null }));
    const marker = join(home, "survivor-term");
    let actual = "";
    for (let i = 0; i < 25 && actual === ""; i++) {
      actual = await readFile(marker, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      if (actual === "") await delay(20);
    }
    assert.equal(actual, "stopped", "The surviving group member must stop on TERM");
  } finally {
    run.value.killGroup();
    killSurvivor(pid);
  }
});

it("starts no program from the SDK host in any form, before and after the SDK import", { timeout: 5000 }, async (t) => {
  const install = installCursorHost();
  cleanUp(t, () => install.remove());
  const marker = join(install.base, "marker");
  const started = `${marker}-started`;
  writeFileSync(marker, `#!/bin/sh\n: > "${started}"\n`);
  chmodSync(marker, 0o755);
  // The control: this program does write its mark if something starts it.
  await new Promise((resolve) => { spawn(marker, [], { stdio: "ignore" }).once("close", resolve); });
  assert.equal(existsSync(started), true);
  await rm(started);
  const host = startHost(t, install, { sdk: { marker, programsAtImport: true } });
  await host.ready();
  const run = host.run(await host.chat(), ["programs"]);
  assert.equal((await host.end(run)).kind, "run_end");
  const [atImport] = host.records("programs") as readonly Readonly<Record<string, string>>[];
  for (const codes of [atImport ?? {}, JSON.parse(host.text(run)) as Readonly<Record<string, string>>]) {
    assert.equal(Object.keys(codes).length, 33);
    assert.deepEqual(Object.entries(codes).filter(([, code]) => code !== "ENOENT"), []);
  }
  assert.equal(existsSync(started), false);
  assert.equal(host.output(), "");
});
