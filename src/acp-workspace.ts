import { randomBytes, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, opendir, realpath, rename, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CLI_KILL_GRACE_MS } from "./cli-process.js";
import { err, ok, type Result } from "./result.js";
import { ensureStateDir, isPrivateFolder } from "./routing/state-dir.js";

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const MODE = { mode: 0o700 };
const MAX_SWEEP_ENTRIES = 8192;
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const OWNER_RECORD = "acp-owner";
const PENDING = "pending\n";
const START_TIME = /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/;
const MAX_SWEEP_MS = 3000;
const POLL_MS = 50;
const groupNumber = (pid: number): boolean => Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff;

export type AcpProcessQueryError = "timeout" | "process_missing" | "query_failed";
export type AcpStartTime = (pid: number, timeoutMs?: number) => Promise<Result<string, AcpProcessQueryError>>;
interface SweepProcesses {
  readonly groupId: () => Promise<number | undefined>;
  readonly startTime: AcpStartTime;
  readonly signalGroup: (pid: number, signal: NodeJS.Signals | 0) => "sent" | "gone" | "unknown";
}
interface SweepClock {
  readonly now: () => number;
  readonly wait: (ms: number) => Promise<void>;
}

export const workspaceClock: SweepClock = { now: () => performance.now(), wait: delay };

export interface AcpWorkspaceOptions {
  readonly sweep?: () => boolean;
  readonly sweepBudgetMs?: number;
  readonly processes?: SweepProcesses;
  readonly clock?: SweepClock;
}

const MAX_REWRITE_GROWTH = 1_024;

export type AcpWorkspaceFault<Cause extends string = never> = {
  readonly code: "controls_unavailable";
  readonly cause: "workspace_unsafe" | Cause;
};
const unsafe = err({ code: "controls_unavailable", cause: "workspace_unsafe" } as const);

interface PinnedFile {
  /** Absolute path inside the workspace. */
  readonly path: string;
  readonly content: Buffer;
  /** Checks a copy that the CLI wrote in place of this file with mode 0600. Without it, each rewrite is refused. */
  readonly acceptRewrite?: (data: Buffer) => boolean;
}

interface WorkspaceControls<Workspace extends object, Cause extends string> {
  readonly checkState: (state: string) => Result<void, AcpWorkspaceFault<Cause>>;
  readonly createWorkspace: (root: string, bridgeName: string) => Result<Workspace, AcpWorkspaceFault<Cause>>;
  readonly pinnedFiles: (root: string, workspace: Workspace, tools: readonly string[]) =>
    Result<readonly PinnedFile[], AcpWorkspaceFault<Cause>>;
  readonly check: () => Result<void, AcpWorkspaceFault<Cause>>;
}

export interface AcpWorkspaceProfile<Workspace extends object, Cause extends string = never> {
  readonly providerFolder: string;
  /** Paths relative to the workspace. List parents before their children. */
  readonly folders: readonly { readonly path: string; readonly mode: 0o500 | 0o700 }[];
  readonly contentMismatch: Cause;
  readonly prepare: () => Result<WorkspaceControls<Workspace, Cause>, AcpWorkspaceFault<Cause>>;
}

export interface AcpWorkspaces<Workspace extends object, Cause extends string = never> {
  readonly create: (tools?: readonly string[]) => Promise<Result<Workspace, AcpWorkspaceFault<Cause>>>;
  readonly check: (workspace: Workspace) => Promise<Result<void, AcpWorkspaceFault<Cause>>>;
  readonly markPending: (workspace: Workspace) => Promise<Result<void, AcpWorkspaceFault<Cause>>>;
  readonly markStarted: (workspace: Workspace, pid: number, time: string) => Promise<Result<void, AcpWorkspaceFault<Cause>>>;
  readonly remove: (workspace: Workspace) => Promise<Result<void, AcpWorkspaceFault<Cause>>>;
  readonly checkedRoot: (workspace: Workspace) => Promise<Result<string, AcpWorkspaceFault>>;
}

