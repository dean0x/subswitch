import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import { cliInstallFolders } from "../../src/cli-binary.js";
import type { CliSpawn } from "../../src/cli-process.js";
import { devinErrorReply } from "../../src/devin-errors.js";
import { createDevinRunner, type DevinRunnerIo } from "../../src/devin-runner.js";
import { err, ok } from "../../src/result.js";
import { liveDevinRunner } from "../../src/server.js";

const folders = { cwd: "/private/job/cwd", home: "/private/job/home", configHome: "/private/job/config",
  sessions: "/private/job/sessions" };
const versionFolders = { cwd: "/private/check/cwd", home: "/private/check/home", configHome: "/private/check/config",
  sessions: "/private/check/sessions" };
const acp = { kind: "acp", modelId: "opus-4.6", folders, versionFolders } as const;
const auth = { kind: "auth-status", folders } as const;
const versionArgv = ["--version"];
const acpArgv = ["--config", "/private/job/config/devin/config.json", "--sandbox", "acp",
  "--process-model", "in-process", "--model", "opus-4.6"];
const authArgv = ["auth", "status", "--process-model", "in-process"];
const missing = Object.assign(new Error("fixture has no entry"), { code: "ENOENT" });
const untrusted = err({ code: "launcher_unverified" });
const curlPath = "/install/_versions/ver/bin/devin";
const candidate = "/lookup/devin";
const helperFor = (path: string) => `${dirname(dirname(path))}/libexec/devin-telemetry`;

const fixture = (options: {
  binary?: string; entry?: string; version?: string; env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform; header?: string; missingHelper?: boolean; hangVersion?: boolean;
  stats?: Readonly<Record<string, { uid?: number; gid?: number; mode?: number; link?: boolean }>>;
  onVersion?: () => void; installFolders?: readonly string[];
} = {}) => {
  let binary = options.binary ?? curlPath;
  let ino = 2;
  const entry = options.entry ?? candidate;
  const stat = (path: string) => {
    const helper = helperFor(binary);
    if (path === helper && options.missingHelper) throw missing;
    const isFile = path === binary || path === helper;
    const isLink = !isFile && path === entry;
    const override = options.stats?.[path];
    return { uid: 100, gid: 0, mode: 0o755, ...override, dev: 1, ino, size: 10, ctimeMs: 3, mtimeMs: 4,
      isFile: () => isFile, isDirectory: () => !isFile && !isLink && override?.link !== true,
      isSymbolicLink: () => isLink || override?.link === true };
  };
  const calls: Parameters<CliSpawn>[] = [];
  const signals: (NodeJS.Signals | 0)[] = [];
  const io: DevinRunnerIo = {
    home: "/account/home", env: { PATH: dirname(entry), ...options.env }, installFolders: options.installFolders ?? [],
    signalGroup: (_pid, signal) => { signals.push(signal); return false; },
    fs: { uid: 100, platform: options.platform ?? "darwin", lstat: stat, checkExecutable: () => {},
      readlink: (path) => path === entry ? binary : assert.fail(`Unexpected link: ${path}`),
      realpath: (path) => {
        if (options.missingHelper && path === helperFor(binary)) throw missing;
        if (path === entry || path === binary || path === helperFor(binary)) return path === entry ? binary : path;
        throw missing;
      }, readHeader: (path) => ({ bytes: Buffer.from(options.header ?? "7f454c46", "hex"), stat: stat(path) }) },
    spawn: (...args) => {
      calls.push(args);
      const [, argv] = args;
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const child = Object.assign(new EventEmitter(), { pid: 22_731, stdin: new PassThrough(), stdout, stderr });
      const isVersion = argv[0] === "--version";
      if (isVersion && options.hangVersion) {
        stdout.once("close", () => { stderr.destroy(); child.emit("close", null, "SIGTERM"); });
        return child;
      }
      setImmediate(() => {
        if (isVersion) options.onVersion?.();
        stdout.end(isVersion ? options.version ?? "devin 3000.17.27 (0a1b2c3d4e5f)\n" : "");
        stderr.end();
        child.emit("close", 0, null);
      });
      return child;
    },
  };
  return { calls, io, signals, runner: createDevinRunner(undefined, io), replace: (path: string) => { binary = path; ino++; } };
};

