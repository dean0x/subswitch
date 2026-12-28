import assert from "node:assert/strict";
import { chmod, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { describe, it, type TestContext } from "node:test";
import { GROK_HOOK_ALLOW, GROK_HOOK_DENY, grokGuardFiles, hookCommand } from "../../src/grok-guard.js";
import { createGrokRunner } from "../../src/grok-runner.js";
import type { GrokWorkspace } from "../../src/grok-workspace.js";
import { err, ok } from "../../src/result.js";
import { closeServer, listen, post } from "../helpers/grok-guard-server.js";
import { readyRunner as ready, startAndStop as stop } from "../helpers/grok-runner-fixture.js";
import { createWorkspace } from "../helpers/grok-workspaces.js";

const checkPathProgram = ({ candidate, real = candidate, repository, platform = "darwin", brewPrefix }: {
  readonly candidate: string;
  readonly real?: string;
  readonly repository: string;
  readonly platform?: NodeJS.Platform;
  readonly brewPrefix?: string;
}) => createGrokRunner(undefined, {
  env: { PATH: dirname(candidate) }, home: "/home/user", installFolders: [],
  spawn: () => assert.fail("A layout check must not start a program"), signalGroup: () => false,
  checkFolder: folder => folder === repository || folder.startsWith(`${repository}/`)
    ? err("state_in_repository") : ok(undefined),
  fs: {
    platform, uid: 100,
    realpath: path => {
      if (path === candidate) return real;
      throw Object.assign(new Error("no file"), { code: "ENOENT" });
    },
    readlink: path => relative(dirname(path), real),
    checkExecutable: () => {},
    lstat: path => {
      const link = path === candidate && candidate !== real;
      const shared = brewPrefix !== undefined && (path === `${brewPrefix}/bin` || path === `${brewPrefix}/Caskroom`);
      return { uid: 100, gid: shared ? 80 : 0, mode: shared ? 0o775 : 0o755, dev: 1, ino: 2, size: 10,
        ctimeMs: 3, mtimeMs: 4, isFile: () => path === real, isDirectory: () => path !== real && !link,
        isSymbolicLink: () => link };
    },
  },
}).checkLayout();

it("refuses a PATH program in a repository below /usr/local", () => {
  const repository = "/usr/local/src/app";
  assert.deepEqual(checkPathProgram({ candidate: `${repository}/bin/grok`, repository }), err("launcher_unverified"));
});

it("refuses a link in /usr/local/bin to a program in a repository", () => {
  const repository = "/usr/local/src/app";
  const result = checkPathProgram({ candidate: "/usr/local/bin/grok", real: `${repository}/bin/grok`, repository });
  assert.deepEqual(result, err("launcher_unverified"));
});

it("refuses a program in /usr/local/bin in a repository on Linux", () => {
  const result = checkPathProgram({ candidate: "/usr/local/bin/grok", repository: "/usr/local", platform: "linux" });
  assert.deepEqual(result, err("launcher_unverified"));
});

for (const [prefix, arch] of [["/opt/homebrew", "aarch64"], ["/usr/local", "x86_64"]] as const) {
  it(`accepts the Homebrew cask under ${prefix} in a repository`, () => {
    const real = `${prefix}/Caskroom/grok-build/2.0.25/agent-host-2.0.25-macos-${arch}`;
    const result = checkPathProgram({ candidate: `${prefix}/bin/grok`, real, repository: prefix, brewPrefix: prefix });
    assert.deepEqual(result, ok({ binaryPath: real }));
  });
}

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

const faultHook = (workspace: GrokWorkspace, fault: keyof GrokWorkspace["faultDirs"]): string =>
  hookCommand(workspace.faultDirs[fault], "PreToolUse");

describe("Grok guard self-test time limit", { concurrency: 3 }, () => {
  for (const [name, other, expected] of [
    ["reports a timeout if no case gives a wrong result", undefined, "guard_timeout"],
    ["reports failure if another case has a wrong exit code", wrong(GROK_HOOK_DENY, 0), "guard_failed"],
    ["reports failure if another case has a wrong answer", wrong(GROK_HOOK_ALLOW, 2), "guard_failed"],
  ] as const) {
    it(name, async t => {
      const { runner, workspace, watch, programs, port } = await ready(t);
      const changes = new Map([[faultHook(workspace, "drop"), "sleep 15"]]);
      if (other !== undefined) changes.set(faultHook(workspace, "wrong"), other);
      watch.hook = command => changes.get(command) ?? command;

      const started = await runner.start(workspace);

      if (started.ok) { started.value.killGroup(); await started.value.exited; }
      assert.deepEqual(started, err(expected));
      assert.equal(programs(), 0);
      for (const secret of Object.values(workspace.guard.keys.faults)) {
        assert.equal((await post(port, { secret, event: "PreToolUse" })).status, 404);
      }
    });
  }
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
