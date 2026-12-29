import assert from "node:assert/strict";
import { chmodSync, closeSync, lstatSync, openSync, rmSync } from "node:fs";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  prepareAcpWorkspaces, type AcpWorkspaceOptions, type AcpWorkspaceProfile,
} from "../../src/acp-workspace.js";
import { err, ok } from "../../src/result.js";

const port = 41203;
const refusal = <C extends string>(cause: C) => err({ code: "controls_unavailable", cause } as const);
const unsafe = refusal("workspace_unsafe");
const changed = refusal("sample_file_changed");
const blocked = refusal("sample_control_missing");
type Cause = "sample_control_missing" | "sample_file_changed";
interface Workspace { readonly root: string; readonly bridgeName: string }
const folders = [
  { path: "cwd", mode: 0o500 }, { path: "cwd/config", mode: 0o500 }, { path: "data", mode: 0o700 },
] as const;
const configPath = (root: string) => join(root, "cwd", "config", "settings");
const toolsPath = (root: string) => join(root, "tools");
const portPath = (state: string) => join(state, "sample", String(port));
const mode = (path: string) => lstatSync(path).mode & 0o7777;
const pass = () => ok(undefined);

const profileFor = (checks: { stage?: "prepare" | "state" | "create" | "check" } = {}): AcpWorkspaceProfile<Workspace, Cause> => ({
  providerFolder: "sample",
  folders,
  contentMismatch: "sample_file_changed",
  prepare: () => checks.stage === "prepare" ? blocked : ok({
    checkState: () => checks.stage === "state" ? blocked : pass(),
    createWorkspace: (root, bridgeName) => checks.stage === "create" ? blocked : ok({ root, bridgeName }),
    check: () => checks.stage === "check" ? blocked : pass(),
    pinnedFiles: (root, workspace, tools) => ok([
      { path: configPath(root), content: Buffer.from(`name=${workspace.bridgeName}`) },
      { path: toolsPath(root), content: Buffer.from(tools.join("\n")) },
    ]),
  }),
});

