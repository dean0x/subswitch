import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, opendir, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CURSOR_FOLDERS, CURSOR_MAX_TOOL_FILE_BYTES, CURSOR_MCP_SERVER_NAME } from "./cursor-contract.js";
import type { CursorErrorCode } from "./cursor-errors.js";
import type { CursorRegistry } from "./cursor-registry.js";
import { isPrivateCursorFolder, prepareCursorFolders, readCursorCommandOutput,
  type CursorRunner, type WorkspaceDir } from "./cursor-runner.js";
import { isPrivateFile } from "./private-file.js";
import { err, ok, type Result } from "./result.js";
import { isPrivateFolder } from "./routing/state-dir.js";

const MAX_AGENTS_BYTES = 1024 * 1024;
const MAX_ENABLE_OUTPUT_BYTES = 64 * 1024;
const MAX_SWEEP_ENTRIES = 8192;
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const MODE = { mode: 0o700 };
const WRITE_NEW = constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY;
const CLI_JSON = JSON.stringify({ permissions: { allow: [`Mcp(${CURSOR_MCP_SERVER_NAME}:*)`],
  deny: ["Shell(*)", "Read(**)", "Write(**)", "WebFetch(*)", "Mcp(*)"] } });
const DEFAULT_ENTRY = fileURLToPath(new URL("./cursor-mcp.js", import.meta.url));

const unsafe = err("state_folder" as const);
const closed = err("relay_shutting_down" as const);
const preflightFailed = err("preflight_failed" as const);
type WorkspaceResult<T> = Result<T, CursorErrorCode>;
type EnableResult = Result<void, "preflight_failed">;
type Registry = Pick<CursorRegistry, "closed" | "registerWorkspace">;

interface WorkspaceState {
  readonly files: Map<string, Stats>;
  ready: boolean;
  writing: boolean;
  enable?: Promise<EnableResult>;
}

interface RunFiles {
  readonly systemText: string;
  /** The serialized tool list. The MCP entry parses it at its own trust boundary. */
  readonly toolFileJson: string;
}

const hasCode = (cause: unknown, code: string): boolean =>
  cause instanceof Error && "code" in cause && cause.code === code;

const statIfPresent = async (path: string): Promise<Stats | undefined> => {
  try { return await lstat(path); }
  catch (cause) {
    if (hasCode(cause, "ENOENT")) return undefined;
    throw cause;
  }
};

const ensureFolder = async (path: string): Promise<boolean> => {
  try { await mkdir(path, MODE); }
  catch (cause) { if (!hasCode(cause, "EEXIST")) return false; }
  return isPrivateCursorFolder(await lstat(path));
};

const allPrivate = async (paths: readonly string[]): Promise<boolean> => {
  for (const path of paths) if (!isPrivateCursorFolder(await lstat(path))) return false;
  return true;
};

const sweepTargets = async (path: string, include: (name: string) => boolean): Promise<readonly string[] | undefined> => {
  const dir = await opendir(path);
  const targets: string[] = [];
  try {
    for (let i = 0; i <= MAX_SWEEP_ENTRIES; i++) {
      const entry = await dir.read();
      if (entry === null) return targets;
      if (i === MAX_SWEEP_ENTRIES) return undefined;
      if (entry.isDirectory() && include(entry.name)) targets.push(join(path, entry.name));
    }
  } finally {
    await dir.close();
  }
};

const isWorkspaceFile = (stat: Stats): boolean => isPrivateFile(stat) && (stat.mode & 0o7777) === 0o600;

const matches = (actual: Stats | undefined, expected: Stats | undefined): boolean => {
  if (actual === undefined || expected === undefined) return actual === expected;
  return isWorkspaceFile(actual) && actual.dev === expected.dev && actual.ino === expected.ino &&
    actual.size === expected.size && actual.mtimeMs === expected.mtimeMs;
};

const publish = async (
  target: string, text: string, expected: Stats | undefined, registry: Registry,
): Promise<WorkspaceResult<Stats>> => {
  if (registry.closed) return closed;
  const temp = join(dirname(target), `.write-${randomUUID()}`);
  const file = await open(temp, WRITE_NEW, 0o600);
  let renamed = false;
  try {
    let stat: Stats;
    try {
      if (registry.closed) return closed;
      await file.writeFile(text, "utf8");
      stat = await file.stat();
    } finally {
      await file.close();
    }
    if (!isWorkspaceFile(stat) || !matches(await statIfPresent(target), expected)) return unsafe;
    if (registry.closed) return closed;
    await rename(temp, target);
    renamed = true;
    return ok(stat);
  } finally {
    if (!renamed) await rm(temp, { force: true });
  }
};

