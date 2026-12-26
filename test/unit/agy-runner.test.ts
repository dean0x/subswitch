import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createAgyRunner, type AgyBinaryStat } from "../../src/agy-runner.js";
import { cliInstallFolders } from "../../src/cli-binary.js";
import type { CliSpawn as CursorSpawn } from "../../src/cli-process.js";
import { err, ok } from "../../src/result.js";
import * as server from "../../src/server.js";

const bin = "/install/bin/agy";
const alias = "/links/agy";
const cwd = "/state/agy/turn";
const macho = Buffer.from("cffaedfe", "hex");
const native = { binaryPath: bin, layout: "native" } as const;

class FakeAgy extends EventEmitter {
  readonly pid = 123;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();

  finish(text: string | Buffer, status = 0): void {
    this.stdout.end(text);
    this.stderr.end();
    this.emit("close", status, null);
  }
}

const fixture = ({ binaryPath = alias, entry = alias, installFolders = [], header = macho, missing = false, notExecutable = false, unreadable = false,
  replaceOnRead = false, binaryStat = {}, parentStat = {}, env = {}, term = false, spawnOverride, processIdentity }: {
  readonly binaryPath?: string | null;
  /** The link to the program. */
  readonly entry?: string;
  readonly installFolders?: readonly string[];
  readonly header?: Buffer;
  readonly missing?: boolean;
  readonly notExecutable?: boolean;
  readonly unreadable?: boolean;
  readonly replaceOnRead?: boolean;
  readonly binaryStat?: Partial<AgyBinaryStat>;
  readonly parentStat?: { readonly uid?: number; readonly mode?: number };
  readonly env?: NodeJS.ProcessEnv;
  readonly term?: boolean;
  readonly spawnOverride?: (args: Parameters<CursorSpawn>[1]) => ReturnType<CursorSpawn> | undefined;
  readonly processIdentity?: NonNullable<Parameters<typeof createAgyRunner>[1]["processIdentity"]>;
} = {}) => {
  const calls: Parameters<CursorSpawn>[] = [];
  const reads: [string, number][] = [];
  const signals: (NodeJS.Signals | 0)[] = [];
  const children: FakeAgy[] = [];
  let inode = 1;
  let bytes = header;
  const file = () => ({ isFile: () => true, isDirectory: () => false, uid: 100, mode: 0o755, dev: 1, ino: inode,
    ctimeMs: 1, mtimeMs: 1, size: bytes.length, ...binaryStat });
  const runner = createAgyRunner(binaryPath ?? undefined, {
    env,
    installFolders,
    fs: {
      uid: 100,
      realpath: (path) => {
        if (!missing && (path === entry || path === bin)) return bin;
        throw Object.assign(new Error("FAKE-AGY"), { code: "ENOENT" });
      },
      lstat: (path) => path === bin ? file() : { ...file(), isFile: () => false, isDirectory: () => true,
        uid: 0, mode: 0o755, ...(path === "/install" ? parentStat : {}) },
      checkExecutable: () => { if (notExecutable) throw new Error("FAKE-AGY"); },
      readHeader: (path, maxBytes) => {
        reads.push([path, maxBytes]);
        if (unreadable) throw new Error("FAKE-AGY");
        const stat = file();
        if (replaceOnRead) inode++;
        return { bytes: bytes.subarray(0, maxBytes), stat };
      },
    },
    spawn: (...args) => {
      calls.push(args);
      const failed = spawnOverride?.(args[1]);
      if (failed !== undefined) return failed;
      const child = new FakeAgy();
      children.push(child);
      return child;
    },
    signalGroup: (_pid, signal) => { signals.push(signal); return term && signal === "SIGTERM"; },
    ...(processIdentity === undefined ? {} : { processIdentity }),
  });
  const child = (index = 0) => {
    const result = children[index];
    assert.ok(result, "A fake child must start");
    return result;
  };
  return { runner, calls, reads, signals, child, replace: (header = macho) => { inode++; bytes = header; } };
};

for (const [name, hex] of [
  ["Mach-O", "feedface"], ["Mach-O arm64", "cffaedfe"], ["universal Mach-O", "cafebabe"], ["ELF", "7f454c46"],
]) {
  it(`checks ${name} at the resolved real path without a version or ACP start`, () => {
    const { runner, calls, reads } = fixture({ header: Buffer.from(hex ?? "", "hex") });
    assert.deepEqual(runner.checkLayout(), ok(native));
    assert.deepEqual(reads, [[bin, 256]]);
    assert.deepEqual(calls, []);
  });
}

it("resolves only agy from absolute PATH entries when there is no explicit path", () => {
  const { runner, reads } = fixture({ binaryPath: null, env: { PATH: `relative::/links` } });
  assert.deepEqual(runner.checkLayout(), ok(native));
  assert.deepEqual(reads, [[bin, 256]]);
});

