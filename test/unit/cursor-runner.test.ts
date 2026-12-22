import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { it, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  createCursorRunner, prepareCursorFolders, readCursorModels, resolveCursorBinary,
  type CursorArgv, type CursorSpawn, type WorkspaceDir,
} from "../../src/cursor-runner.js";
import { ok } from "../../src/result.js";

const UUID = "12345678-1234-1234-1234-123456789abc";
const work = { cwd: `/state/cursor/3123/${UUID}`, configDir: `/state/cursor-config/3123/${UUID}` } as WorkspaceDir;
const folders = { neutralCwd: "/state/cursor-cwd", cliConfigDir: "/state/cursor-config/3123/cli" };
const newRun = ["-p", "--output-format", "stream-json", "--stream-partial-output", "--model", "composer-2.5",
  "--trust", "--sandbox", "enabled"];

type BinaryStat = { mode?: number; uid?: number; file?: boolean };
const binaryFs = (paths: Record<string, BinaryStat & { real: string }>, stats: Record<string, BinaryStat> = {}) => ({
  realpath: (path: string) => paths[path]?.real ?? "",
  lstat: (real: string) => {
    const binary = Object.values(paths).find((item) => item.real === real);
    const entry = binary ?? stats[real] ?? {};
    const file = entry.file ?? (binary !== undefined);
    return { isFile: () => file, isDirectory: () => !file, uid: entry.uid ?? 100, mode: entry.mode ?? 0o755 };
  },
  checkExecutable: () => {},
  uid: 100,
});

it("prefers agent across absolute PATH entries and ignores relative or empty entries", () => {
  const fs = binaryFs({
    "relative/agent": { real: "/relative" }, "/first/cursor-agent": { real: "/fallback" },
    "/second/agent": { real: "/canonical/agent" },
  });
  assert.deepEqual(resolveCursorBinary(undefined, "relative::/first:/second", fs), ok("/canonical/agent"));
  assert.deepEqual(resolveCursorBinary(undefined, "relative::/first", fs), ok("/fallback"));
});

for (const [name, stat] of Object.entries({
  "group writable": { mode: 0o775 }, "world writable": { mode: 0o757 },
  "foreign owned": { uid: 101 }, "not a file": { file: false },
})) {
  it(`refuses a ${name} explicit binary without falling back to PATH`, () => {
    const fs = binaryFs({ "/explicit": { real: "/rejected", ...stat }, "/first/agent": { real: "/valid" } });
    assert.deepEqual(resolveCursorBinary("/explicit", "/first", fs), { ok: false, error: "binary_missing" });
  });
}

it("refuses a real path whose parent would add another PATH entry", () => {
  const fs = binaryFs({ "/explicit": { real: "/first:/second/agent" } });
  assert.deepEqual(resolveCursorBinary("/explicit", undefined, fs), { ok: false, error: "binary_missing" });
});

it("accepts a root-owned explicit binary at its absolute real path", () => {
  const fs = binaryFs({ "/explicit": { real: "/trusted/agent", uid: 0 }, "/first/agent": { real: "/other" } });
  assert.deepEqual(resolveCursorBinary("/explicit", "/first", fs), ok("/trusted/agent"));
});

for (const [name, stat] of Object.entries({
  "user-owned 0775": { uid: 100, mode: 0o775 },
  "user-owned 0777": { uid: 100, mode: 0o777 },
  "root-owned 0777": { uid: 0, mode: 0o777 },
  "foreign-owned 0755": { uid: 101, mode: 0o755 },
  "foreign-owned 0775": { uid: 101, mode: 0o775 },
  "foreign-owned 0757": { uid: 101, mode: 0o757 },
})) {
  it(`refuses a ${name} ancestor of the resolved binary`, () => {
    const fs = binaryFs({ "/explicit": { real: "/install/bin/agent" } }, { "/install": stat });
    assert.deepEqual(resolveCursorBinary("/explicit", undefined, fs), { ok: false, error: "binary_missing" });
  });
}

it("accepts a root-owned 1777 ancestor of the resolved binary", () => {
  const real = "/install/bin/agent";
  const fs = binaryFs({ "/explicit": { real } }, { "/install": { uid: 0, mode: 0o1777 } });
  assert.deepEqual(resolveCursorBinary("/explicit", undefined, fs), ok(real));
});

const install = "/home/me/.local/share/cursor-agent/versions/test-version";
const launcher = { "/explicit": { real: `${install}/cursor-agent` } };
const bundledNode = `${install}/node`;
const bundledIndex = `${install}/index.js`;
const companions = {
  [bundledNode]: { file: true, mode: 0o700 }, [bundledIndex]: { file: true, mode: 0o600 },
};
it("accepts a private versioned launcher and its private companion files", () => {
  const fs = binaryFs(launcher, { ...companions, [install]: { mode: 0o700 } });
  assert.deepEqual(resolveCursorBinary("/explicit", undefined, fs), ok(`${install}/cursor-agent`));
});

