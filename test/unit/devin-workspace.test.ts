import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it, type TestContext } from "node:test";
import { devinChildEnv, type DevinCommandFolders } from "../../src/devin-runner.js";
import { checkDevinState, devinHookFiles, prepareDevinWorkspaces, withDevinCommandFolders } from "../../src/devin-workspace.js";
import { err, ok } from "../../src/result.js";

const port = 41677;
const unsafe = err({ code: "controls_unavailable", cause: "workspace_unsafe" });
const changed = err({ code: "controls_unavailable", cause: "config_changed" });
const inRepo = err({ code: "state_in_repository" });
const stopped = err({ code: "process_exited" });
const stateFor = async (t: TestContext) => {
  const state = await realpath(await mkdtemp(join(tmpdir(), "devin-workspace-")));
  t.after(() => rm(state, { recursive: true, force: true }));
  return state;
};
const prepare = async (state: string, options?: Parameters<typeof prepareDevinWorkspaces>[2]) => {
  const result = await prepareDevinWorkspaces(state, port, options);
  assert.ok(result.ok, `Cannot prepare private folders: ${JSON.stringify(result)}`);
  return result.value;
};
const create = async (maker: Awaited<ReturnType<typeof prepare>>) => {
  const result = await maker.create();
  assert.ok(result.ok, `Cannot create private folders: ${JSON.stringify(result)}`);
  return result.value;
};
const mode = async (path: string) => (await lstat(path)).mode & 0o7777;
const configPath = (folders: DevinCommandFolders) => join(folders.configHome, "devin", "config.json");
const layout = async (parent: string, folders: DevinCommandFolders) => {
  const root = dirname(folders.cwd);
  assert.equal(dirname(root), parent);
  assert.match(root.slice(parent.length + 1), /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  for (const [path, name, expected] of [
    [folders.cwd, "cwd", 0o500], [folders.home, "home", 0o700], [folders.configHome, "config", 0o700],
    [folders.sessions, "sessions", 0o700], [dirname(configPath(folders)), "config/devin", 0o700],
    [configPath(folders), "config/devin/config.json", 0o400],
  ] as const) {
    assert.equal(path, join(root, name));
    assert.equal(await mode(path), expected);
  }
  assert.equal(await mode(root), 0o700);
  return root;
};

const hooksOf = (text: string) => {
  const { SessionStart, PreToolUse, ...others } = JSON.parse(text).hooks;
  assert.deepEqual([SessionStart.length, SessionStart[0].hooks.length, PreToolUse.length, PreToolUse[0].hooks.length, others], [1, 1, 1, 1, {}]);
  return { start: String(SessionStart[0].hooks[0].command), matcher: String(PreToolUse[0].matcher), block: String(PreToolUse[0].hooks[0].command) };
};
const runHook = (command: string) => spawnSync(command, { shell: "/bin/sh", env: {}, timeout: 5_000, killSignal: "SIGKILL" }).status;

const pinned = (bridge: string, { start, matcher, block }: ReturnType<typeof hooksOf>) => ({
  auto_update: false, subagents_enabled: false, process_model: "in-process", permission_mode: "normal",
  read_config_from: { agents_standard: false, cursor: false, windsurf: false, claude: false, copilot: false,
    codex: false, kiro: false, opencode: false, zed: false, cloud: false },
  disabled_tools: ["read", "edit", "write", "grep", "glob", "exec", "get_output", "kill_shell", "notebook_read",
    "webfetch", "web_search", "code_search", "browser_preview", "close_browser_preview", "browser_tab",
    "run_subagent", "read_subagent", "request_scope", "ask_user_question", "exit_plan_mode", "add_workspace_directory",
    "todo", "sidekick", "update_goal", "scripted_tools", "mcp_read_resource", "skill", "read_page_content", "fetch",
    "apply_patch", "find_file_by_name", "notebook_edit", "shell_command", "todo_write", "update_plan", "view_image", "write_plan",
    "write_to_process", "computer"],
  permissions: { deny: ["read", "edit", "write", "grep", "glob", "exec", "Read(**)", "Write(**)", "Exec(*)", "Fetch(*)"],
    allow: ["mcp_list_servers", "mcp_list_tools"], ask: [`mcp__${bridge}__*`] },
  hooks: { SessionStart: [{ hooks: [{ type: "command", command: start }] }],
    PreToolUse: [{ matcher, hooks: [{ type: "command", command: block, timeout: 60, fail_closed: true }] }] },
});

it("pins the private config with only the two list tools allowed", async (t) => {
  const maker = await prepare(await stateFor(t));
  const folders = await create(maker);
  const text = await readFile(configPath(folders), "utf8");
  assert.deepEqual(JSON.parse(text), pinned(folders.bridgeName, hooksOf(text)));
});

it("blocks each tool name that is not one of our MCP names", async (t) => {
  const folders = await create(await prepare(await stateFor(t)));
  const { matcher } = hooksOf(await readFile(configPath(folders), "utf8"));
  // It is not known if Devin searches in the name or compares the full name. The result must be the same.
  const search = new RegExp(matcher, "u"), full = new RegExp(`^(?:${matcher})$`, "u");
  const own = `mcp__${folders.bridgeName}__`, permitted = ["mcp_call_tool", "mcp_list_tools", "mcp_list_servers"];
  for (const name of [...permitted, `${own}Read`, `${own}exec`]) {
    assert.deepEqual([search.test(name), full.test(name)], [false, false], name);
  }
  for (const name of ["", "m", "mcp", "mcp_", "mcp__", own.slice(0, -1), `mcp__other__Read`, `x${own}Read`, own.toUpperCase(),
    ...permitted.flatMap(value => [value.slice(0, -1), `${value}2`, `${value}\n`, `x${value}`, ` ${value}`, value.toUpperCase()]),
    ...pinned("", { start: "", matcher: "", block: "" }).disabled_tools, "new_tool", "Read", "exec\n", "\nmcp_call_tool"]) {
    assert.deepEqual([search.test(name), full.test(name)], [true, true], JSON.stringify(name));
  }
});

it("blocks with exit code 2, also when the block record can not be written", async (t) => {
  const state = join(await stateFor(t), "it's a state");
  await mkdir(state, { mode: 0o700 });
  const folders = await create(await prepare(state));
  const { block } = hooksOf(await readFile(configPath(folders), "utf8")), { blocked } = devinHookFiles(folders.cwd);
  assert.equal(runHook(block), 2);
  assert.equal(existsSync(blocked), true);
  await rm(blocked);
  await mkdir(blocked);
  assert.equal(runHook(block), 2);
});

// The clock moves only when the relay waits, so no case depends on the speed of the machine.
const hookCase = async (t: TestContext, onWait: (now: number) => Promise<void> = async () => {}) => {
  let now = 0;
  const maker = await prepare(await stateFor(t), { clock: { now: () => now, wait: async (ms) => { now += ms; await onWait(now); } } });
  const folders = await create(maker);
  const { start } = hooksOf(await readFile(configPath(folders), "utf8"));
  return { maker, folders, start, ready: devinHookFiles(folders.cwd).ready, now: () => now };
};
const unconfirmed = err({ code: "hooks_unconfirmed" });

it("accepts the start value that the hook of this start writes", async (t) => {
  const { maker, folders, start, ready, now } = await hookCase(t);
  assert.equal(runHook(start), 0);
  assert.equal(await mode(ready), 0o600);
  assert.deepEqual(await maker.confirmHooks(folders), ok(undefined));
  assert.equal(now(), 0);
  assert.deepEqual(await maker.checkControls(folders), ok(undefined));
});

it("uses a new start value for each start", async (t) => {
  const maker = await prepare(await stateFor(t));
  const [first, second] = [await create(maker), await create(maker)];
  assert.match(first.hookProof, /^[0-9a-f]{32}$/u);
  assert.notEqual(first.hookProof, second.hookProof);
});

for (const [label, prepareMarker] of [
  ["no start value", async () => {}],
  ["the start value of an earlier start", async (ready: string) => writeFile(ready, `${"0".repeat(32)}\n`, { mode: 0o600 })],
  ["an empty file", async (ready: string) => writeFile(ready, "", { mode: 0o600 })],
  ["a hook that can not run", async (_ready: string, start: string) => { assert.equal(runHook(start.replace("umask 077;", "/missing/program &&")), 127); }],
  ["a hook that can not write", async (ready: string, start: string) => { await mkdir(ready); assert.notEqual(runHook(start), 0); }],
  ["a file that other users can write", async (ready: string, start: string) => { assert.equal(runHook(start), 0); await chmod(ready, 0o666); }],
  ["a link", async (ready: string, start: string) => {
    assert.equal(runHook(start), 0);
    await writeFile(`${ready}-copy`, await readFile(ready), { mode: 0o600 });
    await rm(ready);
    await symlink(`${ready}-copy`, ready);
  }],
] as const) it(`refuses the start after the time limit: ${label}`, async (t) => {
  const { maker, folders, start, ready, now } = await hookCase(t);
  await prepareMarker(ready, start);
  assert.deepEqual(await maker.confirmHooks(folders), unconfirmed);
  assert.equal(now(), 5_000);
});

for (const [label, at, expected] of [["accepts a start value inside", 4_975, ok(undefined)], ["refuses a start value after", 5_000, unconfirmed]] as const) {
  it(`${label} the time limit`, async (t) => {
    let start = "";
    const made = await hookCase(t, async (now) => { if (now === at) assert.equal(runHook(start), 0); });
    start = made.start;
    assert.deepEqual(await made.maker.confirmHooks(made.folders), expected);
  });
}

it("gives each conversation its own folder and removes its session store", async (t) => {
  const state = await stateFor(t);
  const maker = await prepare(state);
  const first = await create(maker);
  const second = await create(maker);
  const parent = join(state, "devin", String(port));
  const firstRoot = await layout(parent, first);
  const secondRoot = await layout(parent, second);
  assert.notEqual(firstRoot, secondRoot);
  const env = devinChildEnv({}, state, "/fake/bin/devin", first);
  assert.equal(env["DEVIN_SESSIONS_DIR"], first.sessions);
  await writeFile(join(first.sessions, "session"), "sample");
  assert.deepEqual(await maker.remove(first), ok(undefined));
  await assert.rejects(lstat(first.sessions), { code: "ENOENT" });
  assert.equal(await mode(second.sessions), 0o700);
});

for (const kind of ["directory", "worktree file", "state at the root", "alias into a repository", "alias out of a repository"] as const) {
  it(`refuses state below a git ${kind}`, async (t) => {
    const root = await stateFor(t);
    const repo = join(root, "project");
    const nested = join(repo, "nested");
    await mkdir(nested, { recursive: true });
    const marker = join(repo, ".git");
    if (kind === "worktree file") await writeFile(marker, "gitdir: elsewhere\n");
    else await mkdir(marker);
    let parent = repo;
    if (kind.startsWith("alias")) {
      parent = kind === "alias into a repository" ? join(root, "alias") : join(repo, "alias");
      await symlink(kind === "alias into a repository" ? nested : root, parent);
    }
    const state = kind === "state at the root" ? repo : join(parent, "cache", "subswitch");
    assert.deepEqual(checkDevinState(state), inRepo);
    await mkdir(state, { recursive: true, mode: 0o700 });
    assert.deepEqual(await prepareDevinWorkspaces(state, port), inRepo);
    assert.equal((await readdir(state)).includes("devin"), false);
  });
}

it("fails closed for a relative path or when it cannot finish the ancestor check", async (t) => {
  const state = await stateFor(t);
  const deep = join(state, ...Array<string>(130).fill("p"));
  await mkdir(deep, { recursive: true, mode: 0o700 });
  for (const path of ["relative/cache", deep]) assert.deepEqual(checkDevinState(path), unsafe);
});

const edited = async (path: string, content: string) => {
  await chmod(path, 0o600);
  await writeFile(path, content);
  await chmod(path, 0o400);
};

for (const [label, change] of [
  ["import flag", (text: string) => text.replace('"claude":false,', "")],
  ["same-size permission value", (text: string) => text.replace('"normal"', '"bypass"')],
  ["appended control key", (text: string) => text.replace('"auto_update":false', '"auto_update":false,"otel":{}')],
] as const) it(`refuses a config rewrite: ${label}`, async (t) => {
  const maker = await prepare(await stateFor(t));
  const folders = await create(maker);
  const path = configPath(folders);
  assert.deepEqual(await maker.checkControls(folders), ok(undefined));
  const text = await readFile(path, "utf8");
  assert.notEqual(change(text), text);
  await edited(path, change(text));
  assert.deepEqual(await maker.checkControls(folders), changed);
});

const rewritten = (text: string) => `${JSON.stringify({ ...JSON.parse(text), version: 1 }, null, 2)}\n`;
const replaced = (text: string, from: string, to: string) => {
  const clean = rewritten(text);
  assert.ok(clean.includes(from));
  return clean.replace(from, to);
};
for (const [label, change, fileMode, expected] of [
  ["only the format version", rewritten, 0o600, ok(undefined)],
  ["no format version", (text: string) => text, 0o600, changed],
  ["a version that is not a number", (text: string) => rewritten(text).replace('"version": 1', '"version": "1"'), 0o600, changed],
  ["a changed permission", (text: string) => rewritten(text).replace('"normal"', '"bypass"'), 0o600, changed],
  ["a removed denial", (text: string) => rewritten(text).replace('"Exec(*)",', ""), 0o600, changed],
  ["a new allow rule", (text: string) => rewritten(text).replace('"mcp_list_servers"', '"mcp_list_servers", "exec"'), 0o600, changed],
  ["a new allow rule for the bridge", (text: string) => replaced(text, '"mcp_list_servers"',
    `"mcp_list_servers", "${/mcp__\w+__\*/u.exec(text)?.[0] ?? assert.fail("no bridge rule")}"`), 0o600, changed],
  ["a changed hook", (text: string) => replaced(text, "exit 2", "exit 0"), 0o600, changed],
  ["white space added to a hook", (text: string) => replaced(text, "exit 2", "exit  2"), 0o600, changed],
  ["no hooks", (text: string) => { const { hooks: _, ...rest } = JSON.parse(text); return rewritten(JSON.stringify(rest)); }, 0o600, changed],
  ["no auto-update setting", (text: string) => replaced(text, '"auto_update": false,', ""), 0o600, changed],
  ["no import settings", (text: string) => replaced(text, /"read_config_from": \{[^}]*\},/u.exec(rewritten(text))?.[0] ?? assert.fail("no import settings"), ""), 0o600, changed],
  ["a new key", (text: string) => rewritten(text).replace('"version": 1', '"version": 1, "otel": {}'), 0o600, changed],
  ["a repeated key", (text: string) => rewritten(text).replace('"auto_update": false', '"auto_update": true, "auto_update": false'), 0o600, changed],
  ["too much data", (text: string) => rewritten(text) + " ".repeat(2_048), 0o600, changed],
  ["invalid JSON", () => "{", 0o600, changed],
  ["a mode for other users", rewritten, 0o644, unsafe],
  ["a repeated key behind a short form of the version", (text: string) => '{"version":1e14,"hooks":{},' + text.slice(1), 0o600, changed],
  ["the format version in the read-only file", rewritten, 0o400, changed],
] as const) it(`checks a config that the CLI wrote again: ${label}`, async (t) => {
  const maker = await prepare(await stateFor(t));
  const folders = await create(maker);
  const path = configPath(folders);
  const text = await readFile(path, "utf8");
  await rm(path);
  await writeFile(path, change(text));
  await chmod(path, fileMode);
  assert.deepEqual(await maker.checkControls(folders), expected);
});