const bridgeName = (): string => {
  const entropy = randomBytes(10);
  let name = "ss";
  let buffer = 0;
  let bits = 0;
  for (const byte of entropy) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    if (bits >= 5) {
      bits -= 5;
      name += BASE32.charAt((buffer >> bits) & 31);
    }
    if (bits >= 5) {
      bits -= 5;
      name += BASE32.charAt((buffer >> bits) & 31);
    }
  }
  return name;
};

const mode = (stat: Stats): number => stat.mode & 0o7777;
export const folderMode = (stat: Stats, expected: number): boolean => isPrivateFolder(stat) && mode(stat) === expected;
export const sameFile = (a: Stats, b: Stats): boolean =>
  a.dev === b.dev && a.ino === b.ino && a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs && a.size === b.size;
export const privateFileMode = (stat: Stats, expected: number): boolean => stat.isFile() && stat.uid === process.getuid?.()
  && mode(stat) === expected && stat.nlink === 1;
export const NO_FOLLOW = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const hasCode = (cause: unknown, code: string): boolean => cause instanceof Error && "code" in cause && cause.code === code;

export const optionalStat = async (path: string): Promise<Stats | undefined> => {
  try { return await lstat(path); }
  catch (cause) { if (hasCode(cause, "ENOENT")) return undefined; throw cause; }
};

const ensureFolder = async (path: string): Promise<boolean> => {
  try { await mkdir(path, MODE); }
  catch (cause) { if (!hasCode(cause, "EEXIST")) return false; }
  return folderMode(await lstat(path), 0o700);
};

const restoreFolder = async (path: string, active: () => boolean): Promise<boolean> => {
  try {
    const dir = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
    try {
      const stat = await dir.stat();
      if (folderMode(stat, 0o700)) return true;
      if (!folderMode(stat, 0o500)) return false;
      if (active()) await dir.chmod(0o700);
      return true;
    } finally { await dir.close(); }
  } catch (cause) { return hasCode(cause, "ENOENT"); }
};

const readOwner = async (path: string) => {
  const stat = await optionalStat(path);
  if (stat === undefined) return { kind: "absent" } as const;
  if (!privateFileMode(stat, 0o600) || stat.size > 64) return { kind: "unknown" } as const;
  const file = await open(path, constants.O_RDONLY | NO_FOLLOW);
  try {
    if (!sameFile(stat, await file.stat())) return { kind: "unknown" } as const;
    const data = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(data, 0, data.length, 0);
    if (bytesRead !== stat.size || !sameFile(stat, await file.stat()) || !sameFile(stat, await lstat(path))) {
      return { kind: "unknown" } as const;
    }
    const text = data.subarray(0, bytesRead).toString("utf8");
    if (text === PENDING) return { kind: "pending" } as const;
    const [group, time, end, extra] = text.split("\n");
    const pid = Number(group);
    return group === String(pid) && groupNumber(pid) && time !== undefined && START_TIME.test(time)
      && end === "" && extra === undefined ? { kind: "started", pid, time } as const : { kind: "unknown" } as const;
  } finally { await file.close(); }
};

const writeOwner = async (path: string, text: string): Promise<boolean> => {
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW, 0o600);
  try {
    await file.chmod(0o600);
    await file.writeFile(text);
    const stat = await file.stat();
    return privateFileMode(stat, 0o600) && sameFile(stat, await lstat(path));
  } finally { await file.close(); }
};

