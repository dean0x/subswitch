import assert from "node:assert/strict";
import { constants, lstatSync, realpathSync } from "node:fs";
import { access, chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it, type TestContext } from "node:test";
import type { AgyRunner } from "../../src/agy-runner.js";
import { prepareAgyWorkspaces, type AgyWorkspaceOptions } from "../../src/agy-workspace.js";
import { object } from "../../src/plain-object.js";
import { err, ok } from "../../src/result.js";
import { fakeAgyInMemory, fakeAgyMcpClient } from "../helpers/agy-fake-acp.js";
import { agyRequest } from "../helpers/agy-relay-fixture.js";
import { startSubswitch } from "../integration/fake-upstreams.js";

const port = 43210;
const entry = "/test/bin/agy-deny-hook.js";
const node = "/test/bin/node";
const rootMode = { mode: 0o700 };
const refusal = (cause: string) => err({ code: "controls_unavailable", cause });
const deferred = new WeakMap<TestContext, (() => Promise<unknown>)[]>();
const rootFor = async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), "agy-workspace-"));
  const cleanups: (() => Promise<unknown>)[] = [];
  deferred.set(t, cleanups);
  t.after(async () => {
    for (const clean of cleanups) await clean();
    await rm(root, { recursive: true, force: true });
  });
  return root;
};
const cleanupFirst = (t: TestContext, clean: () => Promise<unknown>) => deferred.get(t)?.push(clean);
const deps = (entryReal = entry, nodeReal = node, unsafeParent = false): AgyWorkspaceOptions => ({
  entryPath: entry,
  nodePath: node,
  fileFs: {
    uid: process.getuid?.(),
    realpath: (path) => path === node ? nodeReal : entryReal,
    lstat: (path) => {
      const file = path === nodeReal || path === entryReal;
      return { isFile: () => file, isDirectory: () => !file, mode: path === "/test" && unsafeParent ? 0o777 : 0o755, uid: 0 };
    },
    checkExecutable: () => {},
  },
});

it("binds a distinct bridge and evidence path in an owner-only read-only workspace", async (t) => {
  const root = await rootFor(t);
  const prepared = await prepareAgyWorkspaces(root, port, deps());
  assert.ok(prepared.ok);
  const first = await prepared.value.create();
  const second = await prepared.value.create();
  assert.ok(first.ok && second.ok);
  const { cwd, evidencePath, bridgeName } = first.value;
  cleanupFirst(t, async () => { await prepared.value.remove(first.value); await prepared.value.remove(second.value); });
  assert.match(bridgeName, /^ss[a-z2-7]{16}$/);
  assert.notEqual(bridgeName, second.value.bridgeName);
  assert.notEqual(cwd, second.value.cwd);
  assert.equal(dirname(dirname(cwd)), join(realpathSync(root), "agy", String(port)));
  assert.equal(evidencePath, join(dirname(cwd), "evidence", "hook.jsonl"));
  const hook = join(cwd, ".agents", "hooks.json");
  assert.deepEqual(JSON.parse(await readFile(hook, "utf8")), {
    "subswitch-deny-tools": { PreToolUse: [{ matcher: "*", hooks: [{
      command: `'${node}' '${entry}' '--bridge' '${bridgeName}' '--evidence' '${evidencePath}'`, timeout: 30,
    }] }] },
  });
  const modes = [dirname(cwd), dirname(evidencePath), cwd, dirname(hook), hook].map((path) => lstatSync(path).mode & 0o7777);
  assert.deepEqual(modes, [0o700, 0o700, 0o500, 0o500, 0o400]);
  assert.equal((await prepared.value.check(first.value)).ok, true);
  if (process.getuid?.() !== 0) await assert.rejects(access(cwd, constants.W_OK), { code: "EACCES" });
  const original = await readFile(hook, "utf8");
  await chmod(hook, 0o600);
  await writeFile(hook, original.replace('"matcher":"*"', '"matcher":"?"'));
  await chmod(hook, 0o400);
  assert.deepEqual(await prepared.value.check(first.value), refusal("hook_format_unknown"));
  assert.equal((await prepared.value.remove(first.value)).ok, true);
  await assert.rejects(lstat(cwd), { code: "ENOENT" });
});

