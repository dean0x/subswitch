import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { livePrivateGroup } from "../../src/binary-trust.js";
import type { CliSpawn } from "../../src/cli-process.js";
import { createGrokRunner, type GrokRunner, type GrokRunnerIo } from "../../src/grok-runner.js";
import type { GrokWorkspace } from "../../src/grok-workspace.js";
import { cleanUp } from "./clean-up.js";
import { writeFakeGrok, type GrokFakeOptions } from "./grok-fake-acp.js";
import { createWorkspace, grokWorkspaces } from "./grok-workspaces.js";

const CHILD_LIMIT_MS = 15_000;
const liveFs: GrokRunnerIo["fs"] = {
  realpath: realpathSync.native, lstat: path => lstatSync(path), readlink: path => readlinkSync(path),
  checkExecutable: path => accessSync(path, constants.X_OK), uid: process.getuid?.(), platform: process.platform,
  privateGroup: livePrivateGroup(process.getuid?.()),
};
const signalGroup: GrokRunnerIo["signalGroup"] = (pid, signal) => {
  try { process.kill(-pid, signal); return true; }
  catch { return false; }
};

type Call = Parameters<CliSpawn>;
interface Watch {
  /** Runs after the spawn of the version check. */
  onVersion?: (child: ChildProcessWithoutNullStreams) => void;
  /** Gives the text of a hook command that runs in place of the written one. */
  hook?: (command: string) => string;
  onProgram?: () => void;
}

/** A home folder, a PATH folder and a runner that can start only the programs in them, and `/bin/sh`. */
export const setupRunner = async (t: TestContext, { env = {}, binaryPath }:
  { readonly env?: NodeJS.ProcessEnv; readonly binaryPath?: (root: string) => string } = {}) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "grok-runner-")));
  cleanUp(t, () => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin"), home = join(root, "home");
  const local = join(home, ".local", "bin"), own = join(home, ".grok", "bin");
  for (const folder of [bin, local, own]) await mkdir(folder, { recursive: true, mode: 0o700 });
  const calls: Call[] = [], events: string[] = [], stdin: string[] = [], watch: Watch = {};
  const spawnChild: CliSpawn = (path, args, options) => {
    assert.ok(path === "/bin/sh" || path.startsWith(`${root}/`), `A test must not start ${path}`);
    calls.push([path, args, options]);
    const kind = path === "/bin/sh" ? "hook" : args[0] === "--version" ? "version" : "program";
    if (kind === "program") watch.onProgram?.();
    const argv = kind === "hook" ? ["-c", watch.hook?.(args[1] ?? "") ?? args[1] ?? ""] : args;
    const child = spawn(path, argv, { cwd: options.cwd, env: { ...options.env, NODE_V8_COVERAGE: undefined },
      detached: true, stdio: "pipe", timeout: CHILD_LIMIT_MS, killSignal: "SIGKILL" });
    events.push(`spawn:${kind}`);
    child.once("close", () => events.push(`close:${kind}`));
    cleanUp(t, () => { if (child.pid !== undefined) signalGroup(child.pid, "SIGKILL"); });
    if (kind === "hook") {
      const end = child.stdin.end.bind(child.stdin) as (data?: string) => typeof child.stdin;
      child.stdin.end = ((data?: string) => { if (data !== undefined) stdin.push(data); return end(data); }) as typeof child.stdin.end;
    }
    if (kind === "version") watch.onVersion?.(child);
    return child;
  };
  // Stand-ins for the two Homebrew folders. A test never looks in the folders of this machine.
  const opt = join(root, "opt-bin"), usr = join(root, "usr-bin");
  for (const folder of [opt, usr]) await mkdir(folder, { mode: 0o700 });
  const io: GrokRunnerIo = { env: { PATH: bin, HOME: home, ...env }, home, installFolders: [local, own, opt, usr],
    fs: liveFs, spawn: spawnChild, signalGroup };
  const runner = createGrokRunner(binaryPath?.(root), io);
  const programs = (): number => events.filter(event => event === "spawn:program").length;
  return { root, bin, home, local, own, opt, usr, io, runner, calls, events, stdin, watch, programs };
};

/** The same, with a fake program on the PATH and a real guard with its real hook files. */
export const readyRunner = async (t: TestContext, fake: GrokFakeOptions = {}, options: Parameters<typeof setupRunner>[1] = {}) => {
  const base = await setupRunner(t, options);
  const program = await writeFakeGrok(base.bin, fake);
  const served = await grokWorkspaces(t);
  const workspace = await createWorkspace(served.workspaces);
  return { ...base, ...served, program, workspace };
};

export const startAndStop = async (runner: GrokRunner, workspace: GrokWorkspace): Promise<void> => {
  const started = await runner.start(workspace);
  assert.ok(started.ok, `The program must start: ${JSON.stringify(started)}`);
  started.value.killGroup();
  await started.value.exited;
};