const staleOwnerGone = async (path: string, options: AcpWorkspaceOptions, active: () => boolean): Promise<boolean> => {
  const record = await readOwner(path);
  if (record.kind !== "started") return record.kind === "absent";
  const processes = options.processes;
  if (processes === undefined || !active()) return false;
  const { pid, time } = record;
  const self = await processes.groupId();
  if (self === undefined || self === pid || pid === process.pid || !active()) return false;
  const probe = () => processes.signalGroup(pid, 0);
  const status = probe();
  if (status !== "sent") return status === "gone";
  const matches = async () => {
    if (!active()) return false;
    const result = await processes.startTime(pid);
    return result.ok && result.value === time && active();
  };
  if (!await matches()) return false;
  const clock = options.clock ?? workspaceClock;
  const term = processes.signalGroup(pid, "SIGTERM");
  if (term !== "sent") return term === "gone";
  const waitForGroup = async (ms: number): Promise<"sent" | "gone" | "unknown"> => {
    const end = clock.now() + ms;
    for (let i = 0; i <= Math.ceil(ms / POLL_MS) && active(); i++) {
      const current = probe();
      if (current === "gone" || clock.now() >= end) return current;
      await clock.wait(Math.min(POLL_MS, end - clock.now()));
    }
    return "unknown";
  };
  const afterTerm = await waitForGroup(CLI_KILL_GRACE_MS);
  if (afterTerm !== "sent") return afterTerm === "gone";
  if (!await matches()) return false;
  const kill = processes.signalGroup(pid, "SIGKILL");
  return kill === "gone" || kill === "sent" && await waitForGroup(500) === "gone";
};

const sweepTargets = async (portPath: string, active: () => boolean): Promise<readonly string[] | undefined> => {
  const dir = await opendir(portPath);
  const targets: string[] = [];
  try {
    for (let i = 0; i <= MAX_SWEEP_ENTRIES && active(); i++) {
      const entry = await dir.read();
      if (entry === null) return targets;
      if (i === MAX_SWEEP_ENTRIES) return undefined;
      if (UUID.test(entry.name)) targets.push(join(portPath, entry.name));
    }
  } finally { await dir.close(); }
  return undefined;
};

const writePinnedFile = async (path: string, content: Buffer): Promise<void> => {
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o400);
  try { await file.writeFile(content); }
  finally { await file.close(); }
};

const checkPinnedFile = async <Cause extends string>(
  { path, content, acceptRewrite }: PinnedFile, cause: Cause,
): Promise<Result<void, AcpWorkspaceFault<Cause>>> => {
  const mismatch = () => err({ code: "controls_unavailable", cause } as const);
  const stat = await lstat(path);
  const rewritten = acceptRewrite !== undefined && privateFileMode(stat, 0o600);
  const expectedMode = rewritten ? 0o600 : 0o400;
  if (!privateFileMode(stat, expectedMode)) return unsafe;
  if (rewritten ? stat.size > content.length + MAX_REWRITE_GROWTH : stat.size !== content.length) return mismatch();
  const config = await open(path, constants.O_RDONLY | NO_FOLLOW);
  try {
    const opened = await config.stat();
    if (!privateFileMode(opened, expectedMode) || !sameFile(stat, opened)) return unsafe;
    const data = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await config.read(data, 0, data.length, 0);
    const found = data.subarray(0, bytesRead);
    if (bytesRead !== stat.size) return mismatch();
    return (rewritten ? acceptRewrite(found) : content.equals(found)) ? ok(undefined) : mismatch();
  } finally { await config.close(); }
};

