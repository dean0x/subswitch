import assert from "node:assert/strict";
import { once } from "node:events";
import { copyFile, lstat, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { agyAllowKey, agyBridgeKey, agyHookRefusal } from "../../src/agy-controls.js";
import { absent, ALLOW, denial, entry, inputFor, setup } from "../helpers/agy-deny-hook.js";

// A public recording has the folder of hooks.json as the work folder. The hook must not depend on it.
for (const [label, folder] of [
  ["session folder", (cwd: string) => cwd],
  [".agents folder", (cwd: string) => join(cwd, ".agents")],
  ["home folder", () => homedir()],
  ["session folder below a link", (_cwd: string, linked: string) => linked],
  [".agents folder below a link", (_cwd: string, linked: string) => join(linked, ".agents")],
] as const) it(`answers in the ${label}`, async (t) => {
  const { state, root, cwd, bridge, evidence, reason, run } = await setup(t);
  const link = join(state, "link");
  await symlink(root, link);
  const at = { folder: folder(cwd, join(link, "cwd")) };
  assert.equal(run(inputFor(`mcp_${bridge}_readItem`), at), ALLOW);
  assert.equal(await readFile(evidence, "utf8"), `${agyBridgeKey(bridge, "readItem")}\n`);
  assert.equal(run(inputFor("search_web"), at), denial(reason));
});

it("runs without sibling files and writes evidence that the workspace reads", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "agy-standalone-hook-")));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const isolatedEntry = join(dir, "hook.mts");
  await copyFile(entry, isolatedEntry);
  const { manager, workspace, bridge, reason, run } = await setup(t, isolatedEntry);
  assert.equal(run(inputFor(`mcp_${bridge}_readItem`)), ALLOW);
  assert.deepEqual(await manager.readEvidence(workspace), { status: "no_deny_record", allows: new Map([[agyBridgeKey(bridge, "readItem"), 1]]) });
  assert.equal(run(inputFor("search_web")), denial(reason));
  assert.deepEqual(await manager.readEvidence(workspace), { status: "deny_present" });
});

it("names unreadable input in its own refusal text", async (t) => {
  const { bridge, evidence, marker, run } = await setup(t);
  const name = `mcp_${bridge}_readItem`;
  const oversized = inputFor(`mcp_${bridge}_writeItem`, { text: "\0".repeat(Math.ceil(2 * 1024 * 1024 / 6)) });
  for (const input of ["", "not JSON", "x".repeat(2 * 1024 * 1024 + 1), oversized, JSON.stringify({ tool_name: name }),
    JSON.stringify({ toolCall: [name] }), JSON.stringify({ toolCall: { name: [name] } })]) {
    assert.equal(run(input), denial(agyHookRefusal("input", bridge)));
  }
  assert.equal((await lstat(marker)).size, 0);
  await absent(evidence);
});

it("replies deny and exits before 5 seconds with stdin still open", async (t) => {
  const { bridge, start } = await setup(t);
  const child = start();
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => { output += text; });
  child.stdin.on("error", () => {});
  child.stdin.write(inputFor(`mcp_${bridge}_readItem`));
  assert.deepEqual(await once(child, "close"), [0, null]);
  assert.equal(output, denial(agyHookRefusal("input", bridge)));
});

for (const blockage of ["full allow file", "stale lock"]) it(`records a denial with a ${blockage}`, async (t) => {
  const { evidence, marker, reason, run } = await setup(t);
  if (blockage === "stale lock") await writeFile(`${evidence}.lock`, "", { mode: 0o600 });
  else await writeFile(evidence, `${agyAllowKey("other")}\n`.repeat(Math.floor(65536 / 65)), { mode: 0o600 });
  assert.equal(run(inputFor("search_web")), denial(reason));
  assert.equal((await lstat(marker)).size, 0);
});

it("records no tool name, raw input or call ID for a denial", async (t) => {
  const { evidence, marker, reason, run } = await setup(t);
  const name = "./a\n=\"é" + "z".repeat(70);
  assert.equal(run(JSON.stringify({ toolCall: { name, id: "FAKE-AGY", args: {} } })), denial(reason));
  assert.equal(await readFile(marker, "utf8"), "");
  assert.equal((await lstat(marker)).mode & 0o7777, 0o600);
  await absent(evidence);
});

it("keeps a deny reply when the evidence file is full or a symbolic link", async (t) => {
  const { evidence, state, reason, run } = await setup(t);
  const full = "x".repeat(65530);
  await writeFile(evidence, full, { mode: 0o600 });
  assert.equal(run(inputFor("search_web")), denial(reason));
  assert.ok(await readFile(evidence, "utf8") === full, "the evidence file changed");
  await rm(evidence);
  const outside = join(state, "unchanged");
  await writeFile(outside, "untouched", { mode: 0o600 });
  await symlink(outside, evidence);
  assert.equal(run(inputFor("search_web")), denial(reason));
  assert.equal(await readFile(outside, "utf8"), "untouched");
});
