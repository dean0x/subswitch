import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { agyAllowKey } from "../../src/agy-controls.js";
import { prepareAgyWorkspaces } from "../../src/agy-workspace.js";
import { hookFileFs } from "../helpers/agy-hook-files.js";

const bridge = "ssabcdefghijklmnop";
const reason = `Subswitch refused this agy tool (bridge ${bridge}).`;
const entry = fileURLToPath(new URL("../../src/agy-deny-hook.ts", import.meta.url));
const inputFor = (name: string) => JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name, args: {} } });
const tsx = createRequire(import.meta.url).resolve("tsx");
const setup = async (t: TestContext) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agy-hook-")));
  t.after(() => rm(root, { force: true, recursive: true }));
  const cwd = join(root, "cwd");
  await mkdir(cwd, { mode: 0o700 });
  await mkdir(join(root, "evidence"), { mode: 0o700 });
  const evidence = join(root, "evidence", "hook.jsonl");
  const argv = (name = bridge, path = evidence) => ["--import", tsx, entry, "--bridge", name, "--evidence", path];
  const options = { cwd, env: { PATH: "/usr/bin:/bin" } };
  const run = (input: string, name = bridge, path = evidence) => {
    const child = spawnSync(process.execPath, argv(name, path), { ...options, input, encoding: "utf8", timeout: 2500 });
    assert.equal(child.status, 0, child.stderr);
    return child.stdout;
  };
  return { evidence, root, run, start: () => spawn(process.execPath, argv(), { ...options, timeout: 2500 }) };
};

it("runs without sibling files and writes evidence that the workspace reads", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agy-standalone-hook-")));
  t.after(() => rm(root, { force: true, recursive: true }));
  const isolatedEntry = join(root, "hook.mts");
  await copyFile(entry, isolatedEntry);
  const prepared = await prepareAgyWorkspaces(root, 43210, { entryPath: isolatedEntry, fileFs: hookFileFs });
  assert.ok(prepared.ok);
  const manager = prepared.value;
  const created = await manager.create();
  assert.ok(created.ok);
  const workspace = created.value;
  try {
    const { cwd, bridgeName, evidencePath } = workspace;
    const run = (tool: string) => {
      const child = spawnSync(process.execPath, ["--import", tsx, isolatedEntry, "--bridge", bridgeName, "--evidence", evidencePath],
        { cwd, input: inputFor(tool), encoding: "utf8", timeout: 2500, env: { PATH: "/usr/bin:/bin" } });
      assert.equal(child.status, 0, child.stderr);
      return JSON.parse(child.stdout);
    };
    const name = `mcp_${bridgeName}_${"readItem".repeat(10)}`;
    assert.deepEqual(run(name), { decision: "allow" });
    assert.deepEqual(await manager.readEvidence(workspace), { status: "no_deny_record", allows: new Map([[agyAllowKey(name), 1]]) });
    assert.deepEqual(run("search_web"), { decision: "deny", reason: `Subswitch refused this agy tool (bridge ${bridgeName}).` });
    assert.deepEqual(await manager.readEvidence(workspace), { status: "deny_present" });
  } finally { assert.ok((await manager.remove(workspace)).ok); }
});

it("admits a near-limit input with worst-case JSON escapes", async (t) => {
  const { run } = await setup(t);
  const args = { text: "\0".repeat(Math.floor((256 * 1024 - 11) / 6)) };
  assert.equal(run(JSON.stringify({ toolCall: { name: `mcp_${bridge}_writeItem`, args } })), '{"decision":"allow"}\n');
});

it("denies a valid event over the hook input cap", async (t) => {
  const { run } = await setup(t);
  const args = { text: "\0".repeat(Math.ceil(2 * 1024 * 1024 / 6)) };
  assert.equal(run(JSON.stringify({ toolCall: { name: `mcp_${bridge}_writeItem`, args } })), `${JSON.stringify({ decision: "deny", reason })}\n`);
});

it("distinguishes long tool names with the same first 64 characters", async (t) => {
  const { evidence, run } = await setup(t);
  const prefix = `mcp_${bridge}_${"x".repeat(100)}`;
  for (const name of [`${prefix}a`, `${prefix}b`]) assert.equal(run(inputFor(name)), '{"decision":"allow"}\n');
  const [a, b] = (await readFile(evidence, "utf8")).trimEnd().split("\n");
  assert.notEqual(a, b);
});

it("replies deny and exits before 2.5 seconds with stdin still open", async (t) => {
  const { start } = await setup(t);
  const child = start();
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => { output += text; });
  child.stdin.on("error", () => {});
  child.stdin.write(inputFor(`mcp_${bridge}_readItem`));
  assert.deepEqual(await once(child, "close"), [0, null]);
  assert.equal(output, `${JSON.stringify({ decision: "deny", reason })}\n`);
});