for (const value of ["space here", "quote'", "$dollar", "semi;colon", "new\nline", "..", "", "."]) {
  it(`refuses unsafe hook argument segment ${JSON.stringify(value)} before workspace writes`, async (t) => {
    const root = await rootFor(t);
    assert.deepEqual(await prepareAgyWorkspaces(root, port, deps(`/test/${value}/hook.js`)), refusal("hook_path_unsafe"));
    assert.deepEqual(await prepareAgyWorkspaces(root, port, deps(entry, `/test/${value}/node`)), refusal("hook_path_unsafe"));
    assert.deepEqual(await readdir(root), []);
  });
}

it("refuses unsafe hook parents and a state path that cannot be a hook argument", async (t) => {
  const root = await rootFor(t);
  const spaced = join(root, "spaced path");
  await mkdir(spaced, rootMode);
  assert.deepEqual(await prepareAgyWorkspaces(root, port, deps(entry, node, true)), refusal("hook_path_unsafe"));
  assert.deepEqual(await prepareAgyWorkspaces(spaced, port, deps()), refusal("hook_path_unsafe"));
  assert.deepEqual(await readdir(spaced), []);
});

const cellarNode = "/opt/homebrew/Cellar/node/24.8.0/bin/node";
const libEntry = "/opt/homebrew/lib/node_modules/subswitch/dist/agy-deny-hook.js";
for (const [target, folder, real, accepted] of [
  ["node", "Cellar", cellarNode, true], ["entry", "Cellar", cellarNode, false],
  ["entry", "lib", libEntry, true], ["node", "lib", libEntry, false],
] as const) {
  it(`${accepted ? "accepts" : "refuses"} a Homebrew ${folder} path for the ${target} file`, async (t) => {
    const root = await rootFor(t);
    const options = target === "node" ? deps(entry, real) : deps(real);
    const fs = options.fileFs;
    assert.ok(fs);
    const prepared = await prepareAgyWorkspaces(root, port, { ...options, fileFs: { ...fs, platform: "darwin",
      lstat: (path) => path === `/opt/homebrew/${folder}` ? { ...fs.lstat(path), gid: 80, mode: 0o775 } : fs.lstat(path) } });
    if (!accepted) return assert.deepEqual(prepared, refusal("hook_path_unsafe"));
    assert.ok(prepared.ok);
    const created = await prepared.value.create();
    assert.ok(created.ok);
    cleanupFirst(t, () => prepared.value.remove(created.value));
    assert.match(await readFile(join(created.value.cwd, ".agents", "hooks.json"), "utf8"), new RegExp(`'${real}'`));
    assert.ok((await prepared.value.check(created.value)).ok);
  });
}

it("refuses each unsafe value in each argument of the documented hook command", async (t) => {
  const prepared = await prepareAgyWorkspaces(await rootFor(t), port, deps());
  assert.ok(prepared.ok);
  const created = await prepared.value.create();
  assert.ok(created.ok);
  const workspace = created.value;
  cleanupFirst(t, () => prepared.value.remove(workspace));
  const hook = join(workspace.cwd, ".agents", "hooks.json");
  const original = await readFile(hook, "utf8");
  for (const arg of [node, entry, workspace.bridgeName, workspace.evidencePath]) {
    for (const value of ["a b", "a'b", "a$b", "a;b", "a\nb", "a/../b"]) {
      const unsafeArg = value + arg.slice(value.length);
      const patched = original.replace(`'${arg}'`, () => JSON.stringify(`'${unsafeArg}'`).slice(1, -1));
      assert.notEqual(patched, original);
      await chmod(hook, 0o600);
      await writeFile(hook, patched);
      await chmod(hook, 0o400);
      assert.deepEqual(await prepared.value.check(workspace), refusal("hook_format_unknown"), `${arg}: ${JSON.stringify(value)}`);
    }
  }
});

const startWorkspaceRelay = (root: string, options: AgyWorkspaceOptions, runner: Pick<AgyRunner, "start">) =>
  startSubswitch({ providers: { agy: {} } }, { logger: { log: () => {} }, providerDeps: { agy: {
    prepare: async port => {
      const ready = await prepareAgyWorkspaces(root, port, options);
      return ready.ok ? ok({ stateDir: root, workspaces: ready.value, runner }) : err(ready.error.code);
    },
  } } });

