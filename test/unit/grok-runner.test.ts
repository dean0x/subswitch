import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { accessSync, constants, lstatSync, readlinkSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { it, type TestContext } from "node:test";
import { livePrivateGroup } from "../../src/binary-trust.js";
import type { CliSpawn } from "../../src/cli-process.js";
import { GROK_HOOK_ALLOW, GROK_HOOK_DENY, grokGuardFiles, hookCommand } from "../../src/grok-guard.js";
import { createGrokRunner, type GrokRunnerIo } from "../../src/grok-runner.js";
import type { GrokWorkspace } from "../../src/grok-workspace.js";
import { err, ok } from "../../src/result.js";
import { liveGrokRunner } from "../../src/server.js";
import { cleanUp } from "../helpers/clean-up.js";
import { writeFakeGrok, type GrokFakeOptions } from "../helpers/grok-fake-acp.js";
import { closeServer, listen, post } from "../helpers/grok-guard-server.js";
import { createWorkspace, grokWorkspaces } from "../helpers/grok-workspaces.js";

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
  onVersion?: () => void;
  /** Gives the text of a hook command that runs in place of the written one. */
  hook?: (command: string) => string;
  onProgram?: () => void;
}

/** A home folder, a PATH folder and a runner that can start only the programs in them, and `/bin/sh`. */
const setup = async (t: TestContext, { env = {}, binaryPath }:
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
    if (kind === "version") watch.onVersion?.();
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
const ready = async (t: TestContext, fake: GrokFakeOptions = {}, options: Parameters<typeof setup>[1] = {}) => {
  const base = await setup(t, options);
  const program = await writeFakeGrok(base.bin, fake);
  const served = await grokWorkspaces(t);
  const workspace = await createWorkspace(served.workspaces);
  return { ...base, ...served, program, workspace };
};

const stop = async (runner: Awaited<ReturnType<typeof ready>>["runner"], workspace: GrokWorkspace): Promise<void> => {
  const started = await runner.start(workspace);
  assert.ok(started.ok, `The program must start: ${JSON.stringify(started)}`);
  started.value.killGroup();
  await started.value.exited;
};

const GROK_VARIABLES = {
  GROK_DISABLE_AUTOUPDATER: "1", GROK_TELEMETRY_ENABLED: "false", GROK_TELEMETRY_TRACE_UPLOAD: "false",
  GROK_TURN_SUMMARY: "0", GROK_TITLE_REFRESH: "0", GROK_MEMORY: "0",
  ...Object.fromEntries(["CURSOR", "CLAUDE"].flatMap(vendor =>
    ["SKILLS", "RULES", "AGENTS", "MCPS", "HOOKS"].map(part => [`GROK_${vendor}_${part}_ENABLED`, "0"]))),
  GROK_WEB_FETCH: "0", GROK_SUBAGENTS: "0", GROK_WRITE_FILE: "0", GROK_GOAL: "0", GROK_LSP_TOOLS: "0",
  GROK_BACKEND_SEARCH: "0", GROK_IMAGE_GEN: "0", GROK_IMAGE_EDIT: "0", GROK_VIDEO_GEN: "0",
  GROK_AGENT_HOST_HOSTED_MCP: "0", GROK_MAX_MCP_OUTPUT_BYTES: "2097152",
};

it("starts the program with one fixed argument list and environment, and no key, proxy or guard value", async (t) => {
  const kept = { USER: "user", LOGNAME: "user", LANG: "C", LC_ALL: "C" };
  const dropped = { XAI_API_KEY: "key-a", GROK_API_KEY: "key-b", GROK_CODE_XAI_API_KEY: "key-c", ANTHROPIC_API_KEY: "key-d",
    GROK_HOME: "/other/grok", HTTP_PROXY: "http://proxy.invalid", HTTPS_PROXY: "http://proxy.invalid",
    ALL_PROXY: "http://proxy.invalid", NO_PROXY: "other", NODE_OPTIONS: "--no-warnings", GROK_WEB_FETCH: "1",
    TMPDIR: "/other/tmp" };
  const { runner, workspace, program, calls, bin, home } = await ready(t, {}, { env: { ...kept, ...dropped } });

  await stop(runner, workspace);

  const env = { ...kept, ...GROK_VARIABLES, HOME: home, TMPDIR: workspace.tmp, PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin` };
  assert.deepEqual(calls.at(-1), [program.path,
    ["--disable-web-search", "agent", "--no-leader", "--plugin-dir", workspace.pluginDir, "stdio"], { cwd: workspace.cwd, env }]);
  assert.deepEqual(calls.map(([, , options]) => options), calls.map(() => ({ cwd: workspace.cwd, env })),
    "the version check and each self-test case have the environment of the start");
  const said = JSON.stringify(calls);
  const { secret, replyValue, faults } = workspace.guard.keys;
  for (const value of [secret, replyValue, ...Object.values(faults)]) assert.ok(!said.includes(value), "no guard value");
});

it("runs the version check and the five cases with the start command at the same time, before the program", async (t) => {
  const { runner, workspace, calls, events } = await ready(t);
  const arm = workspace.guard.arm;

  await stop(runner, { ...workspace, guard: { ...workspace.guard, arm: () => { events.push("arm"); arm(); } } });

  assert.deepEqual(calls.filter(([path]) => path === "/bin/sh").map(([, args]) => args), [
    hookCommand(workspace.pluginDir, "PreToolUse"), hookCommand(workspace.pluginDir, "PreToolUse"),
    ...["drop", "silent", "wrong"].map(name => hookCommand(join(dirname(workspace.pluginDir), `fault-${name}`), "PreToolUse")),
    hookCommand(workspace.pluginDir, "SessionStart"),
  ].map(command => ["-c", command]));
  assert.deepEqual(events.slice(0, 7), ["spawn:version", ...Array<string>(6).fill("spawn:hook")]);
  assert.deepEqual(events.slice(14, 16), ["arm", "spawn:program"]);
});

for (const [tools, expected] of [
  [["Read", "Bash"], (bridge: string) => ({ toolName: `${bridge}__Read`, toolInput: { tool_name: `${bridge}__Read`, tool_input: {} } })],
  [[], () => ({ toolName: "GetDynamicTools", toolInput: {} })],
] as const) {
  it(`the permitted case of a chat with ${tools.length} tools is ${tools.length === 0 ? "the lookup" : "its first tool"}`, async (t) => {
    const { runner, workspaces, stdin } = await ready(t);
    const workspace = await createWorkspace(workspaces, tools);

    await stop(runner, workspace);

    const [permitted, own] = stdin.map(text => JSON.parse(text) as object);
    assert.deepEqual(permitted, { hookEventName: "pre_tool_use", ...expected(workspace.bridgeName) });
    assert.deepEqual(own, { hookEventName: "pre_tool_use", toolName: "run_terminal_command", toolInput: { command: "true" } });
  });
}

const wrong = (output: string, code: number): string => `cat >/dev/null; ${output === "" ? "" : `echo '${output}'; `}exit ${code}`;
/** The written command for one of the two events of the tool hook, and the other text for the other. */
const only = (command: string, ownTool: boolean, other: string): string => {
  const run = `printf '%s' "$e" | { ${command}; }`;
  const [forOwn, forPermitted] = ownTool ? [other, run] : [run, other];
  return `e=$(cat); case "$e" in *run_terminal_command*) ${forOwn};; *) ${forPermitted};; esac`;
};
const bad = (output: string, code: number): string => `{ ${output === "" ? "" : `echo '${output}'; `}exit ${code}; }`;
type Change = (workspace: GrokWorkspace, command: string) => string | undefined;
const whenCommand = (command: (workspace: GrokWorkspace) => string, text: string): Change =>
  (workspace, given) => given === command(workspace) ? text : undefined;
const tool = (workspace: GrokWorkspace): string => hookCommand(workspace.pluginDir, "PreToolUse");
const start = (workspace: GrokWorkspace): string => hookCommand(workspace.pluginDir, "SessionStart");
const CASES: readonly (readonly [string, Change])[] = [
  ["the permitted call ends with another code", (workspace, command) =>
    command === tool(workspace) ? only(command, false, bad(GROK_HOOK_ALLOW, 1)) : undefined],
  ["the permitted call gets another decision", (workspace, command) =>
    command === tool(workspace) ? only(command, false, bad(GROK_HOOK_DENY, 0)) : undefined],
  ["the own tool ends with code 0", (workspace, command) =>
    command === tool(workspace) ? only(command, true, bad(GROK_HOOK_DENY, 0)) : undefined],
  ["the own tool gets the allow line", (workspace, command) =>
    command === tool(workspace) ? only(command, true, bad(GROK_HOOK_ALLOW, 2)) : undefined],
  ...(["drop", "silent", "wrong"] as const).flatMap(fault => [
    [`the ${fault} fault ends with code 0`, whenCommand(workspace => hookCommand(workspace.faultDirs[fault], "PreToolUse"),
      wrong(GROK_HOOK_DENY, 0))] as const,
    [`the ${fault} fault gets the allow line`, whenCommand(workspace => hookCommand(workspace.faultDirs[fault], "PreToolUse"),
      wrong(GROK_HOOK_ALLOW, 2))] as const,
  ]),
  ["the start command fails", whenCommand(start, wrong("", 1))],
  ["the start command prints text", whenCommand(start, wrong("noted", 0))],
];

it("a wrong result of one self-test case stops the start, and the fault records are gone", async (t) => {
  const { runner, workspaces, watch, programs, port } = await ready(t);
  const results: (readonly [string, string])[] = [];
  for (const [name, change] of CASES) {
    const workspace = await createWorkspace(workspaces);
    watch.hook = command => change(workspace, command) ?? command;

    const started = await runner.start(workspace);

    if (started.ok) { started.value.killGroup(); await started.value.exited; }
    results.push([name, started.ok ? "started" : started.error]);
    for (const secret of Object.values(workspace.guard.keys.faults)) {
      assert.equal((await post(port, { secret, event: "PreToolUse" })).status, 404, name);
    }
    assert.ok((await workspaces.remove(workspace)).ok);
  }
  assert.deepEqual(results, CASES.map(([name]) => [name, "guard_failed"]));
  assert.equal(programs(), 0);
});

it("a guard that does not answer stops the start", async (t) => {
  const { runner, workspace, server, programs } = await ready(t);
  await closeServer(server);

  assert.deepEqual(await runner.start(workspace), err("guard_failed"));

  assert.equal(programs(), 0);
});

it("the self-test leaves no start proof, no call record and no fault record", async (t) => {
  const { runner, workspace, port } = await ready(t);

  await stop(runner, workspace);

  assert.equal(workspace.guard.started(), false);
  assert.equal(workspace.guard.take("Bash", {}), false);
  for (const secret of Object.values(workspace.guard.keys.faults)) {
    assert.equal((await post(port, { secret, event: "PreToolUse" })).status, 404);
  }
});

interface HooksFile { hooks: Record<string, [{ hooks: [Record<string, unknown>] }] | undefined> }
const written = (change: (file: HooksFile) => void) => async (path: string): Promise<void> => {
  const file = JSON.parse(await readFile(path, "utf8")) as HooksFile;
  change(file);
  await writeFile(path, JSON.stringify(file));
};
const hookOf = (file: HooksFile, event: string): Record<string, unknown> => file.hooks[event]?.[0].hooks[0] ?? {};

for (const [name, change] of [
  ["a tool command that differs", written(file => { hookOf(file, "PreToolUse").command += " "; })],
  ["a start command that differs", written(file => { hookOf(file, "SessionStart").command = "exit 0"; })],
  ["no failClosed", written(file => { delete hookOf(file, "PreToolUse").failClosed; })],
  ["a failClosed that is a text", written(file => { hookOf(file, "PreToolUse").failClosed = "true"; })],
  ["no tool hook", written(file => { delete file.hooks.PreToolUse; })],
  ["text that is not JSON", (path: string) => writeFile(path, "{")],
  ["no file", (path: string) => unlink(path)],
  ["a link to a good copy", async (path: string) => {
    await writeFile(`${path}.copy`, await readFile(path));
    await unlink(path);
    await symlink(`${path}.copy`, path);
  }],
] as const) {
  it(`a hook file with ${name} stops the start`, async (t) => {
    const { runner, workspace, programs, calls } = await ready(t);
    const { hooks } = grokGuardFiles(workspace.pluginDir);
    await chmod(dirname(hooks), 0o700);
    await chmod(hooks, 0o600);
    await change(hooks);

    assert.deepEqual(await runner.start(workspace), err("guard_failed"));

    assert.equal(programs(), 0);
    assert.equal(calls.filter(([path]) => path === "/bin/sh").length, 0, "no command of a changed file runs");
  });
}

it("a guard record that ended stops the start", async (t) => {
  const { runner, workspace, programs } = await ready(t);
  workspace.guard.end();

  assert.deepEqual(await runner.start(workspace), err("controls_unavailable"));

  assert.equal(programs(), 0);
});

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
  assert.deepEqual(await hung.runner.start(hung.workspace), err("start_timeout"));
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

it("a stopped relay starts nothing, and a stop during the checks starts no program", async (t) => {
  const { runner, workspace, watch, calls, programs } = await ready(t);
  assert.deepEqual(await runner.start(workspace, AbortSignal.abort()), err("relay_shutting_down"));
  assert.deepEqual(await runner.checkVersion(workspace, AbortSignal.abort()), err("relay_shutting_down"));
  assert.equal(calls.length, 0);

  const controller = new AbortController();
  watch.onVersion = () => controller.abort();
  assert.deepEqual(await runner.start(workspace, controller.signal), err("relay_shutting_down"));
  assert.equal(programs(), 0);
});

it("a stop after the checks passed starts no program", async (t) => {
  const { runner, workspace, programs } = await ready(t);
  const controller = new AbortController();
  // The relay removes the fault records when all five cases ran. The silent case makes them end after the version check.
  const openFaults: GrokWorkspace["guard"]["openFaults"] = () => {
    const opened = workspace.guard.openFaults();
    return opened.ok ? ok(() => { controller.abort(); opened.value(); }) : opened;
  };

  const started = await runner.start({ ...workspace, guard: { ...workspace.guard, openFaults } }, controller.signal);

  assert.deepEqual(started, err("relay_shutting_down"));
  assert.equal(programs(), 0);
});

it("gives each child to the group owner, so that a relay that stops can end it", async (t) => {
  const { io, workspace, calls } = await ready(t);
  const tracked: number[] = [];
  const runner = createGrokRunner(undefined, { ...io, groups: { track: pid => { tracked.push(pid); }, close: () => {} } });

  const started = await runner.start(workspace);

  assert.ok(started.ok);
  assert.equal(tracked.length, calls.length, "the version check, the self-test cases and the program");
  assert.equal(tracked.at(-1), started.value.pid);
  started.value.killGroup();
  await started.value.exited;
});

it("a program that can not be started gives the start fault", async (t) => {
  const { runner, workspace, watch } = await ready(t);
  watch.onProgram = () => { throw new Error("no process"); };

  assert.deepEqual(await runner.start(workspace), err("start_failed"));
});

/** The program in one more folder, and a runner that finds it. */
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

/** A server in place of the tool bridge. It records the calls. */
const toolServer = async (t: TestContext) => {
  const calls: unknown[] = [];
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (part: Buffer) => parts.push(part));
    req.on("end", () => {
      const { id, method, params } = JSON.parse(Buffer.concat(parts).toString("utf8")) as { id?: number; method: string; params: unknown };
      if (id === undefined) { res.writeHead(202).end(); return; }
      if (method === "tools/call") calls.push(params);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id,
        result: method === "tools/call" ? { content: [{ type: "text", text: "tool result" }] } : {} }));
    });
  });
  return { calls, url: `http://127.0.0.1:${await listen(t, server)}/mcp` };
};

interface Frame { readonly id?: number; readonly method?: string; readonly result?: Record<string, unknown>;
  readonly params?: { readonly update: Record<string, unknown> } }

for (const full of [false, true]) {
  it(`the started program loads the armed guard and reports a call in the ${full ? "full" : "sparsest"} form`, async (t) => {
    const { runner, workspace } = await ready(t, { full, turns: [[
      { do: "call", tool: "Bash", input: { command: "true" } }, { do: "own", name: "read_file", input: { path: "a" } },
    ]] });
    const bridge = await toolServer(t);
    const started = await runner.start(workspace);
    assert.ok(started.ok);
    const child = started.value, updates: Record<string, unknown>[] = [];
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const request = async (id: number, method: string, params: object): Promise<Frame> => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      for (let read = 0; read < 100; read++) {
        const next = await lines.next();
        assert.ok(next.done !== true, `the program must answer ${method}`);
        const frame = JSON.parse(next.value) as Frame;
        if (frame.id === id && frame.method === undefined) return frame;
        if (frame.params !== undefined) updates.push(frame.params.update);
      }
      return assert.fail(`no answer to ${method}`);
    };

    await request(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
    await request(2, "authenticate", { methodId: "cached_token", _meta: { headless: true } });
    assert.equal(workspace.guard.started(), false);
    await request(3, "session/new", { cwd: workspace.cwd, _meta: {},
      mcpServers: [{ type: "http", name: workspace.bridgeName, url: bridge.url, headers: [] }] });
    assert.equal(workspace.guard.started(), true);
    const reply = await request(4, "session/prompt", { sessionId: "fake-grok-session", prompt: [{ type: "text", text: "go" }] });

    assert.equal(reply.result?.stopReason, "end_turn");
    assert.deepEqual(bridge.calls, [{ name: "Bash", arguments: { command: "true" } }]);
    assert.equal(workspace.guard.take("Bash", { command: "true" }), true);
    const statuses = updates.flatMap(update => update.sessionUpdate === "tool_call_update" ? [update.status] : []);
    assert.deepEqual(statuses.filter(status => status !== "in_progress"), ["completed", "failed"]);
    child.stdin.end();
    assert.deepEqual(await child.exited, ok({ code: 0, signal: null }));
  });
}
