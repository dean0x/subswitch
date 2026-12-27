import assert from "node:assert/strict";
import { chmod, link, lstat, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { it, type TestContext } from "node:test";
import { prepareGrokWorkspaces, type GrokWorkspace } from "../../src/grok-workspace.js";
import { err, ok } from "../../src/result.js";
import { post } from "../helpers/grok-guard-server.js";
import { createWorkspace, grokWorkspaces, stateFolder } from "../helpers/grok-workspaces.js";

const group = 50013;
const identity = "Thu Jan  1 00:00:00 2026";
const unconfirmed = err({ code: "hooks_unconfirmed" });
const inRepository = err({ code: "state_in_repository" });
const lstatMode = async (path: string) => (await lstat(path)).mode & 0o7777;
const rootOf = (workspace: GrokWorkspace) => dirname(workspace.cwd);
const bashCall = (name: string) => JSON.stringify({ toolName: `${name}__Bash`, toolInput: { tool_name: `${name}__Bash`, tool_input: {} } });

const fixture = async (t: TestContext) => {
  const made = await grokWorkspaces(t);
  return { ...made, workspace: await createWorkspace(made.workspaces) };
};

const curlText = (secret: string, port: number, seconds = "5") => [
  "silent", "fail", 'noproxy = "*"', `max-time = ${seconds}`, 'data-binary = "@-"',
  `header = "x-subswitch-guard: ${secret}"`, `url = "http://127.0.0.1:${port}/__subswitch/grok/guard"`, "",
].join("\n");

it("TP-45 pins the hook, curl and reply files to one fixed text", async (t) => {
  const { workspace, port } = await fixture(t);
  const { pluginDir: plugin, faultDirs, guard: { keys } } = workspace;
  const start = `/usr/bin/curl -q -K '${plugin}/guard.curl' -H 'x-subswitch-event: SessionStart' -o /dev/null; exit 0`;
  const tool = `answer=$(/usr/bin/curl -q -K '${plugin}/guard.curl' -H 'x-subswitch-event: PreToolUse' --max-filesize 64 -w '%{http_code}')`
    + ` && [ "\${#answer}" = 67 ] && printf '%s\\n' "\${answer%200}" | /usr/bin/grep -qxF -f '${plugin}/guard.reply'`
    + ` && echo '{"decision":"allow"}' || { echo '{"decision":"deny","reason":"Only the tools of the connected server can run here."}'; exit 2; }`;
  const expected = new Map([
    [join(plugin, "hooks", "hooks.json"), JSON.stringify({ hooks: {
      SessionStart: [{ hooks: [{ type: "command", command: start, timeout: 10 }] }],
      PreToolUse: [{ hooks: [{ type: "command", command: tool, timeout: 10, failClosed: true }] }],
    } })],
    [join(plugin, "guard.curl"), curlText(keys.secret, port)],
    [join(plugin, "guard.reply"), `${keys.replyValue}\n`],
    [join(faultDirs.drop, "guard.curl"), curlText(keys.faults.drop, port)],
    [join(faultDirs.silent, "guard.curl"), curlText(keys.faults.silent, port, "0.3")],
    [join(faultDirs.wrong, "guard.curl"), curlText(keys.faults.wrong, port)],
    ...Object.values(faultDirs).map((folder): [string, string] => [join(folder, "guard.reply"), `${keys.replyValue}\n`]),
  ]);
  for (const [path, text] of expected) {
    assert.equal(await readFile(path, "utf8"), text, path);
    const stat = await lstat(path);
    assert.deepEqual([stat.isFile(), stat.mode & 0o7777, stat.nlink], [true, 0o400, 1], path);
  }
});

it("makes a work folder, a plugin folder and three fault folders that are locked, and a private temp folder", async (t) => {
  const { workspace, state, port } = await fixture(t);
  const root = rootOf(workspace);
  assert.equal(dirname(root), join(state, "grok", String(port)));
  assert.equal(await lstatMode(root), 0o700);
  const { cwd, pluginDir, tmp, faultDirs } = workspace;
  assert.deepEqual([cwd, pluginDir, tmp, faultDirs.drop, faultDirs.silent, faultDirs.wrong],
    ["work", "plugin", "tmp", "fault-drop", "fault-silent", "fault-wrong"].map((name) => join(root, name)));
  for (const path of [cwd, pluginDir, join(pluginDir, "hooks"), ...Object.values(faultDirs)]) assert.equal(await lstatMode(path), 0o500, path);
  assert.equal(await lstatMode(tmp), 0o700);
  assert.deepEqual(await readdir(cwd), []);
  assert.deepEqual((await readdir(pluginDir)).sort(), ["guard.curl", "guard.reply", "hooks"]);
  for (const folder of Object.values(faultDirs)) assert.deepEqual((await readdir(folder)).sort(), ["guard.curl", "guard.reply"]);
});

/** Change a locked folder, then lock it again, so that only the change itself can fail the check. */
const inFolder = async (path: string, change: () => Promise<unknown>) => {
  await chmod(dirname(path), 0o700);
  await change();
  await chmod(dirname(path), 0o500);
};
const CHANGES: Readonly<Record<string, (path: string, spare: string) => Promise<unknown>>> = {
  changed: async (path) => {
    const text = await readFile(path, "utf8");
    await chmod(path, 0o600);
    await writeFile(path, text.replace(/.$/su, "#"));
    await chmod(path, 0o400);
  },
  replaced: (path, spare) => inFolder(path, async () => {
    await writeFile(spare, "other\n", { mode: 0o400 });
    await rename(spare, path);
  }),
  "linked by name": (path, spare) => inFolder(path, async () => {
    await writeFile(spare, await readFile(path), { mode: 0o400 });
    await rm(path);
    await symlink(spare, path);
  }),
  "hard linked": (path, spare) => link(path, spare),
  "open to writes": (path) => chmod(path, 0o600),
  removed: (path) => inFolder(path, () => rm(path)),
  "in an open folder": (path) => chmod(dirname(path), 0o700),
};
const CONTROL_FILES = ["plugin/hooks/hooks.json", "plugin/guard.curl", "plugin/guard.reply", "fault-wrong/guard.curl"] as const;

for (const file of CONTROL_FILES) {
  for (const [label, change] of Object.entries(CHANGES)) {
    it(`TP-46 refuses a control file that is ${label}: ${file}`, async (t) => {
      const { workspaces, workspace, state } = await fixture(t);
      assert.deepEqual(await workspaces.checkControls(workspace), ok(undefined));
      await change(join(rootOf(workspace), file), join(state, "spare"));
      const checked = await workspaces.checkControls(workspace);
      assert.equal(!checked.ok && checked.error.code, "controls_unavailable");
    });
  }
}

for (const [label, inside] of [["the folder itself", "state"], ["a parent folder", ""]] as const) {
  it(`TP-47 refuses a state folder in a repository before it writes a file: ${label}`, async (t) => {
    const state = await stateFolder(t);
    await mkdir(join(dirname(state), inside, ".git"));
    const before = await readdir(state);
    const { guard } = await grokWorkspaces(t);
    assert.deepEqual(await prepareGrokWorkspaces(state, 41677, { guard, maxHeldCalls: 4 }), inRepository);
    assert.deepEqual(await readdir(state), before);
  });
}

it("TP-49 removes the folder of a dead relay and keeps a live or an unknown folder", async (t) => {
  const { workspaces, state, port, guard } = await fixture(t);
  const [dead, live, pending] = [await createWorkspace(workspaces), await createWorkspace(workspaces), await createWorkspace(workspaces)];
  for (const [workspace, pid] of [[dead, group], [live, group + 1]] as const) {
    assert.equal((await workspaces.markPending(workspace)).ok, true);
    assert.equal((await workspaces.markStarted(workspace, pid, identity)).ok, true);
  }
  assert.equal((await workspaces.markPending(pending)).ok, true);
  const unknown = join(state, "grok", String(port), "unknown");
  await mkdir(unknown, { mode: 0o700 });
  const prepared = await prepareGrokWorkspaces(state, port, { guard, maxHeldCalls: 4 }, { processes: {
    groupId: async () => 42,
    startTime: async () => ok("Fri Jan  2 00:00:00 2026"),
    signalGroup: (pid) => pid === group ? "gone" : "sent",
  } });
  assert.equal(prepared.ok, true);
  await assert.rejects(lstat(rootOf(dead)), { code: "ENOENT" });
  for (const path of [rootOf(live), rootOf(pending), unknown]) assert.equal((await lstat(path)).isDirectory(), true, path);
});

it("opens the guard record with the offered tools and ends it with the folders", async (t) => {
  const { workspaces, workspace, port } = await fixture(t);
  const ask = () => post(port, { secret: workspace.guard.keys.secret, event: "PreToolUse", body: bashCall(workspace.bridgeName) });
  assert.equal((await ask()).text, workspace.guard.keys.replyValue);
  const root = rootOf(workspace);
  assert.deepEqual(await workspaces.remove(workspace), ok(undefined));
  assert.equal((await ask()).status, 404);
  await assert.rejects(lstat(root), { code: "ENOENT" });
});

it("offers no tool when the list is not given", async (t) => {
  const { workspaces, port } = await fixture(t);
  const created = await workspaces.create();
  assert.ok(created.ok, "The folders must be made");
  const { guard: { keys }, bridgeName } = created.value;
  assert.deepEqual(await post(port, { secret: keys.secret, event: "PreToolUse", body: bashCall(bridgeName) }),
    { status: 200, text: "refused" });
});

it("makes no folders when the guard can not open a record", async (t) => {
  const { workspaces, guard, state, port } = await fixture(t);
  guard.close();
  assert.deepEqual(await workspaces.create(["Bash"]), err({ code: "controls_unavailable", cause: "workspace_unsafe" }));
  assert.equal((await readdir(join(state, "grok", String(port)))).length, 1);
});

/** The clock moves only when the relay waits, so no case depends on the speed of the machine. */
const hookCase = async (t: TestContext, onWait: (now: number, workspace: GrokWorkspace, port: number) => Promise<void> = async () => {}) => {
  let now = 0;
  let waits = 0;
  let started: { workspace: GrokWorkspace; port: number } | undefined;
  const made = await grokWorkspaces(t, { clock: { now: () => now, wait: async (ms) => {
    now += ms;
    waits++;
    if (started !== undefined) await onWait(now, started.workspace, started.port);
  } } });
  const workspace = await createWorkspace(made.workspaces);
  workspace.guard.arm();
  started = { workspace, port: made.port };
  const start = () => post(made.port, { secret: workspace.guard.keys.secret, event: "SessionStart" });
  return { ...made, workspace, start, waited: () => ({ now, waits }) };
};

it("confirms the start proof at once when it is there", async (t) => {
  const { workspaces, workspace, start, waited } = await hookCase(t);
  await start();
  assert.deepEqual(await workspaces.confirmHooks(workspace), ok(undefined));
  assert.deepEqual(waited(), { now: 0, waits: 0 });
});

it("waits for the start proof", async (t) => {
  const { workspaces, workspace, waited } = await hookCase(t, async (now, { guard }, port) => {
    if (now === 100) await post(port, { secret: guard.keys.secret, event: "SessionStart" });
  });
  assert.deepEqual(await workspaces.confirmHooks(workspace), ok(undefined));
  assert.equal(waited().now, 100);
});

it("waits at most 5 seconds for the start proof", async (t) => {
  const { workspaces, workspace, waited } = await hookCase(t);
  assert.deepEqual(await workspaces.confirmHooks(workspace), unconfirmed);
  assert.deepEqual(waited(), { now: 5_000, waits: 200 });
});