it("passes only the three isolated command forms and the allow-listed env", async () => {
  const { runner, calls } = fixture({ env: { HOME: "/wrong/home", XDG_CONFIG_HOME: "/wrong/config",
    DEVIN_SESSIONS_DIR: "/wrong/sessions", XDG_DATA_HOME: "/account/data", SHELL: "ignore", WINDSURF_VALUE: "ignore",
    DEVIN_VALUE: "ignore", RUST_LOG: "ignore", CHISEL_VALUE: "ignore", OTEL_VALUE: "ignore", SUBSWITCH_VALUE: "ignore",
    TOGETHER_API_KEY: "ignore", NODE_OPTIONS: "ignore", USER: "user", LOGNAME: "user", LANG: "C",
    LC_ALL: "C", TMPDIR: "/scratch", PATH: "/lookup:/wrong/path" } });
  assert.equal((await runner.start(acp)).ok, true);
  assert.equal((await runner.start(auth)).ok, true);
  const expected = (argv: readonly string[], dirs: typeof folders) => [curlPath, argv, { cwd: dirs.cwd, env: {
    USER: "user", LOGNAME: "user", LANG: "C", LC_ALL: "C", TMPDIR: "/scratch", HOME: dirs.home,
    XDG_CONFIG_HOME: dirs.configHome, DEVIN_SESSIONS_DIR: dirs.sessions, XDG_DATA_HOME: "/account/data",
    PATH: "/install/_versions/ver/bin:/usr/bin:/bin:/usr/sbin:/sbin",
  } }];
  assert.deepEqual(calls, [expected(versionArgv, versionFolders), expected(acpArgv, folders), expected(authArgv, folders)]);
});

for (const override of [undefined, "relative/data"]) {
  it(`uses the account data folder when XDG_DATA_HOME is ${override ?? "absent"}`, async () => {
    const { runner, calls } = fixture({ env: { XDG_DATA_HOME: override } });
    assert.equal((await runner.checkVersion(folders)).ok, true);
    assert.equal(calls[0]?.[2].env["XDG_DATA_HOME"], "/account/home/.local/share");
  });
}

for (const field of ["cwd", "home", "configHome", "sessions"] as const) {
  it(`refuses a relative ${field} before any child starts`, async () => {
    const { runner, calls } = fixture();
    assert.deepEqual(await runner.start({ ...acp, folders: { ...folders, [field]: "relative" } }),
      err({ code: "controls_unavailable" }));
    assert.equal(calls.length, 0);
  });
}

for (const modelId of ["--model", "x/y", "x\ny", "x".repeat(129)]) {
  it(`refuses a model ID outside the grammar (${JSON.stringify(modelId.slice(0, 12))})`, async () => {
    const { runner, calls } = fixture();
    assert.deepEqual(await runner.start({ ...acp, modelId }), err({ code: "bad_id" }));
    assert.equal(calls.length, 0);
  });
}

it("refuses an unknown command form before any child starts", async () => {
  const { runner, calls } = fixture();
  assert.deepEqual(await Reflect.apply(runner.start, runner, [{ kind: "other", folders }]), err({ code: "start_failed" }));
  assert.equal(calls.length, 0);
});

it("refuses the npm script and accepts an explicit native path", () => {
  const npm = fixture({ header: "23212f757372" });
  assert.deepEqual(npm.runner.checkLayout(), untrusted);
  assert.match(devinErrorReply({ code: "launcher_unverified" }).text, /curl or Homebrew/);
  const { io } = fixture();
  assert.deepEqual(createDevinRunner(curlPath, io).checkLayout(), ok({ binaryPath: curlPath, layout: "curl" }));
});

for (const [name, options] of [
  ["absent", { missingHelper: true }],
  ["writable", { stats: { [helperFor(curlPath)]: { mode: 0o775 } } }],
  ["foreign-owned", { stats: { [helperFor(curlPath)]: { uid: 101 } } }],
] as const) {
  it(`starts no child when the bundled helper is ${name}`, async () => {
    const { runner, calls } = fixture(options);
    assert.deepEqual(await runner.start(acp), untrusted);
    assert.equal(calls.length, 0);
  });
}

for (const version of ["3000.17.27", "3000.17.28", "3000.18.0", "3001.0.0",
  "devin 3000.17.27\n", "devin 3000.18.2 (0a1b2c3d4e5f)\n"]) {
  it(`starts ACP with release ${version.trim()}`, async () => {
    const { runner, calls } = fixture({ version });
    assert.equal((await runner.start(acp)).ok, true);
    assert.deepEqual(calls.map(([, argv]) => argv), [versionArgv, acpArgv]);
  });
}