for (const [name, options] of [
  ["a group-writable file", { binaryStat: { mode: 0o775 } }],
  ["a foreign-owned file", { binaryStat: { uid: 101 } }],
  ["a shared-write ancestor", { parentStat: { mode: 0o777 } }],
  ["a non-regular file", { binaryStat: { isFile: () => false } }],
  ["a non-executable file", { notExecutable: true }],
  ["a sh launcher", { header: Buffer.from("#!/bin/sh\nexit 0\n") }],
  ["an env launcher", { header: Buffer.from("#!/usr/bin/env node\n") }],
  ["an unknown format", { header: Buffer.from("plain text") }],
  ["a short header", { header: macho.subarray(0, 3) }],
  ["an unreadable header", { unreadable: true }],
  ["a different file at the checked path after the header read", { replaceOnRead: true }],
] as const) {
  it(`refuses ${name} before any execution`, async () => {
    const { runner, calls } = fixture(options);
    const refusal = err("launcher_unverified");
    assert.deepEqual(runner.checkLayout(), refusal);
    assert.deepEqual(await runner.checkVersion(cwd), refusal);
    assert.deepEqual(await runner.start(cwd), refusal);
    assert.deepEqual(calls, []);
  });
}

const installFolders = cliInstallFolders("/account/home");
for (const folder of installFolders) {
  it(`finds agy in ${folder} and keeps that folder out of the child PATH`, async () => {
    const { runner, calls, child } = fixture({ binaryPath: null, entry: `${folder}/agy`, installFolders, env: { PATH: "" } });
    assert.deepEqual(runner.checkLayout(), ok(native));
    const started = runner.start(cwd);
    child().finish("1.6.1\n");
    assert.equal((await started).ok, true);
    assert.deepEqual(calls.map(([file, , options]) => [file, options.env["PATH"]]),
      [[bin, "/install/bin:/usr/bin:/bin:/usr/sbin:/sbin"], [bin, "/install/bin:/usr/bin:/bin:/usr/sbin:/sbin"]]);
  });
}

it("refuses an untrusted agy in an install folder, and does not report it as missing", () => {
  const { runner } = fixture({ binaryPath: null, entry: "/opt/homebrew/bin/agy", installFolders, env: { PATH: "" },
    binaryStat: { mode: 0o775 } });
  assert.deepEqual(runner.checkLayout(), err("launcher_unverified"));
});

it("reports agy as missing when there is no install folder to search", () => {
  const { runner } = fixture({ binaryPath: null, entry: "/account/home/.local/bin/agy", env: { PATH: "" } });
  assert.deepEqual(runner.checkLayout(), err("binary_missing"));
});

it("finds agy in ~/.local/bin through the live wiring", async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "agy-folders-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const folder = join(home, ".local", "bin");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await writeFile(join(folder, "agy"), macho, { mode: 0o700 });
  assert.deepEqual(server.resolveLiveAgy(undefined, { HOME: home, PATH: "" }).checkLayout(),
    ok({ binaryPath: join(folder, "agy"), layout: "native" }));
});

it("checks the production file adapter on a real alias chain without execution", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agy-layout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "fake-native");
  const first = join(root, "alias");
  const second = join(root, "agy");
  await writeFile(file, macho, { mode: 0o700 });
  await symlink(file, first);
  await symlink(first, second);
  assert.equal(typeof server.resolveLiveAgy, "function");
  assert.deepEqual(server.resolveLiveAgy(second, {}).checkLayout(), ok({ binaryPath: await realpath(file), layout: "native" }));
  await writeFile(file, "#!/bin/sh\nexit 0\n");
  assert.deepEqual(server.resolveLiveAgy(second, {}).checkLayout(), err("launcher_unverified"));
});

it("reports a missing explicit file without a search or a child start", async () => {
  const { runner, calls, reads } = fixture({ missing: true, env: { PATH: "/install/bin" } });
  assert.deepEqual(await runner.checkVersion(cwd), err("binary_missing"));
  assert.deepEqual(calls, []);
  assert.deepEqual(reads, []);
});

it("runs only the version form for diagnostics and returns the parsed release number", async () => {
  const { runner, calls, child } = fixture();
  const result = runner.checkVersion(cwd);
  child().finish("agy 1.6.1\r\n");
  assert.deepEqual(await result, ok({ ...native, version: "1.6.1" }));
  assert.deepEqual(calls.map(([path, args]) => [path, args]), [[bin, ["--version"]]]);
  assert.equal(child().stdin.writableEnded, true);
});

it("returns start_failed on a deferred agy version spawn ENOENT", async () => {
  const { runner, child, calls } = fixture();
  const pending = runner.start(cwd);
  await nextTurn();
  child().emit("error", Object.assign(new Error("fake spawn"), { code: "ENOENT" }));
  assert.deepEqual(await pending, err("start_failed"));
  assert.equal(calls.length, 1);
});

