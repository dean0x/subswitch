import assert from "node:assert/strict";
import { constants, lstatSync, realpathSync } from "node:fs";
import { access, chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it, type TestContext } from "node:test";
import { prepareAgyWorkspaces, type AgyWorkspaceOptions } from "../../src/agy-workspace.js";
import { err } from "../../src/result.js";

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
  hookFormat: "argv",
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

it("refuses startup before workspace writes when the production hook format is unknown", async (t) => {
  const root = await rootFor(t);
  assert.deepEqual(await prepareAgyWorkspaces(root, port), refusal("hook_format_unknown"));
  assert.deepEqual(await readdir(root), []);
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
    hooks: { PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: [node, entry, "--bridge", bridgeName, "--evidence", evidencePath] }] }] },
  });
  const modes = [dirname(cwd), dirname(evidencePath), cwd, dirname(hook), hook].map((path) => lstatSync(path).mode & 0o7777);
  assert.deepEqual(modes, [0o700, 0o700, 0o500, 0o500, 0o400]);
  assert.equal((await prepared.value.check(first.value)).ok, true);
  if (process.getuid?.() !== 0) await assert.rejects(access(cwd, constants.W_OK), { code: "EACCES" });
  await chmod(hook, 0o600);
  await writeFile(hook, "{}");
  await chmod(hook, 0o400);
  assert.deepEqual(await prepared.value.check(first.value), refusal("workspace_unsafe"));
  assert.equal((await prepared.value.remove(first.value)).ok, true);
  await assert.rejects(lstat(cwd), { code: "ENOENT" });
});

it("writes only single-quoted arguments for the shell test format", async (t) => {
  const root = await rootFor(t);
  const prepared = await prepareAgyWorkspaces(root, port, { ...deps(), hookFormat: "shell" });
  assert.ok(prepared.ok);
  const created = await prepared.value.create();
  assert.ok(created.ok);
  cleanupFirst(t, () => prepared.value.remove(created.value));
  const { cwd, bridgeName, evidencePath } = created.value;
  assert.match(await readFile(join(cwd, ".agents", "hooks.json"), "utf8"), /'\/test\/bin\/node' '\/test\/bin\/agy-deny-hook\.js' '--bridge' 'ss[a-z2-7]{16}' '--evidence' '/);
  assert.deepEqual(JSON.parse(await readFile(join(cwd, ".agents", "hooks.json"), "utf8")), {
    hooks: { PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: `'${node}' '${entry}' '--bridge' '${bridgeName}' '--evidence' '${evidencePath}'` }] }] },
  });
});

for (const value of ["space here", "quote'", "$dollar", "semi;colon", "new\nline", "..", "", "."]) {
  it(`refuses unsafe hook argument segment ${JSON.stringify(value)} in both test formats`, async (t) => {
    const root = await rootFor(t);
    for (const hookFormat of ["argv", "shell"] as const) {
      assert.deepEqual(await prepareAgyWorkspaces(root, port, { ...deps(`/test/${value}/hook.js`), hookFormat }), refusal("hook_path_unsafe"));
      assert.deepEqual(await prepareAgyWorkspaces(root, port, { ...deps(entry, `/test/${value}/node`), hookFormat }), refusal("hook_path_unsafe"));
    }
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
