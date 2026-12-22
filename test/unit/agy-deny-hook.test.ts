import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmod, copyFile, lstat, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { agyAllowKey, agyBridgeKey, agyBridgeTool, agyHookRefusal } from "../../src/agy-controls.js";
import { prepareAgyWorkspaces } from "../../src/agy-workspace.js";
import { hookFileFs } from "../helpers/agy-hook-files.js";

const entry = fileURLToPath(new URL("../../src/agy-deny-hook.ts", import.meta.url));
const tsx = createRequire(import.meta.url).resolve("tsx");
const LONG = ["a", "b"].map((end) => `${"x".repeat(100)}${end}`);
const TOOLS = ["readItem", "writeItem", ...LONG];
const ALLOW = '{"decision":"allow"}\n';
const denial = (reason: string) => `${JSON.stringify({ decision: "deny", reason })}\n`;
const inputFor = (name: string, args: unknown = {}) => JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name, args } });

/** Make a real session folder. Run the exact command of its hooks.json, as agy does. */
const setup = async (t: TestContext, entryPath = entry) => {
  const state = await realpath(await mkdtemp(join(tmpdir(), "agy-hook-")));
  const prepared = await prepareAgyWorkspaces(state, 43210, { entryPath, fileFs: hookFileFs });
  assert.ok(prepared.ok);
  const manager = prepared.value;
  const folders: string[] = [];
  t.after(async () => {
    for (const folder of folders) await chmod(folder, 0o700);
    await rm(state, { recursive: true, force: true });
  });
  const newSession = async () => {
    const created = await manager.create(TOOLS);
    assert.ok(created.ok);
    folders.push(created.value.cwd, join(created.value.cwd, ".agents"));
    return created.value;
  };
  const workspace = await newSession();
  const { cwd, evidencePath: evidence, bridgeName: bridge } = workspace;
  const configPath = join(cwd, ".agents", "hooks.json");
  const command: string = JSON.parse(await readFile(configPath, "utf8"))["subswitch-deny-tools"].PreToolUse[0].hooks[0].command;
  const options = { env: { PATH: "/usr/bin:/bin", NODE_OPTIONS: `--import=${tsx}` }, timeout: 5_000, killSignal: "SIGKILL" } as const;
  const run = (input: string, { folder = join(cwd, ".agents"), line = command } = {}) => {
    const child = spawnSync("/bin/sh", ["-c", line], { ...options, cwd: folder, input, encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    return child.stdout;
  };
  return { state, manager, workspace, newSession, cwd, root: dirname(cwd), evidence, bridge, configPath, command, run,
    marker: join(dirname(evidence), "denied"), reason: agyHookRefusal("tool", bridge),
    start: () => spawn("/bin/sh", ["-c", `exec ${command}`], { ...options, cwd: join(cwd, ".agents") }) };
};
const absent = (path: string) => assert.rejects(lstat(path), { code: "ENOENT" });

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

// Public recordings: agy 1.5.27 (ACP) without the display texts, and a PreToolUse input with both texts.
const wrapped = (bridge: string, change: object = {}) => ({ ServerName: bridge, ToolName: "readItem", Arguments: { path: "a" }, ...change });
const without = (bridge: string, key: string) => Object.fromEntries(Object.entries(wrapped(bridge)).filter(([name]) => name !== key));
const FORMS: readonly (readonly [string, string | undefined, (bridge: string) => readonly [string, unknown]])[] = [
  ["the direct form", "readItem", (b) => [`mcp_${b}_readItem`, {}]],
  ["the wrapper form", "readItem", (b) => ["call_mcp_tool", wrapped(b)]],
  ["the wrapper form with the display texts of agy", "readItem", (b) => ["call_mcp_tool", wrapped(b, { toolAction: "Read", toolSummary: "Read a" })]],
  ["a tool without a suffix", undefined, (b) => [`mcp_${b}_`, {}]],
  ["the direct form of a different server", undefined, () => ["mcp_sszzzzzzzzzzzzzzzz_readItem", {}]],
  ["the wrapper form of a different server", undefined, (b) => ["call_mcp_tool", wrapped(b, { ServerName: "sszzzzzzzzzzzzzzzz" })]],
  ["a server name with more text", undefined, (b) => ["call_mcp_tool", wrapped(b, { ServerName: `${b}\n` })]],
  ["a server name in different case", undefined, (b) => ["call_mcp_tool", wrapped(b, { ServerName: b.toUpperCase() })]],
  ...["ServerName", "ToolName", "Arguments"].map((key) =>
    [`a wrapper without ${key}`, undefined, (b: string) => ["call_mcp_tool", without(b, key)] as const] as const),
  ["a wrapper with an extra field", undefined, (b) => ["call_mcp_tool", wrapped(b, { CommandLine: "true" })]],
  ["a wrapper with a display text of the wrong type", undefined, (b) => ["call_mcp_tool", wrapped(b, { toolSummary: { text: "a" } })]],
  ["a wrapper with a list as server", undefined, (b) => ["call_mcp_tool", wrapped(b, { ServerName: [b] })]],
  ["a wrapper with a list as tool", undefined, (b) => ["call_mcp_tool", wrapped(b, { ToolName: ["readItem"] })]],
  ["a wrapper with text arguments", undefined, (b) => ["call_mcp_tool", wrapped(b, { Arguments: "{}" })]],
  ["a wrapper with list arguments", undefined, (b) => ["call_mcp_tool", wrapped(b, { Arguments: [] })]],
  ["a wrapper with a full tool name", undefined, (b) => ["call_mcp_tool", { name: `mcp_${b}_readItem` }]],
  ["a wrapper with a list as input", undefined, (b) => ["call_mcp_tool", [wrapped(b)]]],
  ["a wrapper with a bad tool name", undefined, (b) => ["call_mcp_tool", wrapped(b, { ToolName: "readItem\n" })]],
  ["wrapper fields under a different name", undefined, (b) => ["run_command", wrapped(b)]],
];
for (const [label, tool, form] of FORMS) it(`${tool === undefined ? "refuses" : "allows"} ${label} in the hook and in the relay`, async (t) => {
  const { bridge, evidence, marker, reason, run } = await setup(t);
  const [name, args] = form(bridge);
  assert.equal(run(inputFor(name, args)), tool === undefined ? denial(reason) : ALLOW);
  assert.equal(agyBridgeTool({ name, args, rawInput: args }, bridge), tool);
  if (tool === undefined) { assert.equal((await lstat(marker)).size, 0); await absent(evidence); }
  else { assert.equal(await readFile(evidence, "utf8"), `${agyBridgeKey(bridge, tool)}\n`); await absent(marker); }
});

for (const wrapper of [false, true]) it(`refuses a tool that the session does not offer (wrapper: ${wrapper})`, async (t) => {
  const { bridge, reason, run } = await setup(t);
  assert.equal(run(wrapper ? inputFor("call_mcp_tool", wrapped(bridge, { ToolName: "deleteItem" })) : inputFor(`mcp_${bridge}_deleteItem`)), denial(reason));
});

it("admits a near-limit input with worst-case JSON escapes", async (t) => {
  const { bridge, run } = await setup(t);
  assert.equal(run(inputFor(`mcp_${bridge}_writeItem`, { text: "\0".repeat(Math.floor((256 * 1024 - 11) / 6)) })), ALLOW);
  // The hook receives the input as a JSON string in the worst escape case.
  assert.equal(run(inputFor(`mcp_${bridge}_writeItem`, "\0".repeat(256 * 1024))), ALLOW);
});

it("distinguishes long tool names with the same first 64 characters", async (t) => {
  const { bridge, evidence, run } = await setup(t);
  for (const name of LONG) assert.equal(run(inputFor(`mcp_${bridge}_${name}`)), ALLOW);
  const [a, b] = (await readFile(evidence, "utf8")).trimEnd().split("\n");
  assert.notEqual(a, b);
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

type Setup = Awaited<ReturnType<typeof setup>>;
for (const [label, change, named] of [
  ["a bridge name with more text", ({ command, bridge }) => command.replace(bridge, `${bridge}x`), false],
  ["a missing evidence value", ({ command, evidence }) => command.replace(` '${evidence}'`, ""), true],
  ["an extra argument", ({ command }) => `${command} 'more'`, true],
  ["a different flag", ({ command }) => command.replace("--evidence", "--log"), true],
  ["a relative evidence path", ({ command, evidence }) => command.replace(evidence, "../../evidence/hook.jsonl"), true],
  ["an evidence path with a parent step", ({ command, evidence, root }) => command.replace(evidence, `${root}/cwd/..${evidence.slice(root.length)}`), true],
  ["a different evidence file", ({ command, evidence }) => command.replace(evidence, `${evidence}x`), true],
  ["an evidence file outside a session folder", ({ command, evidence, state }) => command.replace(evidence, join(state, "evidence", "hook.jsonl")), true],
] satisfies readonly [string, (session: Setup) => string, boolean][]) it(`refuses ${label} as a wrong argument`, async (t) => {
  const session = await setup(t);
  const { bridge, evidence, marker, run } = session;
  const line = change(session);
  assert.notEqual(line, session.command);
  assert.equal(run(inputFor(`mcp_${bridge}_readItem`), { line }), denial(agyHookRefusal("arguments", named ? bridge : undefined)));
  await absent(evidence);
  await absent(marker);
});

for (const [label, change] of [
  ["the evidence folder of a different session", async ({ command, evidence, newSession }) => command.replace(evidence, (await newSession()).evidencePath)],
  ["the bridge name of a different session", async ({ command, bridge, newSession }) => command.replace(bridge, (await newSession()).bridgeName)],
  ["a session folder that is missing", async ({ command, root }) => command.replace(root, `${root.slice(0, -1)}${root.endsWith("0") ? "1" : "0"}`)],
  ["an open session folder", async ({ command, root }) => { await chmod(root, 0o755); return command; }],
  ["an open evidence folder", async ({ command, evidence }) => { await chmod(dirname(evidence), 0o755); return command; }],
  ["a work folder that permits writes", async ({ command, cwd }) => { await chmod(cwd, 0o700); return command; }],
  ["a hooks.json that permits writes", async ({ command, configPath }) => { await chmod(configPath, 0o600); return command; }],
  ["a hooks.json with a different command", async ({ command, configPath }) => {
    await chmod(configPath, 0o600);
    await writeFile(configPath, JSON.stringify({ "subswitch-deny-tools": { PreToolUse: [{ matcher: "*", hooks: [{ command: "true" }] }] } }));
    await chmod(configPath, 0o400);
    return command;
  }],
  ["a tool list that permits writes", async ({ command, root }) => { await chmod(join(root, "bridge-tools"), 0o600); return command; }],
  ["a missing tool list", async ({ command, root }) => { await rm(join(root, "bridge-tools"), { force: true }); return command; }],
] satisfies readonly [string, (session: Setup) => Promise<string>][]) it(`refuses ${label} and writes no record`, async (t) => {
  const session = await setup(t);
  const line = await change(session);
  const bridge = /'--bridge' '([a-z2-7]+)'/.exec(line)?.[1];
  assert.equal(session.run(inputFor(`mcp_${bridge}_readItem`), { line }), denial(agyHookRefusal("session", bridge)));
  await absent(session.evidence);
  await absent(session.marker);
});
