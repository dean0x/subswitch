import assert from "node:assert/strict";
import { realpathSync, utimesSync, writeFileSync } from "node:fs";
import { chmod, mkdir, symlink, unlink } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { it, type TestContext } from "node:test";
import { GROK_VERSION_TIMEOUT_MS } from "../../src/grok-contract.js";
import { createGrokRunner, type GrokRunnerIo } from "../../src/grok-runner.js";
import { err, ok } from "../../src/result.js";
import { liveGrokRunner } from "../../src/server.js";
import { writeFakeGrok } from "../helpers/grok-fake-acp.js";
import { readyRunner as ready, setupRunner as setup, startAndStop as stop } from "../helpers/grok-runner-fixture.js";
import { createWorkspace, grokWorkspaces } from "../helpers/grok-workspaces.js";

for (const [name, version, error] of [
  ["2.0.24", "grok 2.0.24 (abc)\n", "version_unsupported"],
  ["1.9.0", "grok 1.9.0\n", "version_unsupported"],
  ["3.0.0", "grok 3.0.0\n", "version_untested"],
  ["a year form", "2026.12.10-abc1234\n", "version_unsupported"],
  ["a second line", "grok 2.0.25\nmore\n", "version_unsupported"],
  ["text before the name", "note: grok 2.0.25\n", "version_unsupported"],
  ["too much output", `grok 2.0.25 ${"a".repeat(5_000)}\n`, "version_unsupported"],
] as const) {
  it(`does not start a program that says ${name}`, async (t) => {
    const { runner, workspace, programs } = await ready(t, { version });

    assert.deepEqual(await runner.checkVersion(workspace), err(error));
    assert.deepEqual(await runner.start(workspace), err(error));

    assert.equal(programs(), 0);
  });
}

it("accepts 2.0.25 and a later release of major 2", async (t) => {
  for (const version of ["2.0.25", "2.1.0", "2.0.100"]) {
    const { runner, workspace, program } = await ready(t, { version: `grok ${version} (abc)\n` });

    assert.deepEqual(await runner.checkVersion(workspace), ok({ binaryPath: program.path, version }));
  }
});