for (const [label, data, expected] of [
  ["empty document", "{}", ok(undefined)],
  ["empty server map", '{\n  "mcpServers": { }\n}\n', ok(undefined)],
  ["server map with an entry", '{"mcpServers":{"extra":{}}}', changed],
  ["duplicate server maps", '{"mcpServers":{"extra":{}},"mcpServers":{}}', changed],
  ["invalid JSON", "{", changed],
  ["oversize file", " ".repeat(4097), changed],
  ["link", undefined, changed],
] as const) it(`checks the private MCP config: ${label}`, async (t) => {
  const maker = await prepare(await stateFor(t));
  const folders = await create(maker);
  const path = join(dirname(configPath(folders)), "mcp_config.json");
  if (data === undefined) await symlink(configPath(folders), path);
  else await writeFile(path, data, { mode: 0o600 });
  assert.deepEqual(await maker.checkControls(folders), expected);
});

it("refuses an MCP config file that other users can write", async (t) => {
  const maker = await prepare(await stateFor(t));
  const folders = await create(maker);
  const path = join(dirname(configPath(folders)), "mcp_config.json");
  await writeFile(path, "{}", { mode: 0o600 });
  assert.deepEqual(await maker.checkControls(folders), ok(undefined));
  await chmod(path, 0o666);
  assert.deepEqual(await maker.checkControls(folders), changed);
});

