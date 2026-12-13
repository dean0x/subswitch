import assert from "node:assert/strict";
import fs, { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { it, type TestContext } from "node:test";
import { CursorRegistry, registeredRunner } from "../../src/cursor-registry.js";
import type { CursorArgv, CursorProcess, CursorRunner, WorkspaceDir } from "../../src/cursor-runner.js";
import { prepareCursorWorkspaces } from "../../src/cursor-workspace.js";
import { err, ok, type Result } from "../../src/result.js";

const port = 3210;
const uuid = "12345678-1234-4234-8234-123456789abc";
const contents = { systemText: "first system text", toolFileJson: '[{"name":"first"}]' };
const nextContents = { systemText: "second system text", toolFileJson: '[{"name":"second"}]' };
const unsafe = err("state_folder");

const value = <T>(result: Result<T, string>): T => {
  assert.ok(result.ok, result.ok ? undefined : result.error);
  return result.value;
};

const setup = async (t: TestContext) => {
  const root = await mkdtemp(join(tmpdir(), "cursor-workspace-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, "state");
  const entryPath = join(root, "cursor-mcp.js");
  await mkdir(state, { mode: 0o700 });
  await writeFile(entryPath, "// MCP entry for the test\n", { mode: 0o600 });
  return { root, state, entryPath, prepare: () => prepareCursorWorkspaces(state, port, { entryPath }) };
};

const makeRegistry = (removeWorkspace: (workspace: WorkspaceDir) => void | Promise<void>, maxConcurrentRuns = 2) =>
  new CursorRegistry({ maxConcurrentRuns, removeWorkspace, conversations: { closeAll: () => {} },
    usage: { flush: () => {} } });

const fixture = async (t: TestContext) => {
  const f = await setup(t);
  const owner = value(await f.prepare());
  const registry = makeRegistry(owner.remove);
  return { ...f, owner, registry, create: async () => value(await owner.create(registry)) };
};

const pathMode = async (path: string): Promise<number> => (await lstat(path)).mode & 0o7777;
const missing = (path: string): Promise<void> => assert.rejects(lstat(path), { code: "ENOENT" });

it("makes a private workspace and config pair with private complete files", async (t) => {
  const f = await fixture(t);
  const workspace = await f.create();
  assert.match(workspace.cwd.slice(join(f.state, "cursor", "3210").length), /^\/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/);
  assert.equal(workspace.configDir, workspace.cwd.replace("/cursor/", "/cursor-config/"));
  assert.deepEqual(await f.owner.writeRunFiles(workspace, f.registry, contents), ok(undefined));
  for (const path of ["cursor", "cursor/3210", "cursor-config", "cursor-config/3210", "cursor-config/3210/cli", "cursor-cwd"]) {
    assert.equal(await pathMode(join(f.state, path)), 0o700);
  }
  for (const path of [workspace.cwd, workspace.configDir, join(workspace.cwd, ".cursor")]) {
    assert.equal(await pathMode(path), 0o700);
  }
  for (const file of [".cursor/cli.json", ".cursor/mcp.json", "AGENTS.md", "tools.json"]) {
    assert.equal(await pathMode(join(workspace.cwd, file)), 0o600);
  }
  assert.deepEqual((await readdir(workspace.cwd)).sort(), [".cursor", "AGENTS.md", "tools.json"]);
  assert.deepEqual((await readdir(join(workspace.cwd, ".cursor"))).sort(), ["cli.json", "mcp.json"]);
});

it("writes the exact permissions and a byte-stable MCP config, and replaces input files each turn", async (t) => {
  const f = await fixture(t);
  const workspace = await f.create();
  value(await f.owner.writeRunFiles(workspace, f.registry, contents));
  const cli = join(workspace.cwd, ".cursor", "cli.json");
  const mcp = join(workspace.cwd, ".cursor", "mcp.json");
  const agents = join(workspace.cwd, "AGENTS.md");
  const tools = join(workspace.cwd, "tools.json");
  assert.equal(await readFile(cli, "utf8"), '{"permissions":{"allow":["Mcp(subswitch_cursor_bridge:*)"],"deny":["Shell(*)","Read(**)","Write(**)","WebFetch(*)","Mcp(*)"]}}');
  const config = await readFile(mcp, "utf8");
  const configInode = (await lstat(mcp)).ino;
  const firstInode = (await lstat(agents)).ino;
  assert.deepEqual(JSON.parse(config), { mcpServers: { subswitch_cursor_bridge: {
    command: process.execPath, args: [f.entryPath, tools],
  } } });
  assert.equal(await readFile(agents, "utf8"), contents.systemText);
  assert.equal(await readFile(tools, "utf8"), contents.toolFileJson);
  value(await f.owner.writeRunFiles(workspace, f.registry, nextContents));
  assert.equal(await readFile(agents, "utf8"), nextContents.systemText);
  assert.equal(await readFile(tools, "utf8"), nextContents.toolFileJson);
  assert.notEqual((await lstat(agents)).ino, firstInode);
  assert.equal(await readFile(mcp, "utf8"), config);
  assert.equal((await lstat(mcp)).ino, configInode);
});

for (const [file, kind] of [["AGENTS.md", "symlink"], ["tools.json", "private file"],
  [".cursor/cli.json", "hard link"], [".cursor/mcp.json", "symlink"]] as const) {
  it(`refuses a foreign ${kind} at ${file} without a write through it`, async (t) => {
    const f = await fixture(t);
    const workspace = await f.create();
    const target = join(f.root, "keep.txt");
    const path = join(workspace.cwd, file);
    await writeFile(target, "keep", { mode: 0o600 });
    if (kind === "symlink") await symlink(target, path);
    else if (kind === "hard link") await link(target, path);
    else await writeFile(path, "keep", { mode: 0o600 });
    const before = await lstat(path);
    assert.deepEqual(await f.owner.writeRunFiles(workspace, f.registry, contents), unsafe);
    assert.equal(await readFile(path, "utf8"), "keep");
    assert.equal(await readFile(target, "utf8"), "keep");
    assert.equal((await lstat(path)).ino, before.ino);
  });
}

it("refuses a foreign file swapped into a published path before resume", async (t) => {
  const f = await fixture(t);
  const workspace = await f.create();
  value(await f.owner.writeRunFiles(workspace, f.registry, contents));
  const tools = join(workspace.cwd, "tools.json");
  await rename(tools, join(workspace.cwd, "previous.json"));
  await writeFile(tools, "keep", { mode: 0o600 });
  assert.deepEqual(await f.owner.writeRunFiles(workspace, f.registry, nextContents), unsafe);
  assert.equal(await readFile(tools, "utf8"), "keep");
  assert.equal(await readFile(join(workspace.cwd, "AGENTS.md"), "utf8"), contents.systemText);
});

it("refuses edits to the published MCP config before resume", async (t) => {
  const f = await fixture(t);
  const workspace = await f.create();
  value(await f.owner.writeRunFiles(workspace, f.registry, contents));
  await writeFile(join(workspace.cwd, ".cursor", "mcp.json"), "other config");
  assert.deepEqual(await f.owner.writeRunFiles(workspace, f.registry, nextContents), unsafe);
});

it("enforces byte caps before it writes files", async (t) => {
  const f = await fixture(t);
  const workspace = await f.create();
  const tooLarge = err("input_over_cap");
  const agents = "é".repeat(524_288);
  const tools = `"${"x".repeat(4_194_302)}"`;
  assert.deepEqual(await f.owner.writeRunFiles(workspace, f.registry, { ...contents, systemText: `${agents}é` }), tooLarge);
  assert.deepEqual(await f.owner.writeRunFiles(workspace, f.registry, { ...contents, toolFileJson: `${tools} ` }), tooLarge);
  await missing(join(workspace.cwd, "AGENTS.md"));
  assert.deepEqual(await f.owner.writeRunFiles(workspace, f.registry, { systemText: agents, toolFileJson: tools }), ok(undefined));
});

it("sweeps only the current port without following links or removing the CLI config", async (t) => {
  const f = await setup(t);
  const stale = [`cursor/3210/${uuid}/extra`, "cursor/3210/old-folder", `cursor-config/3210/${uuid}`];
  const kept = [`cursor/3211/${uuid}`, `cursor-config/3211/${uuid}`, "cursor-cwd", "cursor-config/3210/cli",
    "cursor-config/3210/other"] as const;
  for (const path of [...stale, ...kept]) await mkdir(join(f.state, path), { mode: 0o700, recursive: true });
  await writeFile(join(f.state, "cursor-config/3210/cli", "keep"), "persistent");
  await symlink(join(f.state, kept[0]), join(f.state, "cursor/3210/link"));
  await symlink(join(f.state, kept[1]), join(f.state, "cursor-config/3210/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"));
  assert.equal((await f.prepare()).ok, true);
  for (const path of stale) await missing(join(f.state, path));
  for (const path of kept) assert.equal((await lstat(join(f.state, path))).isDirectory(), true);
  assert.equal(await readFile(join(f.state, "cursor-config/3210/cli", "keep"), "utf8"), "persistent");
});

it("preserves the existing pair on takeover but still removes the pair it owns", async (t) => {
  const f = await fixture(t);
  const existing = await f.create();
  const child = value(await prepareCursorWorkspaces(f.state, port, { entryPath: f.entryPath, sweep: () => false }));
  const own = value(await child.create(makeRegistry(child.remove)));
  await child.remove(own);
  await missing(own.cwd);
  await missing(own.configDir);
  assert.equal((await lstat(existing.cwd)).isDirectory(), true);
  assert.equal((await lstat(existing.configDir)).isDirectory(), true);
});

it("preserves the workspace and config if a pending sweep loses permission during its scan", async (t) => {
  const f = await fixture(t);
  const existing = await f.create();
  let sweep = true;
  const opendir = fs.opendir;
  const scan = t.mock.method(fs, "opendir", async (...args: Parameters<typeof opendir>) => {
    const dir = await opendir(...args);
    sweep = false;
    return dir;
  });
  syncBuiltinESMExports();
  try {
    assert.ok((await prepareCursorWorkspaces(f.state, port, { entryPath: f.entryPath, sweep: () => sweep })).ok);
  } finally {
    scan.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(sweep, false);
  assert.equal((await lstat(existing.cwd)).isDirectory(), true);
  assert.equal((await lstat(existing.configDir)).isDirectory(), true);
});

for (const folder of ["", "cursor-cwd", "cursor/3210", "cursor-config/3210/cli"]) {
  it(`fails closed for a nonprivate ${folder || "state folder"} before sweep`, async (t) => {
    const f = await setup(t);
    const stale = join(f.state, "cursor", "3210", uuid);
    const path = join(f.state, folder);
    await mkdir(stale, { recursive: true, mode: 0o700 });
    await mkdir(path, { recursive: true, mode: 0o700 });
    await chmod(path, 0o755);
    assert.deepEqual(await f.prepare(), unsafe);
    assert.equal((await lstat(stale)).isDirectory(), true);
  });
}

it("refuses a symlink in a workspace folder path before it writes", async (t) => {
  const f = await fixture(t);
  const workspace = await f.create();
  const linkPath = join(workspace.cwd, ".cursor");
  await rm(linkPath, { recursive: true });
  await symlink(f.root, linkPath);
  assert.deepEqual(await f.owner.writeRunFiles(workspace, f.registry, contents), unsafe);
  await missing(join(f.root, "cli.json"));
});

it("removes an unadopted pair on request cleanup and on shutdown, and shares the adopter's remover", async (t) => {
  const f = await fixture(t);
  const dropped = await f.create();
  const adopted = await f.create();
  f.registry.adoptWorkspace(adopted);
  await f.registry.removeWorkspace(dropped);
  const left = await f.create();
  await f.registry.closeAll(1000);
  assert.equal((await lstat(adopted.cwd)).isDirectory(), true);
  await f.owner.remove(adopted);
  await f.owner.remove(adopted);
  for (const pair of [dropped, left, adopted]) {
    await missing(pair.cwd);
    await missing(pair.configDir);
  }
});

it("rolls back a pair if the registry refuses to track it", async (t) => {
  const f = await fixture(t);
  const registry = makeRegistry(f.owner.remove, 1);
  const first = value(await f.owner.create(registry));
  assert.deepEqual(await f.owner.create(registry), err("concurrent_runs_exceeded"));
  assert.deepEqual(await readdir(join(f.state, "cursor", "3210")), [uuidPart(first.cwd)]);
  assert.deepEqual((await readdir(join(f.state, "cursor-config", "3210"))).sort(), [uuidPart(first.cwd), "cli"].sort());
});

const uuidPart = (path: string): string | undefined => path.split("/").at(-1);

it("does not write or make a new workspace after the registry closes", async (t) => {
  const f = await fixture(t);
  const workspace = await f.create();
  f.registry.adoptWorkspace(workspace);
  await f.registry.closeAll(1000);
  const closed = err("relay_shutting_down");
  assert.deepEqual(await f.owner.create(f.registry), closed);
  assert.deepEqual(await f.owner.writeRunFiles(workspace, f.registry, contents), closed);
  await missing(join(workspace.cwd, "AGENTS.md"));
  assert.deepEqual(await readdir(join(f.state, "cursor", "3210")), [uuidPart(workspace.cwd)]);
});

it("refuses an absent built entry without workspace writes", async (t) => {
  const f = await fixture(t);
  await rm(f.entryPath);
  assert.deepEqual(await f.owner.create(f.registry), err("mcp_entry_missing"));
  assert.deepEqual(await readdir(join(f.state, "cursor", "3210")), []);
});

const fakeEnable = () => {
  const starts: CursorArgv[] = [];
  const exits: Array<(code: number) => void> = [];
  let stops = 0;
  const runner: CursorRunner = { start: (form) => {
    starts.push(form);
    const stdout = new PassThrough();
    const exited: CursorProcess["exited"] = new Promise((resolve) => exits.push((code) => {
      stdout.end();
      resolve(ok({ code, signal: null }));
    }));
    return ok({ stdout, exited, stdin: new PassThrough(), stderr: Promise.resolve(ok(Buffer.alloc(0))),
      killGroup: () => { stops++; } });
  } };
  return { runner, starts, exits, get stops() { return stops; } };
};

it("enables once per workspace and does not repeat enable on resume", async (t) => {
  const f = await fixture(t);
  const workspace = await f.create();
  const child = fakeEnable();
  const runner = registeredRunner(child.runner, f.registry);
  value(await f.owner.writeRunFiles(workspace, f.registry, contents));
  const one = f.owner.enable(workspace, runner, 1000);
  const two = f.owner.enable(workspace, runner, 1000);
  child.exits[0]?.(0);
  assert.deepEqual(await Promise.all([one, two]), [ok(undefined), ok(undefined)]);
  value(await f.owner.writeRunFiles(workspace, f.registry, nextContents));
  assert.deepEqual(await f.owner.enable(workspace, runner, 1000), ok(undefined));
  assert.deepEqual(child.starts, [{ kind: "mcp-enable", workspace }]);
});

it("can enable independent workspace config folders at the same time", async (t) => {
  const f = await fixture(t);
  const first = await f.create();
  const second = await f.create();
  value(await f.owner.writeRunFiles(first, f.registry, contents));
  value(await f.owner.writeRunFiles(second, f.registry, contents));
  const child = fakeEnable();
  const runner = registeredRunner(child.runner, f.registry);
  const pending = [f.owner.enable(first, runner, 1000), f.owner.enable(second, runner, 1000)];
  assert.deepEqual(child.starts, [{ kind: "mcp-enable", workspace: first }, { kind: "mcp-enable", workspace: second }]);
  child.exits[0]?.(0);
  child.exits[1]?.(0);
  assert.deepEqual(await Promise.all(pending), [ok(undefined), ok(undefined)]);
});

it("returns the fixed preflight error for failed or timed-out enable and never retries it", async (t) => {
  const f = await fixture(t);
  const child = fakeEnable();
  const runner = registeredRunner(child.runner, f.registry);
  const first = await f.create();
  const second = await f.create();
  value(await f.owner.writeRunFiles(first, f.registry, contents));
  value(await f.owner.writeRunFiles(second, f.registry, contents));
  const refused = err("preflight_failed");
  const failed = f.owner.enable(first, runner, 1000);
  child.exits[0]?.(1);
  assert.deepEqual(await failed, refused);
  assert.deepEqual(await f.owner.enable(first, runner, 1000), refused);
  const timedOut = f.owner.enable(second, runner, 10);
  assert.deepEqual(await timedOut, refused);
  assert.equal(child.starts.length, 2);
  assert.equal(child.stops, 1);
  child.exits[1]?.(1);
});