it("returns start_failed on an ACP spawn with no pipes and a late EMFILE", async () => {
  const failed = Object.assign(new EventEmitter(), { stdin: null, stdout: undefined, stderr: null });
  const { runner, child, signals } = fixture({ spawnOverride: ([form]) => {
    if (form !== "acp") return undefined;
    setImmediate(() => failed.emit("error", Object.assign(new Error("fake spawn"), { code: "EMFILE" })));
    return failed;
  } });
  const pending = runner.start(cwd);
  child().finish("1.6.1\n");
  assert.deepEqual(await pending, err("start_failed"));
  // The test runner fails on an uncaught exception or unhandled rejection during this turn.
  await nextTurn();
  assert.deepEqual(signals, [0]);
});

it("checks the same file again before ACP and gives each child only fixed argv and allowed env names", async () => {
  const { runner, child, calls, reads } = fixture({ env: { HOME: "/fake", LC_ALL: "C", LANG: "C", USER: "fake",
    LOGNAME: "fake", TMPDIR: "/fake/tmp", PATH: "/wrong", NODE_OPTIONS: "ignored", NODE_V8_COVERAGE: "ignored",
    AGY_TOKEN: "FAKE-AGY", ANTHROPIC_API_KEY: "FAKE-AGY" } });
  const result = runner.start(cwd);
  child().finish("1.6.1\n");
  assert.equal((await result).ok, true);
  const env = { HOME: "/fake", LC_ALL: "C", LANG: "C", USER: "fake", LOGNAME: "fake", TMPDIR: "/fake/tmp",
    PATH: "/install/bin:/usr/bin:/bin:/usr/sbin:/sbin" };
  assert.deepEqual(calls, [[bin, ["--version"], { cwd, env }], [bin, ["acp"], { cwd, env }]]);
  assert.deepEqual(reads, [[bin, 256], [bin, 256]]);
  child(1).finish("");
});

for (const [name, version, status] of [
  ["an older release", "1.6.0\n", 0], ["an invalid release", "1.6.1 unexpected\n", 0],
  ["a failed command", "1.6.1\n", 1], ["oversized output", "x".repeat(257), 0],
] as const) {
  it(`refuses ${name} with no ACP start`, async () => {
    const { runner, calls, child } = fixture();
    const result = runner.start(cwd);
    child().finish(version, status);
    assert.deepEqual(await result, err("version_unsupported"));
    assert.equal(calls.length, 1);
  });
}

for (const [name, next] of [["an unknown launcher", Buffer.from("#!/bin/sh\n")], ["a new native file", macho]] as const) {
  it(`refuses ${name} that replaces the file after the version start`, async () => {
    const { runner, calls, child, replace } = fixture();
    const result = runner.start(cwd);
    replace(next);
    child().finish("2.0.0\n");
    assert.deepEqual(await result, err("launcher_unverified"));
    assert.equal(calls.length, 1);
  });
}

it("accepts a slow start-time read within the two-second start budget", async () => {
  const time = "Thu Jan  1 00:00:00 2026";
  const startTime = async (_pid: number, timeoutMs = 200) => timeoutMs >= 1000 ? ok(time) : err("timeout" as const);
  const { runner, child } = fixture({ processIdentity: { startTime, gone: () => true } });
  const pending = runner.start(cwd);
  child().finish("1.6.1\n");
  const result = await pending;
  assert.ok(result.ok && result.value.identity);
  child(1).finish("");
  assert.deepEqual(await result.value.identity.startTime, ok(time));
});

it("refuses an already aborted check without a child start", async () => {
  const { runner, calls } = fixture();
  assert.deepEqual(await runner.start(cwd, AbortSignal.abort()), err("relay_shutting_down"));
  assert.deepEqual(calls, []);
});

it("stops a version command at its deadline and bounds the wait for pipes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { runner, child, signals } = fixture();
  const result = runner.checkVersion(cwd);
  t.mock.timers.tick(4999);
  assert.deepEqual(signals, []);
  t.mock.timers.tick(1);
  assert.deepEqual(signals, ["SIGTERM"]);
  t.mock.timers.tick(500);
  assert.ok(child().stdout.destroyed);
  assert.deepEqual(await result, err("start_timeout"));
});

it("closes ACP stdin and escalates the group stop once if the pipes stay open", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { runner, child, signals } = fixture({ term: true });
  const pending = runner.start(cwd);
  child().finish("1.6.1\n");
  const result = await pending;
  assert.ok(result.ok);
  const acp = child(1);
  result.value.killGroup();
  result.value.killGroup();
  assert.equal(acp.stdin.writableEnded, true);
  assert.deepEqual(signals, [0, "SIGTERM"]);
  t.mock.timers.tick(2000);
  assert.deepEqual(signals, [0, "SIGTERM", "SIGKILL"]);
  t.mock.timers.tick(500);
  assert.equal(acp.stdout.destroyed, true);
  assert.equal(acp.stderr.destroyed, true);
  assert.deepEqual(await result.value.exited, err("process_exited"));
});