it("refuses a project config folder that other users can write", async (t) => {
  const maker = await prepare(await stateFor(t));
  const folders = await create(maker);
  const project = join(folders.cwd, ".devin");
  await chmod(folders.cwd, 0o700);
  await mkdir(project, { mode: 0o700 });
  await chmod(folders.cwd, 0o500);
  assert.deepEqual(await maker.checkControls(folders), ok(undefined));
  await chmod(project, 0o777);
  assert.deepEqual(await maker.checkControls(folders), changed);
  await chmod(folders.cwd, 0o700);
});

for (const name of ["mcp_config.json", "mcp_config.local.json"]) {
  it(`refuses a server in the private cwd ${name}`, async (t) => {
    const maker = await prepare(await stateFor(t));
    const folders = await create(maker);
    await chmod(folders.cwd, 0o700);
    const project = join(folders.cwd, ".devin");
    await mkdir(project, { mode: 0o700 });
    await writeFile(join(project, name), '{"mcpServers":{"extra":{}}}', { mode: 0o600 });
    await chmod(folders.cwd, 0o500);
    try { assert.deepEqual(await maker.checkControls(folders), changed); }
    finally { await chmod(folders.cwd, 0o700); }
  });
}

for (const [command, outcome] of [["version", "success"], ["auth-status", "failure"], ["auth-status", "exception"]] as const) {
  it(`removes the temporary ${command} folder after ${outcome}`, async (t) => {
    const state = await stateFor(t);
    const parent = join(state, "devin", "commands");
    let called = false;
    const result = await withDevinCommandFolders(state, async (folders) => {
      await layout(parent, folders);
      assert.deepEqual(JSON.parse(await readFile(configPath(folders), "utf8")), pinnedFromText(await readFile(configPath(folders), "utf8")));
      called = true;
      if (outcome === "exception") throw new Error("sample failure");
      return outcome === "success" ? ok("sample") : stopped;
    });
    assert.equal(called, true);
    assert.deepEqual(result, outcome === "success" ? ok("sample") : outcome === "failure" ? stopped : unsafe);
    assert.deepEqual(await readdir(parent), []);
  });
}