it("refuses a versioned launcher with a writable bundled Node binary", () => {
  const fs = binaryFs(launcher, { ...companions, [bundledNode]: { file: true, mode: 0o770 } });
  assert.deepEqual(resolveCursorBinary("/explicit", undefined, fs), { ok: false, error: "binary_missing" });
});

it("refuses a versioned launcher when its bundled Node cannot execute", () => {
  const fs = {
    ...binaryFs(launcher, companions),
    checkExecutable: (path: string) => {
      if (path === bundledNode) throw new Error("Not executable");
    },
  };
  assert.deepEqual(resolveCursorBinary("/explicit", undefined, fs), { ok: false, error: "binary_missing" });
});

it("refuses a versioned launcher with a foreign-owned index file", () => {
  const fs = binaryFs(launcher, { ...companions, [bundledIndex]: { file: true, mode: 0o600, uid: 101 } });
  assert.deepEqual(resolveCursorBinary("/explicit", undefined, fs), { ok: false, error: "binary_missing" });
});

class Child extends EventEmitter {
  readonly pid = 123;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
}

const fixture = (env: NodeJS.ProcessEnv = {}) => {
  const calls: Parameters<CursorSpawn>[] = [];
  const child = new Child();
  const signals: string[] = [];
  const runner = createCursorRunner("/canonical/agent", folders, {
    env,
    spawn: (...args) => { calls.push(args); return child; },
    signalGroup: (_pid, signal) => { signals.push(String(signal)); return false; },
  });
  return { runner, calls, child, signals };
};

for (const [name, form, args, cwd, configDir] of [
  ["new run", { kind: "run", model: "composer-2.5", workspace: work }, newRun, work.cwd, work.configDir],
  ["resume", { kind: "run", model: "composer-2.5", workspace: work, resume: UUID },
    [...newRun, "--resume", UUID], work.cwd, work.configDir],
  ["enable", { kind: "mcp-enable", workspace: work }, ["mcp", "enable", "subswitch_cursor_bridge"], work.cwd, work.configDir],
  ["list", { kind: "mcp-list" }, ["mcp", "list"], folders.neutralCwd, folders.cliConfigDir],
  ["models", { kind: "models" }, ["models"], folders.neutralCwd, folders.cliConfigDir],
  ["neutral status", { kind: "status" }, ["status"], folders.neutralCwd, folders.cliConfigDir],
  ["chat status", { kind: "status", workspace: work }, ["status"], work.cwd, work.configDir],
  ["version", { kind: "version" }, ["--version"], folders.neutralCwd, folders.cliConfigDir],
] as const satisfies readonly (readonly [string, CursorArgv, readonly string[], string, string])[]) {
  it(`starts ${name} with the closed tuple, fixed cwd and selected config folder`, () => {
    const { runner, calls } = fixture({ CURSOR_CONFIG_DIR: "/untrusted" });
    assert.equal(runner.start(form).ok, true);
    assert.deepEqual(calls, [["/canonical/agent", args, { cwd, env: {
      PATH: "/canonical:/usr/bin:/bin:/usr/sbin:/sbin", CURSOR_CONFIG_DIR: configDir,
    } }]]);
  });
}

it("refuses dash-prefixed model and resume arguments before any start", () => {
  const { runner, calls } = fixture();
  assert.deepEqual(runner.start({ kind: "run", model: "--force", workspace: work }), { ok: false, error: "bad_id" });
  assert.deepEqual(runner.start({ kind: "run", model: "composer-2.5", resume: "--yolo", workspace: work }),
    { ok: false, error: "run_failed" });
  assert.deepEqual(calls, []);
});

it("reports a deferred Cursor spawn ENOENT as binary_missing", async () => {
  const { runner, child } = fixture();
  const pending = readCursorModels(runner);
  await nextTurn();
  child.emit("error", Object.assign(new Error("fake spawn"), { code: "ENOENT" }));
  assert.deepEqual(await pending, { ok: false, error: "binary_missing" });
});

for (const pid of [undefined, 123]) {
  it(`returns run_failed on EMFILE ${pid === undefined ? "without" : "with"} a process group`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const stdout = pid === undefined ? undefined : new PassThrough();
    const child = Object.assign(new EventEmitter(), { pid, stdin: undefined, stdout, stderr: undefined });
    const signals: [number, NodeJS.Signals | 0][] = [];
    const runner = createCursorRunner("/canonical/agent", folders, {
      env: {},
      spawn: () => {
        setImmediate(() => child.emit("error", Object.assign(new Error("fake spawn"), { code: "EMFILE" })));
        return child;
      },
      signalGroup: (group, signal) => { signals.push([group, signal]); return signal === "SIGTERM"; },
    });
    assert.deepEqual(runner.start({ kind: "status" }), { ok: false, error: "run_failed" });
    // The test runner fails on an uncaught exception or unhandled rejection during this turn.
    await nextTurn();
    t.mock.timers.tick(2000);
    assert.deepEqual(signals, pid === undefined ? [] : [[pid, "SIGTERM"], [pid, "SIGKILL"]]);
    if (stdout !== undefined) assert.equal(stdout.destroyed, true);
  });
}