for (const blockage of ["full allow file", "stale lock"]) it(`records a denial with a ${blockage}`, async (t) => {
  const { evidence, run } = await setup(t);
  if (blockage === "stale lock") await writeFile(`${evidence}.lock`, "", { mode: 0o600 });
  else {
    const record = JSON.stringify({ decision: "allow", tool: `mcp_${bridge}_TodoWrite` }) + "\n";
    await writeFile(evidence, record.repeat(Math.floor(65536 / record.length)), { mode: 0o600 });
  }
  assert.equal(run(inputFor("search_web")), `${JSON.stringify({ decision: "deny", reason })}\n`);
  assert.equal((await lstat(join(evidence, "..", "denied"))).size, 0);
});

// The hook receives the input as a JSON string in the worst escape case.
it("admits an escaped JSON representation of a 256 KiB input", async (t) => {
  const { run } = await setup(t);
  const args = "\0".repeat(256 * 1024);
  assert.equal(run(JSON.stringify({ toolCall: { name: `mcp_${bridge}_writeItem`, args } })), '{"decision":"allow"}\n');
});

it("permits only the fixed bridge and records its allowance and the denial", async (t) => {
  const { evidence, run } = await setup(t);
  const own = `mcp_${bridge}_readItem`;
  const other = "mcp_sszzzzzzzzzzzzzzzz_readItem";
  assert.equal(run(inputFor(own)), '{"decision":"allow"}\n');
  assert.equal(run(JSON.stringify({ toolCall: { name: other, args: { bridge, name: own } } })), `${JSON.stringify({ decision: "deny", reason })}\n`);
  assert.equal(await readFile(evidence, "utf8"), `${createHash("sha256").update(own).digest("hex")}\n`);
  assert.equal((await lstat(join(evidence, "..", "denied"))).mode & 0o7777, 0o600);
  assert.equal((await lstat(evidence)).mode & 0o7777, 0o600);
});

it("denies bad JSON, oversized input, and a tool without a suffix", async (t) => {
  const { evidence, run } = await setup(t);
  for (const input of ["not JSON", "x".repeat(2 * 1024 * 1024 + 1), inputFor(`mcp_${bridge}_`)]) {
    assert.equal(run(input), `${JSON.stringify({ decision: "deny", reason })}\n`);
  }
  assert.equal((await lstat(join(evidence, "..", "denied"))).size, 0);
  await assert.rejects(lstat(evidence), { code: "ENOENT" });
});

it("denies the legacy tool field and an MCP wrapper name with matching arguments", async (t) => {
  const { run } = await setup(t);
  const name = `mcp_${bridge}_readItem`;
  for (const input of [{ tool_name: name }, { toolCall: { name: "call_mcp_tool", args: { name } } }, { toolCall: [name] }]) {
    assert.equal(run(JSON.stringify(input)), `${JSON.stringify({ decision: "deny", reason })}\n`);
  }
});

it("records no tool name, raw input or call ID for a denial", async (t) => {
  const { evidence, run } = await setup(t);
  const name = "./a\n=\"é" + "z".repeat(70);
  assert.equal(run(JSON.stringify({ toolCall: { name, id: "FAKE-AGY", args: {} } })), `${JSON.stringify({ decision: "deny", reason })}\n`);
  assert.equal(await readFile(join(evidence, "..", "denied"), "utf8"), "");
  await assert.rejects(lstat(evidence), { code: "ENOENT" });
});

it("keeps a deny reply when the evidence file is full or a symbolic link", async (t) => {
  const { evidence, root, run } = await setup(t);
  const full = "x".repeat(65530);
  await writeFile(evidence, full, { mode: 0o600 });
  const input = inputFor("search_web");
  assert.equal(run(input), `${JSON.stringify({ decision: "deny", reason })}\n`);
  assert.equal(await readFile(evidence, "utf8"), full);
  await rm(evidence);
  const outside = join(root, "unchanged");
  await writeFile(outside, "untouched", { mode: 0o600 });
  await symlink(outside, evidence);
  assert.equal(run(input), `${JSON.stringify({ decision: "deny", reason })}\n`);
  assert.equal(await readFile(outside, "utf8"), "untouched");
});

it("denies a hook with malformed argv and makes no evidence file", async (t) => {
  const { evidence, run } = await setup(t);
  const name = `mcp_${bridge}_readItem`;
  assert.equal(run(inputFor(name), `${bridge}\n`), '{"decision":"deny","reason":"Subswitch refused this agy tool."}\n');
  await assert.rejects(lstat(evidence), { code: "ENOENT" });
});

it("refuses an evidence argument outside the workspace evidence folder", async (t) => {
  const { root, run } = await setup(t);
  const outside = join(root, "log.jsonl");
  const input = inputFor(`mcp_${bridge}_readItem`);
  assert.equal(run(input, bridge, outside), '{"decision":"deny","reason":"Subswitch refused this agy tool."}\n');
  await assert.rejects(lstat(outside), { code: "ENOENT" });
});