/** Prepare folders at Cursor startup. The sweep does not apply to per-workspace cleanup. */
export const prepareCursorWorkspaces = async (
  stateDir: string, port: number, options: {
    readonly entryPath?: string;
    readonly onCleanupFault?: () => void;
    readonly sweep?: () => boolean;
  } = {},
) => {
  const folders = await prepareCursorFolders(stateDir, port);
  if (!folders.ok) return folders;
  const workspaceRoot = join(stateDir, CURSOR_FOLDERS.workspaceRoot);
  const workspacePort = join(workspaceRoot, String(port));
  const configRoot = join(stateDir, CURSOR_FOLDERS.configRoot);
  const configPort = dirname(folders.value.cliConfigDir);
  const workspaceParents = [workspaceRoot, workspacePort];
  const configParents = [configRoot, configPort];
  const entryPath = options.entryPath ?? DEFAULT_ENTRY;
  try {
    if (!await ensureFolder(workspaceRoot) || !await ensureFolder(workspacePort)) return unsafe;
    const sweep = options.sweep ?? (() => true);
    if (sweep()) {
      const stale = await sweepTargets(workspacePort, () => true);
      const configs = await sweepTargets(configPort, (name) => UUID.test(name));
      // Handover can start during the scan or between removals.
      if (sweep()) {
        if (stale === undefined || configs === undefined) return unsafe;
        for (const target of [...stale, ...configs]) {
          if (!sweep()) break;
          await rm(target, { recursive: true, force: true });
        }
      }
    }
  } catch {
    return unsafe;
  }

  const owned = new WeakMap<WorkspaceDir, WorkspaceState>();
  const privateParents = async (): Promise<boolean> => isPrivateFolder(await lstat(stateDir)) &&
    await allPrivate([...workspaceParents, ...configParents, folders.value.neutralCwd, folders.value.cliConfigDir]);

  const removeChild = async (path: string, parents: readonly string[]): Promise<void> => {
    try {
      if (isPrivateFolder(await lstat(stateDir)) && await allPrivate(parents)) {
        await rm(path, { recursive: true, force: true });
        return;
      }
    } catch {
      // Leave the path for the startup sweep if it cannot be removed safely now.
    }
    options.onCleanupFault?.();
  };

  const remove = async (workspace: WorkspaceDir): Promise<void> => {
    if (!owned.delete(workspace)) return;
    await Promise.all([removeChild(workspace.cwd, workspaceParents), removeChild(workspace.configDir, configParents)]);
  };

  const create = async (registry: Registry): Promise<WorkspaceResult<WorkspaceDir>> => {
    if (registry.closed) return closed;
    if (!isAbsolute(entryPath) || !await lstat(entryPath).then((stat) => stat.isFile(), () => false)) {
      return err("mcp_entry_missing");
    }
    const id = randomUUID();
    const workspace = Object.freeze({ cwd: join(workspacePort, id), configDir: join(configPort, id) }) as WorkspaceDir;
    let workspaceCreated = false;
    let configCreated = false;
    let registered = false;
    try {
      if (!await privateParents()) return unsafe;
      if (registry.closed) return closed;
      await mkdir(workspace.cwd, MODE);
      workspaceCreated = true;
      if (!await allPrivate([workspace.cwd])) return unsafe;
      if (registry.closed) return closed;
      await mkdir(workspace.configDir, MODE);
      configCreated = true;
      if (!await allPrivate([workspace.configDir])) return unsafe;
      if (registry.closed) return closed;
      const project = join(workspace.cwd, ".cursor");
      await mkdir(project, MODE);
      if (!await allPrivate([project])) return unsafe;
      const tracked = registry.registerWorkspace(workspace);
      if (!tracked.ok) return tracked;
      owned.set(workspace, { files: new Map(), ready: false, writing: false });
      registered = true;
      return ok(workspace);
    } catch {
      return registry.closed ? closed : unsafe;
    } finally {
      if (!registered) {
        await Promise.all([workspaceCreated && removeChild(workspace.cwd, workspaceParents),
          configCreated && removeChild(workspace.configDir, configParents)]);
      }
    }
  };

  const writeRunFiles = async (workspace: WorkspaceDir, registry: Registry, input: RunFiles): Promise<WorkspaceResult<void>> => {
    if (registry.closed) return closed;
    if (Buffer.byteLength(input.systemText) > MAX_AGENTS_BYTES || Buffer.byteLength(input.toolFileJson) > CURSOR_MAX_TOOL_FILE_BYTES) {
      return err("input_over_cap");
    }
    const state = owned.get(workspace);
    if (state === undefined || state.writing) return unsafe;
    state.writing = true;
    state.ready = false;
    try {
      const project = join(workspace.cwd, ".cursor");
      if (!await privateParents() || !await allPrivate([workspace.cwd, project, workspace.configDir])) return unsafe;
      const tools = join(workspace.cwd, "tools.json");
      const files = [
        { path: join(project, "cli.json"), text: CLI_JSON, fixed: true },
        { path: join(project, "mcp.json"), text: JSON.stringify({ mcpServers: { [CURSOR_MCP_SERVER_NAME]: {
          command: process.execPath, args: [entryPath, tools],
        } } }), fixed: true },
        { path: join(workspace.cwd, "AGENTS.md"), text: input.systemText, fixed: false },
        { path: tools, text: input.toolFileJson, fixed: false },
      ];
      for (const { path } of files) {
        if (!matches(await statIfPresent(path), state.files.get(path))) return unsafe;
      }
      for (const { path, text, fixed } of files) {
        const expected = state.files.get(path);
        if (fixed && expected !== undefined) continue;
        const result = await publish(path, text, expected, registry);
        if (!result.ok) return result;
        state.files.set(path, result.value);
      }
      if (registry.closed) return closed;
      state.ready = true;
      return ok(undefined);
    } catch {
      return registry.closed ? closed : unsafe;
    } finally {
      state.writing = false;
    }
  };

  const enable = async (
    workspace: WorkspaceDir, runner: CursorRunner, timeoutMs: number, signal?: AbortSignal,
  ): Promise<EnableResult> => {
    const state = owned.get(workspace);
    if (signal?.aborted || !state?.ready) return preflightFailed;
    // One config folder per workspace. Only callers for this pair share the approval.
    state.enable ??= readCursorCommandOutput(runner, { kind: "mcp-enable", workspace }, {
      maxBytes: MAX_ENABLE_OUTPUT_BYTES, timeoutMs, signal,
    }).then((result) => result.ok ? ok(undefined) : preflightFailed);
    return state.enable;
  };

  return ok({ folders: folders.value, create, writeRunFiles, enable, remove });
};
