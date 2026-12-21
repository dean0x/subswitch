import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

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
  const run = (input: string, name = bridge, path = evidence) => {
    const child = spawnSync(process.execPath, ["--import", tsx, entry, "--bridge", name, "--evidence", path], {
      cwd, input, encoding: "utf8", timeout: 2500, env: { PATH: "/usr/bin:/bin" },
    });
    assert.equal(child.status, 0, child.stderr);
    return child.stdout;
  };
  return { evidence, root, run };
};

it("allows only a tool from the bridge fixed in argv and records one line per decision", async (t) => {
  const { evidence, run } = await setup(t);
  const own = `mcp_${bridge}_readItem`;
  const other = "mcp_sszzzzzzzzzzzzzzzz_readItem";
  assert.equal(run(inputFor(own)), '{"decision":"allow"}\n');
  assert.equal(run(JSON.stringify({ toolCall: { name: other, args: { bridge, name: own } } })), `${JSON.stringify({ decision: "deny", reason })}\n`);
  assert.deepEqual((await readFile(evidence, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line)), [
    { decision: "allow", tool: own }, { decision: "deny", tool: other },
  ]);
  assert.equal((await lstat(evidence)).mode & 0o7777, 0o600);
});

it("denies bad JSON, oversized input, and a tool without a suffix", async (t) => {
  const { evidence, run } = await setup(t);
  for (const input of ["not JSON", "x".repeat(65537), inputFor(`mcp_${bridge}_`)]) {
    assert.equal(run(input), `${JSON.stringify({ decision: "deny", reason })}\n`);
  }
  assert.deepEqual((await readFile(evidence, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line)), [
    { decision: "deny", tool: "" }, { decision: "deny", tool: "" }, { decision: "deny", tool: `mcp_${bridge}_` },
  ]);
});

it("denies the legacy tool field and an MCP wrapper name with matching arguments", async (t) => {
  const { run } = await setup(t);
  const name = `mcp_${bridge}_readItem`;
  for (const input of [{ tool_name: name }, { toolCall: { name: "call_mcp_tool", args: { name } } }, { toolCall: [name] }]) {
    assert.equal(run(JSON.stringify(input)), `${JSON.stringify({ decision: "deny", reason })}\n`);
  }
});

it("cleans the recorded tool name and never writes the raw input or an agy call ID", async (t) => {
  const { evidence, run } = await setup(t);
  const name = "./a\n=\"é" + "z".repeat(70);
  assert.equal(run(JSON.stringify({ toolCall: { name, id: "FAKE-AGY", args: {} } })), `${JSON.stringify({ decision: "deny", reason })}\n`);
  assert.deepEqual(JSON.parse(await readFile(evidence, "utf8")), { decision: "deny", tool: `.a${"z".repeat(62)}` });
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