const pinnedFromText = (text: string) => {
  const bridge = /"ask":\["mcp__(ss[a-z2-7]{16})__\*"\]/.exec(text)?.[1];
  assert.ok(bridge);
  return pinned(bridge, hooksOf(text));
};

it("cleans the port only after the old group is gone and leaves an active command alone", async (t) => {
  const state = await stateFor(t);
  const maker = await prepare(state);
  const previous = await create(maker);
  const oldGroup = 50127;
  const start = "Thu Jan  1 00:00:00 2026";
  assert.deepEqual(await maker.markPending(previous), ok(undefined));
  assert.deepEqual(await maker.markStarted(previous, oldGroup, start), ok(undefined));
  const stoppedGroups: number[] = [];
  const result = await withDevinCommandFolders(state, async (folders) => {
    const commandRoot = dirname(folders.cwd);
    for (const status of ["unknown", "sent"] as const) {
      let gone = false;
      await prepare(state, { processes: { groupId: async () => 42, startTime: async () => ok(start),
        signalGroup: (pid, signal) => {
          assert.equal(existsSync(previous.sessions), true);
          if (signal !== 0) { stoppedGroups.push(pid); gone = true; }
          return gone ? "gone" : status;
        } } });
      assert.equal(await mode(commandRoot), 0o700);
      if (status === "unknown") assert.equal(await mode(previous.sessions), 0o700);
      else await assert.rejects(lstat(previous.sessions), { code: "ENOENT" });
    }
    return ok(undefined);
  });
  assert.deepEqual(result, ok(undefined));
  assert.deepEqual(stoppedGroups, [oldGroup]);
});