for (const [name, version] of [
  ["below the floor", "3000.17.26"], ["not a release number", "unknown version"],
  ["a pre-release", "3000.17.27-beta"], ["with extra output", "3000.17.27\nextra"],
  ["below the floor with a commit id", "devin 3000.17.9 (0a1b2c3d4e5f)\n"],
  ["followed by other text in brackets", "devin 3000.17.27 (nightly build)\n"],
  ["followed by a commit id and more output", "devin 3000.17.27 (0a1b2c3d4e5f) dirty\n"],
] as const) {
  it(`does not start ACP when the version is ${name}`, async () => {
    const { runner, calls } = fixture({ version, env: { DEVIN_MIN_VERSION: "0.0.0" } });
    const result = await runner.start(acp);
    assert.deepEqual(result, err({ code: "version_unsupported", layout: "curl" }));
    assert.deepEqual(calls.map(([, argv]) => argv), [versionArgv]);
  });
}

for (const size of [4096, 4097]) {
  it(`stops the version child for excess output only above 4 KiB (${size} bytes)`, async () => {
    const { runner, calls, signals } = fixture({ version: "x".repeat(size) });
    assert.deepEqual(await runner.start(acp), err({ code: "version_unsupported", layout: "curl" }));
    assert.equal(signals.includes("SIGTERM"), size > 4096);
    assert.deepEqual(calls.map(([, argv]) => argv), [versionArgv]);
  });
}

it("stops an unanswered version command at five seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { runner, signals, calls } = fixture({ hangVersion: true });
  const result = runner.start(acp);
  t.mock.timers.tick(4_999);
  assert.deepEqual(signals, []);
  t.mock.timers.tick(1);
  assert.deepEqual(signals, ["SIGTERM"]);
  t.mock.timers.tick(500);
  assert.deepEqual(await result, err({ code: "version_unsupported", layout: "curl" }));
  assert.deepEqual(calls.map(([, argv]) => argv), [versionArgv]);
});

it("starts no child after the caller aborts", async () => {
  const { runner, calls } = fixture();
  assert.deepEqual(await runner.start(acp, AbortSignal.abort()), err({ code: "relay_shutting_down" }));
  assert.deepEqual(calls, []);
});

for (const path of [curlPath, "/install/_versions/updated/bin/devin"]) {
  it(`checks the version again after ${path === curlPath ? "file replacement" : "a real path change"}`, async () => {
    const { runner, calls, replace } = fixture();
    assert.equal((await runner.start(acp)).ok, true);
    replace(path);
    assert.equal((await runner.start(acp)).ok, true);
    assert.deepEqual(calls.map(([file, argv]) => [file, argv]),
      [[curlPath, versionArgv], [curlPath, acpArgv], [path, versionArgv], [path, acpArgv]]);
  });

  it(`refuses to start when ${path === curlPath ? "the file" : "the path"} changes during the version check`, async () => {
    const { runner, calls, replace } = fixture({ onVersion: () => replace(path) });
    assert.deepEqual(await runner.start(acp), untrusted);
    assert.deepEqual(calls.map(([, argv]) => argv), [versionArgv]);
  });
}

it("starts only the checked Homebrew path, even with a shared-write bin folder", async () => {
  for (const prefix of ["/opt/homebrew", "/usr/local"]) {
    const binary = `${prefix}/Caskroom/devin-cli/ver/bin/devin`;
    const { runner, calls } = fixture({ binary, entry: `${prefix}/bin/devin`, stats: {
      [`${prefix}/Caskroom`]: { uid: 0, gid: 80, mode: 0o775 }, [`${prefix}/bin`]: { gid: 80, mode: 0o775 },
    } });
    assert.deepEqual(runner.checkLayout(), ok({ binaryPath: binary, layout: "homebrew" }));
    assert.equal((await runner.start(acp)).ok, true);
    assert.deepEqual(calls.map(([file]) => file), [binary, binary]);
  }
});

it("identifies the Homebrew layout when its CLI is too old", async () => {
  const { runner } = fixture({ binary: "/opt/homebrew/Caskroom/devin-cli/ver/bin/devin", version: "3000.17.26",
    stats: { "/opt/homebrew/Caskroom": { gid: 80, mode: 0o775 } } });
  assert.deepEqual(await runner.checkVersion(folders), err({ code: "version_unsupported", layout: "homebrew" }));
});