const post = (url: string, t: TestContext) => fetch(`${url}/v1/messages`, {
  method: "POST", body: JSON.stringify(agyRequest("fixture prompt", false)), signal: t.signal,
});

for (const target of [node, entry]) {
  it(`refuses the route start when ${target} fails file trust`, async (t) => {
    const root = await rootFor(t);
    const fixture = deps();
    const fs = fixture.fileFs;
    assert.ok(fs);
    let trusted = true;
    const options = { ...fixture, fileFs: { ...fs, lstat: (path: string) => {
      const stat = fs.lstat(path);
      return path === target && !trusted ? { ...stat, mode: 0o775 } : stat;
    } } };
    const prepared = await prepareAgyWorkspaces(root, port, options);
    assert.ok(prepared.ok);
    const created = await prepared.value.create();
    assert.ok(created.ok);
    cleanupFirst(t, () => prepared.value.remove(created.value));
    trusted = false;
    assert.deepEqual(await prepareAgyWorkspaces(root, port, options), refusal("hook_path_unsafe"));
    assert.deepEqual(await prepared.value.create(), refusal("hook_path_unsafe"));
    assert.deepEqual(await prepared.value.check(created.value), refusal("hook_path_unsafe"));
    const start = t.mock.fn(async () => err("start_failed" as const));
    const relay = await startWorkspaceRelay(root, options, { start });
    try {
      const response = await post(relay.url, t);
      assert.equal(response.status, 503);
      assert.match(await response.text(), /Subswitch could not set up the required agy tool controls/);
      assert.equal(start.mock.callCount(), 0);
    } finally { await relay.close(); }
  });
}

it("uses the hook bridge name at spawn in session new and its eager server list", async (t) => {
  const facts: { launch?: { cwd: string; bridge: string }; session?: unknown } = {};
  const fake = fakeAgyInMemory({ prompts: [[{ kind: "text", deltas: ["fixture reply"] }]] }, {
    connect: fakeAgyMcpClient,
    trace: async raw => {
      const row = object(raw);
      if (row?.kind === "spawn" && Array.isArray(row.argv) && row.argv[0] === "acp") {
        const { cwd } = row;
        assert.ok(typeof cwd === "string");
        const hook = await readFile(join(cwd, ".agents", "hooks.json"), "utf8");
        const bridge = /'--bridge' '(ss[a-z2-7]{16})'/.exec(hook)?.[1];
        assert.ok(bridge);
        facts.launch = { cwd, bridge };
      }
      if (row?.kind === "session/new") facts.session = row.params;
    },
  });
  t.after(fake.stop);
  const relay = await startWorkspaceRelay(await rootFor(t), deps(), fake.runner);
  try {
    const response = await post(relay.url, t);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /fixture reply/);
    const params = object(facts.session);
    assert.ok(facts.launch && Array.isArray(params?.mcpServers));
    const { cwd, bridge } = facts.launch;
    assert.equal(params.cwd, cwd);
    assert.deepEqual(params.mcpServers.map((server: unknown) => object(server)?.name), [bridge]);
    assert.deepEqual(object(object(params._meta)?.antigravity)?.eagerMcpServers, [bridge]);
  } finally { await relay.close(); }
});

it("sweeps only safe stale workspaces for its own port", async (t) => {
  const root = await rootFor(t);
  const current = await prepareAgyWorkspaces(root, port, deps());
  const other = await prepareAgyWorkspaces(root, port + 1, deps());
  assert.ok(current.ok && other.ok);
  const old = await current.value.create();
  const keep = await other.value.create();
  assert.ok(old.ok && keep.ok);
  cleanupFirst(t, async () => { await current.value.remove(old.value); await other.value.remove(keep.value); });
  assert.equal((await prepareAgyWorkspaces(root, port, deps())).ok, true);
  await assert.rejects(lstat(old.value.cwd), { code: "ENOENT" });
  assert.equal((await other.value.check(keep.value)).ok, true);
});

const recordName = "acp-owner";
const group = 50001;
const identity = "Thu Jan  1 00:00:00 2026";
const record = `${group}\n${identity}\n`;