const stateFor = async (t: TestContext) => {
  const state = await realpath(await mkdtemp(join(tmpdir(), "acp-workspace-")));
  t.after(async () => {
    if ((await readdir(state)).includes("sample")) {
      for (const entry of await readdir(portPath(state), { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        for (const folder of folders) await chmod(join(portPath(state), entry.name, folder.path), 0o700);
      }
    }
    await rm(state, { recursive: true, force: true });
  });
  return state;
};

const prepare = async (state: string, profile = profileFor(), options: AcpWorkspaceOptions = {}) => {
  const prepared = await prepareAcpWorkspaces(state, port, profile, options);
  assert.ok(prepared.ok, JSON.stringify(prepared));
  return prepared.value;
};

const create = async (maker: Awaited<ReturnType<typeof prepare>>) => {
  const created = await maker.create(["one", "two"]);
  assert.ok(created.ok, JSON.stringify(created));
  return created.value;
};

const fixture = async (t: TestContext, profile = profileFor()) => {
  const state = await stateFor(t);
  const maker = await prepare(state, profile);
  const workspace = await create(maker);
  return { state, maker, workspace };
};

it("writes pinned files and locks the private folders for each workspace", async (t) => {
  const { state, maker, workspace } = await fixture(t);
  const other = await create(maker);
  assert.match(workspace.bridgeName, /^ss[a-z2-7]{16}$/);
  assert.notEqual(other.bridgeName, workspace.bridgeName);
  assert.notEqual(other.root, workspace.root);
  assert.match(workspace.root.slice(portPath(state).length + 1), /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  assert.deepEqual([workspace.root, join(workspace.root, "cwd"), join(workspace.root, "cwd/config"),
    join(workspace.root, "data"), configPath(workspace.root), toolsPath(workspace.root)].map(mode),
    [0o700, 0o500, 0o500, 0o700, 0o400, 0o400]);
  assert.equal(await readFile(configPath(workspace.root), "utf8"), `name=${workspace.bridgeName}`);
  assert.equal(await readFile(toolsPath(workspace.root), "utf8"), "one\ntwo");
  assert.deepEqual(await maker.check(workspace), pass());
  assert.deepEqual(await maker.remove(workspace), pass());
  assert.deepEqual(await readdir(portPath(state)), [other.root.slice(portPath(state).length + 1)]);
});

for (const stage of ["prepare", "state"] as const) it(`refuses a failed ${stage} check before it makes folders`, async (t) => {
  const state = await stateFor(t);
  assert.deepEqual(await prepareAcpWorkspaces(state, port, profileFor({ stage })), blocked);
  assert.deepEqual(await readdir(state), []);
});

it("refuses a failed provider check first at create and check", async (t) => {
  const checks: Parameters<typeof profileFor>[0] = {};
  const { state, maker, workspace } = await fixture(t, profileFor(checks));
  await chmod(portPath(state), 0o750);
  checks.stage = "create";
  assert.deepEqual(await maker.create(), blocked);
  checks.stage = "check";
  assert.deepEqual(await maker.check(workspace), blocked);
});

for (const parent of ["state", "provider", "port"] as const) it(`refuses an unsafe ${parent} parent at create and check`, async (t) => {
  const { state, maker, workspace } = await fixture(t);
  const path = parent === "state" ? state : parent === "provider" ? join(state, "sample") : portPath(state);
  await chmod(path, 0o750);
  assert.deepEqual(await maker.create(), unsafe);
  assert.deepEqual(await maker.check(workspace), unsafe);
});

it("checks the final mode of each folder before it returns a workspace", async (t) => {
  const state = await stateFor(t);
  const profile = profileFor();
  const maker = await prepare(state, { ...profile, prepare: () => {
    const controls = profile.prepare();
    assert.ok(controls.ok);
    return ok({ ...controls.value, pinnedFiles: (root, workspace, tools) => {
      chmodSync(join(root, "data"), 0o500);
      return controls.value.pinnedFiles(root, workspace, tools);
    } });
  } });
  assert.deepEqual(await maker.create(), unsafe);
  assert.deepEqual(await readdir(portPath(state)), []);
});

it("checks folder modes again before use", async (t) => {
  const { maker, workspace } = await fixture(t);
  await chmod(join(workspace.root, "cwd", "config"), 0o700);
  assert.deepEqual(await maker.check(workspace), unsafe);
});

for (const [label, content] of [["same-size", "ONE\nTWO"], ["different-size", "other"]] as const) {
  it(`refuses ${label} changes to pinned content`, async (t) => {
    const { maker, workspace } = await fixture(t);
    const path = toolsPath(workspace.root);
    await chmod(path, 0o600);
    await writeFile(path, content);
    await chmod(path, 0o400);
    assert.deepEqual(await maker.check(workspace), changed);
  });
}

for (const [kind, makeLink] of [["symbolic", symlink], ["hard", link]] as const) {
  it(`refuses a pinned file with a ${kind} link`, async (t) => {
    const { state, maker, workspace } = await fixture(t);
    const outside = join(state, "outside");
    const path = toolsPath(workspace.root);
    await writeFile(outside, await readFile(path), { mode: 0o400 });
    await rm(path);
    await makeLink(outside, path);
    assert.deepEqual(await maker.check(workspace), unsafe);
  });
}

it("removes a partial workspace when it can not write all the pinned files", async (t) => {
  const state = await stateFor(t);
  const profile = profileFor();
  const maker = await prepare(state, { ...profile, prepare: () => {
    const controls = profile.prepare();
    assert.ok(controls.ok);
    return ok({ ...controls.value, pinnedFiles: (root, workspace, tools) => {
      const files = controls.value.pinnedFiles(root, workspace, tools);
      assert.ok(files.ok);
      const path = toolsPath(root);
      closeSync(openSync(path, "wx"));
      return files;
    } });
  } });
  assert.deepEqual(await maker.create(), unsafe);
  assert.deepEqual(await readdir(portPath(state)), []);
});

it("does not check or remove a copy or a workspace from another maker", async (t) => {
  const { state, maker, workspace } = await fixture(t);
  const other = await prepare(state, profileFor(), { sweep: () => false });
  for (const [owner, unowned] of [[maker, { ...workspace }], [other, workspace]] as const) {
    assert.deepEqual(await owner.check(unowned), unsafe);
    assert.deepEqual(await owner.remove(unowned), unsafe);
  }
  assert.deepEqual(await maker.check(workspace), pass());
});

const group = 50013;
const identity = "Thu Jan  1 00:00:00 2026";
const record = `${group}\n${identity}\n`;

for (const [label, start, self, pending, expected] of [
  ["another start time", "different", 42, false, [0]],
  ["its own group", identity, group, false, []],
  ["a pending start", identity, 42, true, []],
] as const) it(`keeps a folder with ${label} and sends no stop signal`, async (t) => {
  const { state, workspace, maker } = await fixture(t);
  assert.deepEqual(await maker.markPending(workspace), pass());
  if (!pending) assert.deepEqual(await maker.markStarted(workspace, group, identity), pass());
  assert.equal(await readFile(join(workspace.root, "acp-owner"), "utf8"), pending ? "pending\n" : record);
  assert.equal(mode(join(workspace.root, "acp-owner")), 0o600);
  const signals: (NodeJS.Signals | 0)[] = [];
  await prepare(state, profileFor(), { processes: {
    groupId: async () => self,
    startTime: async () => ok(start),
    signalGroup: (pid, signal) => {
      assert.equal(pid, group);
      signals.push(signal);
      return signal === 0 ? "sent" : "gone";
    },
  } });
  assert.deepEqual(signals, expected);
  assert.deepEqual(await maker.check(workspace), pass());
});

it("refuses a scan above the entry cap without removing a stale folder", async (t) => {
  const { state, maker, workspace } = await fixture(t);
  for (let i = 0; i < 8192; i++) closeSync(openSync(join(portPath(state), `file-${i}`), "wx"));
  assert.deepEqual(await prepareAcpWorkspaces(state, port, profileFor(), {
    clock: { now: () => 0, wait: async () => {} },
  }), unsafe);
  assert.deepEqual(await maker.check(workspace), pass());
});

it("does not send a stop signal when the sweep budget expires during the identity check", async (t) => {
  const { state, workspace, maker } = await fixture(t);
  await writeFile(join(workspace.root, "acp-owner"), record, { mode: 0o600 });
  let now = 0;
  const signals: (NodeJS.Signals | 0)[] = [];
  await prepare(state, profileFor(), {
    sweepBudgetMs: 250,
    clock: { now: () => now, wait: async (ms) => { now += ms; } },
    processes: {
      groupId: async () => 42,
      startTime: async () => { now = 250; return ok(identity); },
      signalGroup: (_pid, signal) => { signals.push(signal); return signal === 0 ? "sent" : "gone"; },
    },
  });
  assert.deepEqual(signals, [0]);
  assert.deepEqual(await maker.check(workspace), pass());
});

it("returns at the real sweep deadline even if the group query is still pending", async (t) => {
  const { state, workspace, maker } = await fixture(t);
  await writeFile(join(workspace.root, "acp-owner"), record, { mode: 0o600 });
  const controller = new AbortController();
  let released = false;
  const groupId = t.mock.fn(async () => {
    await delay(1000, undefined, { signal: controller.signal });
    released = true;
    return 42;
  });
  const signalGroup = t.mock.fn(() => "gone" as const);
  try {
    await prepare(state, profileFor(), {
      sweepBudgetMs: 100,
      clock: { now: () => 0, wait: async () => {} },
      processes: { groupId, startTime: async () => ok(identity), signalGroup },
    });
    assert.equal(groupId.mock.callCount(), 1);
    assert.equal(released, false);
  } finally { controller.abort(); }
  assert.equal(signalGroup.mock.callCount(), 0);
  assert.deepEqual(await maker.check(workspace), pass());
});

it("does not sweep other command folders when it prepares a command", async (t) => {
  const state = await stateFor(t);
  await prepare(state);
  const make = () => prepareAcpWorkspaces(state, "commands", profileFor());
  const first = await make();
  assert.ok(first.ok, "command folders must not need a port");
  const workspace = await create(first.value);
  try {
    assert.equal(await realpath(join(workspace.root, "..")), join(state, "sample", "commands"));
    assert.ok((await make()).ok);
    assert.deepEqual(await first.value.check(workspace), pass());
  } finally { await first.value.remove(workspace); }
});

it("sweeps only the chosen provider and port", async (t) => {
  const { state, workspace } = await fixture(t);
  const sibling = join(state, "sample", String(port + 1), workspace.root.slice(portPath(state).length + 1));
  await mkdir(sibling, { recursive: true, mode: 0o700 });
  await prepare(state);
  await assert.rejects(lstat(workspace.root), { code: "ENOENT" });
  assert.ok((await lstat(sibling)).isDirectory());
});

it("goes on when the owner of a folder removes it during the scan", async (t) => {
  const { state, workspace } = await fixture(t);
  let calls = 0;
  const sweep = () => {
    // The fourth call comes after the scan read the folder name.
    if (++calls === 4) {
      for (const folder of folders) chmodSync(join(workspace.root, folder.path), 0o700);
      rmSync(workspace.root, { recursive: true });
    }
    return true;
  };
  await prepare(state, profileFor(), { sweep });
  assert.ok(calls >= 4);
  await assert.rejects(lstat(workspace.root), { code: "ENOENT" });
});