export const prepareAcpWorkspaces = async <Workspace extends object, Cause extends string>(
  stateDir: string, scope: number | "commands", profile: AcpWorkspaceProfile<Workspace, Cause>, options: AcpWorkspaceOptions = {},
): Promise<Result<AcpWorkspaces<Workspace, Cause>, AcpWorkspaceFault<Cause>>> => {
  const commandScope = scope === "commands";
  if (!isAbsolute(stateDir) || !commandScope && (!Number.isInteger(scope) || scope < 1 || scope > 65535)) return unsafe;
  const prepared = profile.prepare();
  if (!prepared.ok) return prepared;
  const controls = prepared.value;
  let state: string;
  try {
    const given = await lstat(stateDir);
    if (!isPrivateFolder(given)) return unsafe;
    state = await realpath(stateDir);
    if (!sameFile(given, await lstat(state))) return unsafe;
  } catch { return unsafe; }
  const stateChecked = controls.checkState(state);
  if (!stateChecked.ok) return stateChecked;
  const providerPath = join(state, profile.providerFolder);
  const folders = profile.folders;
  // Create siblings in list order and make each level before the next.
  const createOrder = folders.map(({ path }) => ({ path, depth: path.split("/").length }))
    .sort((a, b) => a.depth - b.depth);
  const lockOrder = folders.filter(({ mode }) => mode === 0o500).reverse();
  const foldersMatch = async (root: string): Promise<boolean> => {
    for (const { path, mode } of folders) {
      if (!folderMode(await lstat(join(root, path)), mode)) return false;
    }
    return true;
  };
  const scopePath = join(providerPath, String(scope));
  const privateParents = async (): Promise<boolean> => isPrivateFolder(await lstat(state))
    && folderMode(await lstat(providerPath), 0o700) && folderMode(await lstat(scopePath), 0o700);
  const removeRoot = async (root: string, active: () => boolean = () => true): Promise<Result<void, AcpWorkspaceFault>> => {
    try {
      if (!await privateParents()) return unsafe;
      if (!folderMode(await lstat(root), 0o700)) return unsafe;
      for (const { path } of folders) {
        if (!active()) return ok(undefined);
        if (!await restoreFolder(join(root, path), active)) return unsafe;
      }
      if (active()) await rm(root, { recursive: true, force: true });
      return ok(undefined);
    } catch (cause) { return hasCode(cause, "ENOENT") ? ok(undefined) : unsafe; }
  };
  try {
    if (!isPrivateFolder(await lstat(state)) || !await ensureFolder(providerPath) || !await ensureFolder(scopePath)) return unsafe;
    const sweep = options.sweep ?? (() => true);
    const budget = Math.min(MAX_SWEEP_MS, options.sweepBudgetMs ?? MAX_SWEEP_MS);
    // A command has no port owner. Its caller removes the folder after the child stops.
    if (!commandScope && sweep() && budget > 0) {
      const clock = options.clock ?? workspaceClock;
      const deadline = clock.now() + budget;
      let finished = false;
      let timer: NodeJS.Timeout | undefined;
      const active = () => !finished && clock.now() < deadline && sweep();
      const scan = async () => {
        const stale = await sweepTargets(scopePath, active);
        if (stale === undefined) return active() ? unsafe : ok(undefined);
        for (const root of stale) {
          if (!active()) break;
          if (!await privateParents()) return unsafe;
          // The owner of a folder can remove it during the scan.
          const folder = await lstat(root).catch((cause: unknown) => hasCode(cause, "ENOENT") ? undefined : Promise.reject(cause));
          if (folder === undefined) continue;
          if (!folderMode(folder, 0o700)) return unsafe;
          const gone = await staleOwnerGone(join(root, OWNER_RECORD), options, active).catch(() => false);
          if (!gone || !active()) continue;
          const removed = await removeRoot(root, active);
          if (!removed.ok) return removed;
        }
        return ok(undefined);
      };
      const bound = new Promise<Result<void, AcpWorkspaceFault>>((resolve) => {
        timer = setTimeout(() => resolve(ok(undefined)), budget);
      });
      try {
        const swept = await Promise.race([scan(), bound]);
        if (!swept.ok) return swept;
      } finally { finished = true; clearTimeout(timer); }
    }
  } catch { return unsafe; }

  const owned = new WeakMap<Workspace, { readonly root: string; readonly files: readonly PinnedFile[] }>();
  const checkFiles = async (files: readonly PinnedFile[]): Promise<Result<void, AcpWorkspaceFault<Cause>>> => {
    for (const file of files) {
      const checked = await checkPinnedFile(file, profile.contentMismatch);
      if (!checked.ok) return checked;
    }
    return ok(undefined);
  };
  const privateRoot = async (root: string): Promise<boolean> => await privateParents()
    && folderMode(await lstat(root), 0o700);
  return ok({
    create: async (offered = []) => {
      let root: string | undefined;
      let created = false;
      let ready = false;
      try {
        root = join(scopePath, randomUUID());
        const checked = controls.createWorkspace(root, bridgeName());
        if (!checked.ok) return checked;
        if (!await privateParents()) return unsafe;
        await mkdir(root, MODE);
        created = true;
        if (!folderMode(await lstat(root), 0o700)) return unsafe;
        for (const { path } of createOrder) await mkdir(join(root, path), MODE);
        const files = controls.pinnedFiles(root, checked.value, offered);
        if (!files.ok) return files;
        for (const { path, content } of files.value) await writePinnedFile(path, content);
        for (const { path } of lockOrder) {
          const dir = await open(join(root, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
          try {
            if (!folderMode(await dir.stat(), 0o700)) return unsafe;
            await dir.chmod(0o500);
          } finally { await dir.close(); }
        }
        if (!await foldersMatch(root)) return unsafe;
        const verified = await checkFiles(files.value);
        if (!verified.ok) return verified;
        const workspace = Object.freeze(checked.value);
        owned.set(workspace, { root, files: files.value });
        ready = true;
        return ok(workspace);
      } catch { return unsafe; }
      finally { if (root !== undefined && created && !ready) await removeRoot(root); }
    },
    check: async (workspace) => {
      const info = owned.get(workspace);
      if (info === undefined) return unsafe;
      const checked = controls.check();
      if (!checked.ok) return checked;
      try {
        if (!await privateRoot(info.root) || !await foldersMatch(info.root)) return unsafe;
        return await checkFiles(info.files);
      } catch { return unsafe; }
    },
    checkedRoot: async (workspace) => {
      const info = owned.get(workspace);
      if (info === undefined) return unsafe;
      try { return await privateRoot(info.root) ? ok(info.root) : unsafe; }
      catch { return unsafe; }
    },
    markPending: async (workspace) => {
      const info = owned.get(workspace);
      if (info === undefined) return unsafe;
      try {
        if (!await privateRoot(info.root)) return unsafe;
        return await writeOwner(join(info.root, OWNER_RECORD), PENDING) ? ok(undefined) : unsafe;
      } catch { return unsafe; }
    },
    markStarted: async (workspace, pid, time) => {
      const info = owned.get(workspace);
      if (info === undefined || !groupNumber(pid) || !START_TIME.test(time)) return unsafe;
      const path = join(info.root, OWNER_RECORD);
      const staged = `${path}.${randomUUID()}`;
      try {
        if (!await privateRoot(info.root)) return unsafe;
        if (!await writeOwner(staged, `${pid}\n${time}\n`) || (await readOwner(path)).kind !== "pending") return unsafe;
        await rename(staged, path);
        return ok(undefined);
      } catch { return unsafe; }
    },
    remove: async (workspace) => {
      const info = owned.get(workspace);
      if (info === undefined) return unsafe;
      owned.delete(workspace);
      return removeRoot(info.root);
    },
  });
};

/** Run one command of a program in new private folders. The callback must wait for the command to stop before it returns. */
export const withAcpCommandFolders = async <Workspace extends object, Cause extends string, Fault, T, E>(
  stateDir: string, prepare: () => Promise<Result<AcpWorkspaces<Workspace, Cause>, Fault>>,
  run: (folders: Workspace) => Promise<Result<T, E>>,
): Promise<Result<T, Fault | AcpWorkspaceFault<Cause> | E>> => {
  if (!(await ensureStateDir(stateDir)).ok) return unsafe;
  const prepared = await prepare();
  if (!prepared.ok) return prepared;
  const { create, remove } = prepared.value;
  const created = await create();
  if (!created.ok) return created;
  let result: Result<T, AcpWorkspaceFault | E>;
  try { result = await run(created.value); }
  catch { result = unsafe; }
  const removed = await remove(created.value);
  return removed.ok ? result : removed;
};