it("does not remove a workspace or query a group when the sweep is off", async (t) => {
  const { root, workspace, manager } = await evidenceWorkspace(t);
  const signalGroup = t.mock.fn(() => "gone" as const);
  await writeFile(join(dirname(workspace.cwd), recordName), record, { mode: 0o600 });
  assert.ok((await prepareAgyWorkspaces(root, port, { ...deps(), sweep: () => false,
    processes: { groupId: async () => 42, startTime: async () => ok(identity), signalGroup } })).ok);
  assert.ok((await manager.check(workspace)).ok);
  assert.equal(signalGroup.mock.callCount(), 0);
});

for (const [label, saved, probe, start, own, permissions, expected, exists] of [
  ["a gone group", record, "gone", identity, 42, 0o600, [0], false],
  ["a reused group", record, "sent", "different", 42, 0o600, [0], true],
  ["a group without a readable leader", record, "sent", err("process_missing" as const), 42, 0o600, [0], true],
  ["a start-time query that times out", record, "sent", err("timeout" as const), 42, 0o600, [0], true],
  ["an unreadable group", record, "unknown", identity, 42, 0o600, [0], true],
  ["the relay group", record, "sent", identity, group, 0o600, [], true],
  ["an unknown relay group", record, "sent", identity, undefined, 0o600, [], true],
  ["group one", `1\n${identity}\n`, "sent", identity, 42, 0o600, [], true],
  ["a pending start", "pending\n", "sent", identity, 42, 0o600, [], true],
  ["a malformed record", "invalid", "sent", identity, 42, 0o600, [], true],
  ["an unsafe record", record, "sent", identity, 42, 0o644, [], true],
] as const) {
  it(`checks the workspace and signal rules for ${label}`, async (t) => {
    const { root, workspace, manager } = await evidenceWorkspace(t);
    await writeFile(join(dirname(workspace.cwd), recordName), saved, { mode: permissions });
    const signalGroup = t.mock.fn((_pid: number, _signal: NodeJS.Signals | 0) => probe);
    const ready = await prepareAgyWorkspaces(root, port, { ...deps(),
      processes: { groupId: async () => own, startTime: async () => typeof start === "string" ? ok(start) : start, signalGroup } });
    assert.ok(ready.ok);
    assert.equal((await manager.check(workspace)).ok, exists);
    assert.deepEqual(signalGroup.mock.calls.map(({ arguments: [pid, signal] }) => [pid, signal]), expected.map(s => [group, s]));
  });
}

it("writes the start record privately outside cwd and replaces the pending file", async (t) => {
  const { workspace, manager } = await evidenceWorkspace(t);
  const path = join(dirname(workspace.cwd), recordName);
  assert.ok((await manager.markPending(workspace)).ok);
  const old = await lstat(path);
  assert.equal(old.mode & 0o7777, 0o600);
  assert.equal(await readFile(path, "utf8"), "pending\n");
  assert.ok(!(await manager.markPending(workspace)).ok);
  assert.ok((await manager.markStarted(workspace, group, identity)).ok);
  const next = await lstat(path);
  assert.equal(next.mode & 0o7777, 0o600);
  assert.notEqual(next.ino, old.ino);
  assert.equal(await readFile(path, "utf8"), record);
});

it("keeps a workspace with a linked process record without probing the group", async (t) => {
  const { root, workspace, manager } = await evidenceWorkspace(t);
  const outside = join(root, "outside");
  await writeFile(outside, record, { mode: 0o600 });
  await symlink(outside, join(dirname(workspace.cwd), recordName));
  const signalGroup = t.mock.fn(() => "gone" as const);
  assert.ok((await prepareAgyWorkspaces(root, port, { ...deps(),
    processes: { groupId: async () => 42, startTime: async () => ok(identity), signalGroup } })).ok);
  assert.ok((await manager.check(workspace)).ok);
  assert.equal(signalGroup.mock.callCount(), 0);
});

