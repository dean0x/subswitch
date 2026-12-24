import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmod, lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { agyHookRefusal } from "../../src/agy-controls.js";
import { prepareAgyWorkspaces } from "../../src/agy-workspace.js";
import { hookFileFs } from "./agy-hook-files.js";

export const entry = fileURLToPath(new URL("../../src/agy-deny-hook.ts", import.meta.url));
const tsx = createRequire(import.meta.url).resolve("tsx");
export const LONG = ["a", "b"].map((end) => `${"x".repeat(100)}${end}`);
const TOOLS = ["readItem", "writeItem", ...LONG];
export const ALLOW = '{"decision":"allow"}\n';
export const denial = (reason: string) => `${JSON.stringify({ decision: "deny", reason })}\n`;
export const inputFor = (name: string, args: unknown = {}) => JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name, args } });

/** Make a real session folder. Run the exact command of its hooks.json, as agy does. */
export const setup = async (t: TestContext, entryPath = entry) => {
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
export const absent = (path: string) => assert.rejects(lstat(path), { code: "ENOENT" });