const state = async (t: TestContext) => {
  const path = await mkdtemp(join(tmpdir(), "cursor-folders-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
};

for (const [level, fault] of [
  ["cursor-cwd", "symlink"], ["cursor-config", "symlink"], ["cursor-config/3123", "mode"],
  ["cursor-config/3123/cli", "uid"],
] as const) {
  it(`refuses ${level} when its ${fault} check fails`, async (t) => {
    const root = await state(t);
    const target = join(root, level);
    if (fault === "symlink") await symlink(root, target);
    else await mkdir(target, { recursive: true, mode: fault === "mode" ? 0o755 : 0o700 });
    const fs = {
      mkdir,
      lstat: async (path: string) => {
        const stat = await lstat(path);
        return fault === "uid" && path === target ? Object.assign(stat, { uid: stat.uid + 1 }) : stat;
      },
    };
    assert.deepEqual(await prepareCursorFolders(root, 3123, fs), { ok: false, error: "state_folder" });
  });
}

it("stops the group and returns a fixed error when stderr exceeds 64 KiB", async () => {
  const { runner, child, signals } = fixture();
  const started = runner.start({ kind: "status" });
  assert.ok(started.ok);
  child.stderr.write(Buffer.alloc(64 * 1024));
  assert.deepEqual(signals, []);
  child.stderr.end("x");
  child.emit("close", 0, null);
  const stderr = await started.value.stderr;
  assert.equal(stderr.ok, false);
  if (!stderr.ok) assert.equal(stderr.error, "run_failed");
  assert.deepEqual(await started.value.exited, { ok: false, error: "run_failed" });
  assert.deepEqual(signals, ["SIGTERM"]);
});

const models = (rows: readonly string[]) => `Available models\n\n${rows.join("\n")}\n\nTip: sample\n`;
for (const [name, text] of [
  ["output bytes", models([`a - ${"x".repeat(256 * 1024)}`])],
  ["ID count", models(Array.from({ length: 2001 }, (_, i) => `m${i} - Model`))],
  ["ID grammar", models(["--option - Model"])],
] as const) {
  it(`refuses a models list that exceeds the ${name} bound`, async () => {
    const { runner, child } = fixture();
    const result = readCursorModels(runner);
    child.stdout.end(text);
    child.stderr.end();
    child.emit("close", 0, null);
    assert.deepEqual(await result, { ok: false, error: "run_failed" });
  });
}

it("bounds the pipe wait when the original process group has already gone", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { runner, child } = fixture();
  const started = runner.start({ kind: "status" });
  assert.ok(started.ok);
  started.value.killGroup();
  t.mock.timers.tick(499);
  assert.equal(child.stderr.destroyed, false);
  t.mock.timers.tick(1);
  assert.equal(child.stdout.destroyed, true);
  assert.equal(child.stderr.destroyed, true);
  assert.deepEqual(await started.value.exited, { ok: false, error: "run_failed" });
});

for (const event of ["close", "error"] as const) {
  it(`cancels the pipe deadline on child ${event}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { runner, child } = fixture();
    const started = runner.start({ kind: "status" });
    assert.ok(started.ok);
    started.value.killGroup();
    if (event === "close") {
      child.stderr.end();
      child.emit("close", 0, null);
      assert.deepEqual(await started.value.exited, ok({ code: 0, signal: null }));
    } else {
      child.emit("error", Object.assign(new Error("fixture"), { code: "ENOENT" }));
      assert.deepEqual(await started.value.exited, { ok: false, error: "binary_missing" });
    }
    t.mock.timers.tick(500);
    assert.equal(child.stdout.destroyed, false);
  });
}

it("reports oversized models output before an unresponsive child closes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { runner, child, signals } = fixture();
  const result = readCursorModels(runner);
  child.stdout.write(Buffer.alloc(256 * 1024 + 1));
  assert.deepEqual(signals, ["SIGTERM"]);
  const outcome = await Promise.race([result, new Promise((resolve) => setImmediate(() => resolve("still waiting")))]);
  assert.deepEqual(outcome, { ok: false, error: "run_failed" });
});

it("returns only IDs from the bounded models list and starts it once", async () => {
  const { runner, child, calls } = fixture();
  const result = readCursorModels(runner);
  child.stdout.end(models(["composer-2.5 - Composer​", "auto - Automatic"]));
  child.stderr.end();
  child.emit("close", 0, null);
  assert.deepEqual(await result, ok(["composer-2.5", "auto"]));
  assert.deepEqual(calls.map(([, args]) => args), [["models"]]);
});

it("times out a models command at 10 seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { runner, signals } = fixture();
  const result = readCursorModels(runner);
  t.mock.timers.tick(9999);
  assert.deepEqual(signals, []);
  t.mock.timers.tick(1);
  assert.deepEqual(await result, { ok: false, error: "timeout" });
  assert.deepEqual(signals, ["SIGTERM"]);
});

it("does not start a models command when the signal is already aborted", async () => {
  const { runner, calls } = fixture();
  assert.deepEqual(await readCursorModels(runner, AbortSignal.abort()), { ok: false, error: "run_failed" });
  assert.deepEqual(calls, []);
});