for (const [label, aftermath, expected, exists] of [
  ["term succeeds", "gone", ["SIGTERM"], false],
  ["kill succeeds", "kill", ["SIGTERM", "SIGKILL"], false],
  ["stop cannot be confirmed", "alive", ["SIGTERM", "SIGKILL"], true],
  ["the leader identity changes before kill", "reused", ["SIGTERM"], true],
] as const) {
  it(`handles a matching process record when ${label}`, async (t) => {
    const { root, workspace, manager } = await evidenceWorkspace(t);
    await writeFile(join(dirname(workspace.cwd), recordName), record, { mode: 0o600 });
    let time = 0;
    let stopped = false;
    const sent: NodeJS.Signals[] = [];
    const ready = await prepareAgyWorkspaces(root, port, { ...deps(), processes: {
      groupId: async () => 42,
      startTime: async () => ok(aftermath === "reused" && sent.length > 0 ? "different" : identity),
      signalGroup: (pid, signal) => {
        assert.equal(pid, group);
        if (signal === 0) return stopped ? "gone" : "sent";
        sent.push(signal);
        stopped = signal === "SIGTERM" && aftermath === "gone" || signal === "SIGKILL" && aftermath === "kill";
        return "sent";
      },
    }, clock: { now: () => time, wait: async ms => { time += ms; } } });
    assert.ok(ready.ok);
    assert.equal((await manager.check(workspace)).ok, exists);
    assert.deepEqual(sent, expected);
    assert.ok(time <= 3000);
    if (aftermath !== "gone") assert.ok(time >= 2000);
  });
}

it("refuses symlinked or non-private workspace parents and does not follow a stale symlink", async (t) => {
  const root = await rootFor(t);
  const outside = await rootFor(t);
  const parent = join(root, "agy");
  await symlink(outside, parent);
  assert.deepEqual(await prepareAgyWorkspaces(root, port, deps()), refusal("workspace_unsafe"));
  await rm(parent);
  await mkdir(parent, rootMode);
  await chmod(parent, 0o770);
  assert.deepEqual(await prepareAgyWorkspaces(root, port, deps()), refusal("workspace_unsafe"));
  await chmod(parent, 0o700);
  const ready = await prepareAgyWorkspaces(root, port, deps());
  assert.ok(ready.ok);
  const old = await ready.value.create();
  assert.ok(old.ok);
  await ready.value.remove(old.value);
  await symlink(outside, dirname(old.value.cwd));
  assert.deepEqual(await prepareAgyWorkspaces(root, port, deps()), refusal("workspace_unsafe"));
  assert.deepEqual(await readdir(outside), []);
});

const evidenceWorkspace = async (t: TestContext) => {
  const root = await rootFor(t);
  const prepared = await prepareAgyWorkspaces(root, port, deps());
  assert.ok(prepared.ok);
  const created = await prepared.value.create();
  assert.ok(created.ok);
  cleanupFirst(t, () => prepared.value.remove(created.value));
  return { root, workspace: created.value, manager: prepared.value };
};

it("counts complete allow records and clears them on request", async (t) => {
  const { workspace, manager } = await evidenceWorkspace(t);
  const key = "a".repeat(64);
  await writeFile(workspace.evidencePath, `${key}\n`.repeat(2), { mode: 0o600 });
  assert.deepEqual(await manager.readEvidence(workspace, true), { status: "no_deny_record", allows: new Map([[key, 2]]) });
  assert.deepEqual(await manager.readEvidence(workspace), { status: "no_deny_record", allows: new Map() });
  await writeFile(workspace.evidencePath, key);
  assert.deepEqual(await manager.readEvidence(workspace), { status: "evidence_unavailable" });
});

for (const blockage of ["full allow file", "stale lock"]) it(`finds a denial with a ${blockage}`, async (t) => {
  const { workspace, manager } = await evidenceWorkspace(t);
  const { evidencePath } = workspace;
  if (blockage === "full allow file") await writeFile(evidencePath, "x".repeat(64 * 1024), { mode: 0o600 });
  else await writeFile(`${evidencePath}.lock`, "", { mode: 0o600 });
  await writeFile(join(dirname(evidencePath), "denied"), "", { mode: 0o600 });
  assert.deepEqual(await manager.readEvidence(workspace), { status: "deny_present" });
});

it("does not follow a link to evidence outside the evidence folder", async (t) => {
  const { root, workspace, manager } = await evidenceWorkspace(t);
  const outside = join(root, "outside.jsonl");
  await writeFile(outside, `${"b".repeat(64)}\n`, { mode: 0o600 });
  await symlink(outside, workspace.evidencePath);
  assert.deepEqual(await manager.readEvidence(workspace, true), { status: "evidence_unavailable" });
  assert.equal(await readFile(outside, "utf8"), `${"b".repeat(64)}\n`);
});