it("a version check that fails or does not end stops the start", async (t) => {
  const failed = await ready(t, { versionExit: 1 });
  assert.deepEqual(await failed.runner.start(failed.workspace), err("version_unsupported"));

  const hung = await ready(t, { versionHangs: true });
  const waiting = new Promise<void>((resolve, reject) => {
    hung.watch.onVersion = child => {
      child.stderr.once("data", (data: Buffer) => {
        if (data.toString() === "waiting for version\n") resolve();
        else reject(new Error("The version check did not signal that it waits"));
      });
      child.once("close", () => reject(new Error("The version check ended before it signaled")));
    };
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = hung.runner.start(hung.workspace);
  await Promise.race([waiting, started.then(() => assert.fail("The version check must wait"))]);
  t.mock.timers.tick(GROK_VERSION_TIMEOUT_MS);

  assert.deepEqual(await started, err("start_timeout"));
  assert.equal(failed.programs() + hung.programs(), 0);
});

it("a program that changes between the checks and the start does not start, and the next start checks again", async (t) => {
  const { runner, workspaces, workspace, program, watch, programs } = await ready(t);
  watch.onVersion = () => { utimesSync(program.path, new Date(), new Date(Date.now() + 60_000)); };

  assert.deepEqual(await runner.start(workspace), err("program_changed"));
  assert.equal(programs(), 0);

  delete watch.onVersion;
  await stop(runner, await createWorkspace(workspaces));
});

it("a program that appears earlier on the PATH during the checks stops the start", async (t) => {
  const base = await setup(t);
  const early = join(base.root, "early");
  await mkdir(early, { mode: 0o700 });
  await writeFakeGrok(base.bin);
  const { workspaces } = await grokWorkspaces(t);
  const runner = createGrokRunner(undefined, { ...base.io, env: { PATH: `${early}:${base.bin}`, HOME: base.home } });
  base.watch.onVersion = () => { writeFileSync(join(early, "grok"), "#!/bin/sh\n", { mode: 0o700 }); };

  assert.deepEqual(await runner.start(await createWorkspace(workspaces)), err("program_changed"));

  assert.equal(base.programs(), 0);
});

const found = async (t: TestContext, folder: (base: Awaited<ReturnType<typeof setup>>) => string) => {
  const base = await setup(t);
  await mkdir(folder(base), { recursive: true, mode: 0o700 });
  return { ...base, program: await writeFakeGrok(folder(base)) };
};
const repository = async (folder: string): Promise<void> => { await mkdir(join(folder, ".git")); };

for (const [name, at] of [["the PATH folder", "bin"], ["a folder above it", "root"]] as const) {
  it(`refuses a PATH program with a repository in ${name}`, async (t) => {
    const base = await found(t, ({ bin }) => bin);
    await repository(base[at]);

    assert.deepEqual(base.runner.checkLayout(), err("launcher_unverified"));
    const { workspaces } = await grokWorkspaces(t);
    assert.deepEqual(await base.runner.start(await createWorkspace(workspaces)), err("launcher_unverified"));
    assert.equal(base.calls.length, 0);
  });
}

it("refuses a PATH link to a program in a repository", async (t) => {
  const base = await found(t, ({ root }) => join(root, "project"));
  await repository(dirname(base.program.path));
  await symlink(base.program.path, join(base.bin, "grok"));

  assert.deepEqual(base.runner.checkLayout(), err("launcher_unverified"));
});

for (const at of ["local", "own"] as const) {
  it(`accepts a program in the ${at} install folder of a home folder that is a repository`, async (t) => {
    const base = await found(t, folders => folders[at]);
    await repository(base.home);

    assert.deepEqual(base.runner.checkLayout(), ok({ binaryPath: base.program.path }));
    const onPath = createGrokRunner(undefined, { ...base.io, env: { PATH: base[at] } });
    assert.deepEqual(onPath.checkLayout(), ok({ binaryPath: base.program.path }));
  });
}

it("accepts a set path in a repository", async (t) => {
  const base = await found(t, ({ bin }) => bin);
  await repository(base.bin);

  assert.deepEqual(createGrokRunner(base.program.path, base.io).checkLayout(), ok({ binaryPath: base.program.path }));
});

it("looks in the PATH, then in each install folder in order, and passes over a refused program", async (t) => {
  const base = await setup(t);
  const planted: string[] = [];
  for (const folder of [base.bin, base.local, base.own, base.opt, base.usr]) planted.push((await writeFakeGrok(folder)).path);

  for (const path of planted) {
    assert.deepEqual(base.runner.checkLayout(), ok({ binaryPath: path }));
    await chmod(path, 0o722);
  }
  assert.deepEqual(base.runner.checkLayout(), err("launcher_unverified"));
  for (const path of planted) await unlink(path);
  assert.deepEqual(base.runner.checkLayout(), err("binary_missing"));
});

it("the live runner looks in the PATH, then in the two folders of the home folder, then in the two Homebrew folders", (t) => {
  const asked: string[] = [];
  // No candidate exists, so the lookup asks for each one and reaches no program of this machine.
  t.mock.method(realpathSync, "native", (path: string) => {
    asked.push(path);
    throw Object.assign(new Error("no file"), { code: "ENOENT" });
  });

  const checked = liveGrokRunner(undefined, { home: "/account/home", env: { PATH: "/on/path" } }).checkLayout();

  assert.deepEqual(checked, err("binary_missing"));
  assert.deepEqual(asked, ["/on/path", "/account/home/.local/bin", "/account/home/.grok/bin", "/opt/homebrew/bin",
    "/usr/local/bin"].map(folder => `${folder}/grok`));
});

it("a program with another version in a later install folder does not hide an earlier one, and alone it does not start", async (t) => {
  const base = await setup(t, { env: { PATH: "" } });
  await writeFakeGrok(base.opt, { version: "grok 1.0.4\n" });
  const served = await grokWorkspaces(t);
  const workspace = await createWorkspace(served.workspaces);

  assert.deepEqual(await base.runner.start(workspace), err("version_unsupported"));
  assert.equal(base.programs(), 0);

  const program = await writeFakeGrok(base.own);
  assert.deepEqual(await base.runner.checkVersion(workspace), ok({ binaryPath: program.path, version: "2.0.25" }));
});

it("refuses a shared install folder link to a program in a repository", async (t) => {
  const base = await setup(t, { env: { PATH: "" } });
  const project = join(base.root, "project");
  await mkdir(project, { mode: 0o700 });
  await repository(project);
  await symlink((await writeFakeGrok(project)).path, join(base.opt, "grok"));

  assert.deepEqual(base.runner.checkLayout(), err("launcher_unverified"));
});

for (const [name, spoil] of [
  ["a program that others can write", ({ program }) => chmod(program.path, 0o702)],
  ["a folder that others can write", ({ bin }) => chmod(bin, 0o777)],
] as readonly (readonly [string, (base: Awaited<ReturnType<typeof found>>) => Promise<void>])[]) {
  it(`refuses ${name}, also with a set path`, async (t) => {
    const base = await found(t, ({ bin }) => bin);
    await spoil(base);

    assert.deepEqual(base.runner.checkLayout(), err("launcher_unverified"));
    assert.deepEqual(createGrokRunner(base.program.path, base.io).checkLayout(), err("launcher_unverified"));
  });
}

it("refuses a link through a folder that others can write, a link to nothing and a relative set path", async (t) => {
  const base = await found(t, ({ root }) => join(root, "install"));
  const open = join(base.root, "open");
  await mkdir(open);
  await chmod(open, 0o777);
  await symlink(base.program.path, join(open, "grok"));
  await symlink(join(open, "grok"), join(base.bin, "grok"));

  assert.deepEqual(base.runner.checkLayout(), err("launcher_unverified"));
  assert.deepEqual(createGrokRunner("bin/grok", base.io).checkLayout(), err("launcher_unverified"));
  await unlink(base.program.path);
  assert.deepEqual(base.runner.checkLayout(), err("binary_missing"));
});

/**
 * Program files and the links to them, with the owners and modes of a real Homebrew installation on macOS.
 * No other file exists.
 */
const macFiles = (links: Readonly<Record<string, string>>): GrokRunnerIo["fs"] & { readonly stat: GrokRunnerIo["fs"]["lstat"] } => {
  const shared = new Set(["/opt/homebrew", "/usr/local"].flatMap(prefix => ["bin", "Caskroom", "Cellar"]
    .map(folder => `${prefix}/${folder}`)));
  const programs = new Set(Object.values(links));
  const stat = (path: string) => ({
    uid: 100, gid: shared.has(path) ? 80 : 0, mode: shared.has(path) ? 0o775 : 0o755,
    dev: 1, ino: 2, size: 10, ctimeMs: 3, mtimeMs: 4, isFile: () => programs.has(path),
    isDirectory: () => !programs.has(path) && !(path in links), isSymbolicLink: () => path in links,
  });
  return {
    uid: 100, platform: "darwin", stat, lstat: stat, checkExecutable: () => {},
    realpath: path => {
      const real = links[path] ?? (programs.has(path) ? path : undefined);
      if (real === undefined) throw Object.assign(new Error("no file"), { code: "ENOENT" });
      return real;
    },
    readlink: path => relative(dirname(path), links[path] ?? path),
  };
};
/** The layout of the Homebrew cask. */
const homebrew = (prefix: string, cask: string) => {
  const real = `${prefix}/Caskroom/${cask}/2.0.25/agent-host-2.0.25-macos-aarch64`;
  return { fs: macFiles({ [`${prefix}/bin/grok`]: real }), real, env: { PATH: `${prefix}/bin` } };
};
/** A scan that finds a repository around each folder, as it does in the Homebrew folder. */
const inRepository = () => err("state_in_repository");

it("accepts the Homebrew cask, in a Homebrew folder that is a repository", async (t) => {
  const { io } = await setup(t);
  for (const prefix of ["/opt/homebrew", "/usr/local"]) {
    const { fs, real, env } = homebrew(prefix, "grok-build");

    assert.deepEqual(createGrokRunner(undefined, { ...io, fs, env, checkFolder: inRepository }).checkLayout(),
      ok({ binaryPath: real }), prefix);
  }
});

it("refuses another cask, and a repository around a PATH folder outside Homebrew", async (t) => {
  const { io } = await setup(t);
  const other = homebrew("/opt/homebrew", "other-cask"), outside = homebrew("/opt/elsewhere", "grok-build");

  const strict = { ...io, env: outside.env, fs: outside.fs };

  assert.deepEqual(createGrokRunner(undefined, { ...io, fs: other.fs, env: other.env }).checkLayout(), err("launcher_unverified"));
  assert.deepEqual(createGrokRunner(undefined, strict).checkLayout(), ok({ binaryPath: outside.real }));
  assert.deepEqual(createGrokRunner(undefined, { ...strict, checkFolder: inRepository }).checkLayout(), err("launcher_unverified"));
});

const HOMEBREW_FOLDERS = ["/opt/homebrew/bin", "/usr/local/bin"];

it("finds the Homebrew cask with no PATH, as the login service has it", async (t) => {
  const { io } = await setup(t);
  for (const prefix of ["/opt/homebrew", "/usr/local"]) {
    const { fs, real } = homebrew(prefix, "grok-build");
    const runner = createGrokRunner(undefined, { ...io, fs, env: {}, installFolders: HOMEBREW_FOLDERS, checkFolder: inRepository });

    assert.deepEqual(runner.checkLayout(), ok({ binaryPath: real }), prefix);
  }
});

it("passes over the Homebrew formula grok to the cask in a later folder, and refuses the formula alone", async (t) => {
  const { io } = await setup(t);
  const formula = { "/opt/homebrew/bin/grok": "/opt/homebrew/Cellar/grok/1.0.4/bin/grok" };
  const cask = "/usr/local/Caskroom/grok-build/2.0.25/agent-host-2.0.25-macos-aarch64";
  const runnerOf = (links: Readonly<Record<string, string>>) =>
    createGrokRunner(undefined, { ...io, fs: macFiles(links), env: {}, installFolders: HOMEBREW_FOLDERS });

  assert.deepEqual(runnerOf({ ...formula, "/usr/local/bin/grok": cask }).checkLayout(), ok({ binaryPath: cask }));
  assert.deepEqual(runnerOf(formula).checkLayout(), err("launcher_unverified"));
});