for (const [platform, prefix, pkg] of [
  ["linux", "/opt/homebrew", "devin-cli"], ["darwin", "/opt/other", "devin-cli"],
  ["darwin", "/opt/homebrew", "devin-cli-sibling"],
] as const) {
  it(`refuses the Caskroom path on ${platform} under ${prefix}/${pkg}`, () => {
    const caskroom = `${prefix}/Caskroom`;
    const { runner } = fixture({ platform, binary: `${caskroom}/${pkg}/ver/bin/devin`,
      stats: { [caskroom]: { gid: 80, mode: 0o775 } } });
    assert.deepEqual(runner.checkLayout(), untrusted);
  });
}

it("supplies the platform and link methods at the live CLI file boundary", () => {
  const source = readFileSync(new URL("../../src/server.ts", import.meta.url), "utf8");
  const adapter = /const liveCliBinaryFs = \(\) => \(\{([\s\S]*?)\} satisfies LinkedBinaryTrustFs\);/.exec(source)?.[1] ?? "";
  assert.match(adapter, /platform: process\.platform/);
  assert.match(adapter, /readlink: readlinkSync/);
  assert.match(adapter, /lstat:.*lstatSync/);
  assert.match(adapter, /privateGroup: livePrivateGroup\(process\.getuid\?\.\(\)\)/);
  assert.match(source, /!isTrustedBinaryFile\(stat, fs\.uid, fs\)\) return \{ bytes: Buffer\.alloc\(0\), stat \};/);
});

const installFolders = cliInstallFolders("/account/home");
// The curl installer puts a link in ~/.local/bin. Homebrew puts a link in <prefix>/bin to the Caskroom.
const curlInstall = { entry: "/account/home/.local/bin/devin",
  binary: "/account/home/.local/share/devin/cli/_versions/current/bin/devin", layout: "curl", stats: {} } as const;
const brewInstall = (prefix: string) => ({ entry: `${prefix}/bin/devin`,
  binary: `${prefix}/Caskroom/devin-cli/ver/bin/devin`, layout: "homebrew", stats: {
    [`${prefix}/Caskroom`]: { uid: 0, gid: 80, mode: 0o775 }, [`${prefix}/bin`]: { gid: 80, mode: 0o775 },
  } } as const);

for (const { layout, ...install } of [curlInstall, brewInstall("/opt/homebrew"), brewInstall("/usr/local")]) {
  const found = { ...install, installFolders, env: { PATH: "" } };
  it(`finds the ${layout} install at ${install.entry} when PATH does not have it`, async () => {
    const { runner, calls } = fixture(found);
    assert.deepEqual(runner.checkLayout(), ok({ binaryPath: install.binary, layout }));
    assert.equal((await runner.start(acp)).ok, true);
    const path = `${dirname(install.binary)}:/usr/bin:/bin:/usr/sbin:/sbin`;
    assert.deepEqual(calls.map(([file, , options]) => [file, options.env["PATH"]]),
      [[install.binary, path], [install.binary, path]]);
  });

  it(`refuses an untrusted ${layout} install at ${install.entry}, and does not report it as missing`, () => {
    const { runner } = fixture({ ...found, stats: { ...install.stats, [install.binary]: { mode: 0o775 } } });
    assert.deepEqual(runner.checkLayout(), untrusted);
  });
}

it("reports the program as missing when there is no install folder to search", () => {
  const { runner } = fixture({ ...curlInstall, env: { PATH: "" } });
  assert.deepEqual(runner.checkLayout(), err({ code: "binary_missing" }));
});

it("finds a curl install in ~/.local/bin through the live wiring", async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "devin-folders-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const versions = join(home, ".local", "share", "devin", "cli", "_versions");
  const release = join(versions, "3000.18.2");
  for (const folder of [join(release, "bin"), join(release, "libexec"), join(home, ".local", "bin")]) {
    await mkdir(folder, { recursive: true, mode: 0o700 });
  }
  for (const program of [join(release, "bin", "devin"), join(release, "libexec", "devin-telemetry")]) {
    await writeFile(program, Buffer.from("7f454c46", "hex"), { mode: 0o700 });
  }
  await symlink("3000.18.2", join(versions, "current"));
  await symlink(join(versions, "current", "bin", "devin"), join(home, ".local", "bin", "devin"));
  assert.deepEqual(liveDevinRunner(undefined, { home, env: { PATH: "" } }).checkLayout(),
    ok({ binaryPath: join(release, "bin", "devin"), layout: "curl" }));
});
