import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { AcpWorkspaceOptions } from "../../src/acp-workspace.js";
import { prepareGrokWorkspaces, type GrokWorkspaces } from "../../src/grok-workspace.js";
import { cleanUp } from "./clean-up.js";
import { serveGuard } from "./grok-guard-server.js";

/** The relay removes its folders itself. A test that fails can leave locked folders behind. */
export const unlock = async (path: string, depth: number): Promise<void> => {
  if (depth > 8) return;
  await chmod(path, 0o700);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory()) await unlock(join(path, entry.name), depth + 1);
  }
};

export const stateFolder = async (t: TestContext, name = "state"): Promise<string> => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "grok-workspace-")));
  cleanUp(t, async () => { await unlock(parent, 0); await rm(parent, { recursive: true, force: true }); });
  const state = join(parent, name);
  await mkdir(state, { mode: 0o700 });
  return state;
};

/** Workspaces whose hook files point at a real guard on this machine. */
export const grokWorkspaces = async (t: TestContext, { name, state, ...options }:
  AcpWorkspaceOptions & { readonly name?: string; readonly state?: string } = {}) => {
  const served = await serveGuard(t);
  const folder = state ?? await stateFolder(t, name);
  const prepared = await prepareGrokWorkspaces(folder, served.port, { guard: served.guard, maxHeldCalls: 4 }, options);
  assert.ok(prepared.ok, `Cannot prepare the folders: ${JSON.stringify(prepared)}`);
  const workspaces: GrokWorkspaces = prepared.value;
  return { ...served, state: folder, workspaces };
};

export const createWorkspace = async (workspaces: GrokWorkspaces, tools: readonly string[] = ["Bash"]) => {
  const created = await workspaces.create(tools);
  assert.ok(created.ok, `Cannot create the folders: ${JSON.stringify(created)}`);
  return created.value;
};
