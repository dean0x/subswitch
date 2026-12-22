import { randomBytes, randomUUID } from "node:crypto";
import { accessSync, constants, lstatSync, realpathSync, type Stats } from "node:fs";
import { lstat, mkdir, open, opendir, realpath, rename, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { AGY_HOOK_CONTRACT } from "./agy-contract.js";
import { AGY_ALLOW_RECORD_BYTES, AGY_DENIAL_MARKER, agyBridgeKey, type AgyHookEvidence } from "./agy-controls.js";
import { AGY_FIXED_LIMITS } from "./agy-limits.js";
import { resolveTrustedExecutable, resolveTrustedFile, type BinaryTrustFs } from "./binary-trust.js";
import { CURSOR_KILL_GRACE_MS } from "./cursor-contract.js";
import { err, ok, type Result } from "./result.js";
import { isPrivateFolder } from "./routing/state-dir.js";

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const SAFE_ARG = /^[A-Za-z0-9._/-]+$/;
const MODE = { mode: 0o700 };
const MAX_SWEEP_ENTRIES = 8192;
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const ENTRY = fileURLToPath(new URL("./agy-deny-hook.js", import.meta.url));
const liveFileFs: BinaryTrustFs = {
  uid: process.getuid?.(), platform: process.platform, realpath: realpathSync, lstat: lstatSync,
  checkExecutable: (path) => accessSync(path, constants.X_OK),
};

const resolveTrustedNode = (nodePath: string, fs: BinaryTrustFs) =>
  resolveTrustedExecutable(nodePath, fs, { allowHomebrewCellar: true });
const resolveTrustedEntry = (entryPath: string, fs: BinaryTrustFs) =>
  resolveTrustedFile(entryPath, fs, { allowHomebrewLib: true });

const OWNER_RECORD = "acp-owner";
const PENDING = "pending\n";
const START_TIME = /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/;
const MAX_SWEEP_MS = 3000;
const POLL_MS = 50;
const groupNumber = (pid: number): boolean => Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff;

export type AgyProcessQueryError = "timeout" | "process_missing" | "query_failed";
export type AgyStartTime = (pid: number, timeoutMs?: number) => Promise<Result<string, AgyProcessQueryError>>;
interface SweepProcesses {
  readonly groupId: () => Promise<number | undefined>;
  readonly startTime: AgyStartTime;
  readonly signalGroup: (pid: number, signal: NodeJS.Signals | 0) => "sent" | "gone" | "unknown";
}
interface SweepClock {
  readonly now: () => number;
  readonly wait: (ms: number) => Promise<void>;
}
const sweepClock: SweepClock = { now: () => performance.now(), wait: delay };

export interface AgyWorkspaceOptions {
  readonly entryPath?: string;
  readonly nodePath?: string;
  readonly fileFs?: BinaryTrustFs;
  readonly sweep?: () => boolean;
  readonly sweepBudgetMs?: number;
  readonly processes?: SweepProcesses;
  readonly clock?: SweepClock;
}

export interface AgyWorkspace {
  readonly cwd: string;
  readonly evidencePath: string;
  readonly bridgeName: string;
}
type Cause = "hook_format_unknown" | "hook_path_unsafe" | "workspace_unsafe";
export type AgyWorkspaceFault = { readonly code: "controls_unavailable"; readonly cause: Cause };
const refuse = (cause: Cause) => err({ code: "controls_unavailable", cause } as const);
const unsafe = refuse("workspace_unsafe");
type Evidence = { readonly status: Exclude<AgyHookEvidence, "no_deny_record"> }
  | { readonly status: "no_deny_record"; readonly allows: ReadonlyMap<string, number> };
export interface AgyWorkspaces {
  /** The hook allows only these tools. */
  readonly create: (tools?: readonly string[]) => Promise<Result<AgyWorkspace, AgyWorkspaceFault>>;
  readonly check: (workspace: AgyWorkspace) => Promise<Result<void, AgyWorkspaceFault>>;
  readonly readEvidence: (workspace: AgyWorkspace, reset?: boolean) => Promise<Evidence>;
  readonly markPending: (workspace: AgyWorkspace) => Promise<Result<void, AgyWorkspaceFault>>;
  readonly markStarted: (workspace: AgyWorkspace, pid: number, time: string) => Promise<Result<void, AgyWorkspaceFault>>;
  readonly remove: (workspace: AgyWorkspace) => Promise<Result<void, AgyWorkspaceFault>>;
}

const safeArg = (arg: string): boolean => {
  const body = arg.startsWith("/") ? arg.slice(1) : arg;
  return SAFE_ARG.exec(arg)?.[0] === arg && body.split("/").every((part) => part !== "" && part !== "." && part !== "..");
};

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
const folderMode = (stat: Stats, expected: number): boolean => isPrivateFolder(stat) && mode(stat) === expected;
const hookFile = (stat: Stats): boolean => stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.() && mode(stat) === 0o400;
const sameFile = (a: Stats, b: Stats): boolean =>
  a.dev === b.dev && a.ino === b.ino && a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs && a.size === b.size;
const evidenceFile = (stat: Stats): boolean => stat.isFile() && stat.uid === process.getuid?.()
  && mode(stat) === 0o600 && stat.nlink === 1;
const NO_FOLLOW = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const unavailable = { status: "evidence_unavailable" } as const;
const denied = { status: "deny_present" } as const;
const hasCode = (cause: unknown, code: string): boolean => cause instanceof Error && "code" in cause && cause.code === code;

// Local evidence files are optional, but a present file must be safe and stable.
const evidenceStat = async (path: string): Promise<Stats | undefined> => {
  try { return await lstat(path); }
  catch (cause) { if (hasCode(cause, "ENOENT")) return undefined; throw cause; }
};

const denialStatus = async (path: string): Promise<typeof unavailable | typeof denied | undefined> => {
  const stat = await evidenceStat(path);
  if (stat === undefined) return undefined;
  if (!evidenceFile(stat) || stat.size !== 0) return unavailable;
  const file = await open(path, constants.O_RDONLY | NO_FOLLOW);
  try { return sameFile(stat, await file.stat()) && sameFile(stat, await lstat(path)) ? denied : unavailable; }
  finally { await file.close(); }
};

const readAllows = async (path: string, reset: boolean): Promise<Evidence> => {
  const allows = new Map<string, number>();
  const stat = await evidenceStat(path);
  if (stat === undefined) return { status: "no_deny_record", allows };
  if (!evidenceFile(stat) || stat.size > AGY_FIXED_LIMITS.maxHookEvidenceBytes - AGY_ALLOW_RECORD_BYTES) return unavailable;
  const file = await open(path, (reset ? constants.O_RDWR : constants.O_RDONLY) | NO_FOLLOW);
  try {
    if (!sameFile(stat, await file.stat())) return unavailable;
    const data = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(data, 0, data.length, 0);
    if (bytesRead !== stat.size || !sameFile(stat, await file.stat()) || !sameFile(stat, await lstat(path))) return unavailable;
    const lines = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data.subarray(0, bytesRead)).split("\n");
    if (lines.pop() !== "") return unavailable;
    for (const key of lines) {
      if (!/^[0-9a-f]{64}$/u.test(key)) return unavailable;
      allows.set(key, (allows.get(key) ?? 0) + 1);
    }
    if (reset) {
      await file.truncate(0);
      const cleared = await file.stat();
      if (!evidenceFile(cleared) || cleared.size !== 0 || !sameFile(cleared, await lstat(path))) return unavailable;
    }
    return { status: "no_deny_record", allows };
  } finally { await file.close(); }
};

const ensureFolder = async (path: string): Promise<boolean> => {
  try { await mkdir(path, MODE); }
  catch (cause) { if (!hasCode(cause, "EEXIST")) return false; }
  return folderMode(await lstat(path), 0o700);
};

const pathsFor = (root: string) => {
  const cwd = join(root, "cwd");
  const agents = join(cwd, ".agents");
  const evidence = join(root, "evidence");
  return { cwd, agents, evidence, config: join(agents, "hooks.json"), tools: join(root, "bridge-tools"), evidencePath: join(evidence, "hook.jsonl") };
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
  const stat = await evidenceStat(path);
  if (stat === undefined) return { kind: "absent" } as const;
  if (!evidenceFile(stat) || stat.size > 64) return { kind: "unknown" } as const;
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
    return evidenceFile(stat) && sameFile(stat, await lstat(path));
  } finally { await file.close(); }
};

const staleOwnerGone = async (path: string, options: AgyWorkspaceOptions, active: () => boolean): Promise<boolean> => {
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
  const clock = options.clock ?? sweepClock;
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
  const afterTerm = await waitForGroup(CURSOR_KILL_GRACE_MS);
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

const hookConfig = (args: readonly string[]): Buffer => {
  const { name, event, matcher, timeoutSeconds: timeout } = AGY_HOOK_CONTRACT;
  const command = args.map((arg) => `'${arg}'`).join(" ");
  return Buffer.from(JSON.stringify({ [name]: { [event]: [{ matcher, hooks: [{ command, timeout }] }] } }));
};

const writeHookFile = async (path: string, content: Buffer): Promise<void> => {
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o400);
  try { await file.writeFile(content); }
  finally { await file.close(); }
};

const checkHookFile = async (path: string, expected: Buffer): Promise<Result<void, AgyWorkspaceFault>> => {
  const stat = await lstat(path);
  if (!hookFile(stat)) return unsafe;
  if (stat.size !== expected.length) return refuse("hook_format_unknown");
  const config = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await config.stat();
    if (!hookFile(opened) || !sameFile(stat, opened)) return unsafe;
    const data = Buffer.alloc(expected.length + 1);
    const { bytesRead } = await config.read(data, 0, data.length, 0);
    return bytesRead === expected.length && expected.equals(data.subarray(0, bytesRead))
      ? ok(undefined) : refuse("hook_format_unknown");
  } finally { await config.close(); }
};

export const prepareAgyWorkspaces = async (
  stateDir: string, port: number, options: AgyWorkspaceOptions = {},
): Promise<Result<AgyWorkspaces, AgyWorkspaceFault>> => {
  if (!isAbsolute(stateDir) || !Number.isInteger(port) || port < 1 || port > 65535) return unsafe;
  const fs = options.fileFs ?? liveFileFs;
  const nodePath = options.nodePath ?? process.execPath;
  const entryPath = options.entryPath ?? ENTRY;
  const node = resolveTrustedNode(nodePath, fs);
  const entry = resolveTrustedEntry(entryPath, fs);
  if (!node.ok || !entry.ok || !safeArg(node.value) || !safeArg(entry.value)) return refuse("hook_path_unsafe");
  const hookFilesTrusted = (): boolean => {
    const currentNode = resolveTrustedNode(nodePath, fs);
    const currentEntry = resolveTrustedEntry(entryPath, fs);
    return currentNode.ok && currentNode.value === node.value && currentEntry.ok && currentEntry.value === entry.value;
  };
  let state: string;
  try {
    const given = await lstat(stateDir);
    if (!isPrivateFolder(given)) return unsafe;
    state = await realpath(stateDir);
    if (!sameFile(given, await lstat(state))) return unsafe;
  } catch { return unsafe; }
  if (!safeArg(state)) return refuse("hook_path_unsafe");
  const providerPath = join(state, "agy");
  const portPath = join(providerPath, String(port));
  const privateParents = async (): Promise<boolean> => isPrivateFolder(await lstat(state))
    && folderMode(await lstat(providerPath), 0o700) && folderMode(await lstat(portPath), 0o700);
  const removeRoot = async (root: string, active: () => boolean = () => true): Promise<Result<void, AgyWorkspaceFault>> => {
    try {
      if (!await privateParents()) return unsafe;
      if (!folderMode(await lstat(root), 0o700)) return unsafe;
      const { cwd, agents, evidence } = pathsFor(root);
      for (const path of [cwd, agents, evidence]) {
        if (!active()) return ok(undefined);
        if (!await restoreFolder(path, active)) return unsafe;
      }
      if (active()) await rm(root, { recursive: true, force: true });
      return ok(undefined);
    } catch (cause) { return hasCode(cause, "ENOENT") ? ok(undefined) : unsafe; }
  };
  try {
    if (!isPrivateFolder(await lstat(state)) || !await ensureFolder(providerPath) || !await ensureFolder(portPath)) return unsafe;
    const sweep = options.sweep ?? (() => true);
    const budget = Math.min(MAX_SWEEP_MS, options.sweepBudgetMs ?? MAX_SWEEP_MS);
    if (sweep() && budget > 0) {
      const clock = options.clock ?? sweepClock;
      const deadline = clock.now() + budget;
      let finished = false;
      let timer: NodeJS.Timeout | undefined;
      const active = () => !finished && clock.now() < deadline && sweep();
      const scan = async () => {
        const stale = await sweepTargets(portPath, active);
        if (stale === undefined) return active() ? unsafe : ok(undefined);
        for (const root of stale) {
          if (!active()) break;
          if (!await privateParents() || !folderMode(await lstat(root), 0o700)) return unsafe;
          const gone = await staleOwnerGone(join(root, OWNER_RECORD), options, active).catch(() => false);
          if (!gone || !active()) continue;
          const removed = await removeRoot(root, active);
          if (!removed.ok) return removed;
        }
        return ok(undefined);
      };
      const bound = new Promise<Result<void, AgyWorkspaceFault>>((resolve) => {
        timer = setTimeout(() => resolve(ok(undefined)), budget);
      });
      try {
        const swept = await Promise.race([scan(), bound]);
        if (!swept.ok) return swept;
      } finally { finished = true; clearTimeout(timer); }
    }
  } catch { return unsafe; }

  const owned = new WeakMap<AgyWorkspace, { readonly root: string; readonly config: Buffer; readonly tools: Buffer }>();
  return ok({
    create: async (offered = []) => {
      let root: string | undefined;
      let created = false;
      let ready = false;
      try {
        root = join(portPath, randomUUID());
        const paths = pathsFor(root);
        const bridge = bridgeName();
        const args = [node.value, entry.value, "--bridge", bridge, "--evidence", paths.evidencePath];
        if (!args.every(safeArg) || !hookFilesTrusted()) return refuse("hook_path_unsafe");
        if (!await privateParents()) return unsafe;
        await mkdir(root, MODE);
        created = true;
        if (!folderMode(await lstat(root), 0o700)) return unsafe;
        await mkdir(paths.cwd, MODE);
        await mkdir(paths.evidence, MODE);
        await mkdir(paths.agents, MODE);
        const config = hookConfig(args);
        const tools = Buffer.from(offered.map((tool) => `${agyBridgeKey(bridge, tool)}\n`).join(""));
        if (tools.length > AGY_FIXED_LIMITS.maxHookToolsBytes) return unsafe;
        await writeHookFile(paths.config, config);
        await writeHookFile(paths.tools, tools);
        for (const path of [paths.agents, paths.cwd]) {
          const dir = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
          try {
            if (!folderMode(await dir.stat(), 0o700)) return unsafe;
            await dir.chmod(0o500);
          } finally { await dir.close(); }
        }
        if (!folderMode(await lstat(paths.cwd), 0o500) || !folderMode(await lstat(paths.agents), 0o500)
          || !folderMode(await lstat(paths.evidence), 0o700)) return unsafe;
        const verified = await checkHookFile(paths.config, config);
        if (!verified.ok) return verified;
        const listed = await checkHookFile(paths.tools, tools);
        if (!listed.ok) return listed;
        const workspace = Object.freeze({ cwd: paths.cwd, evidencePath: paths.evidencePath, bridgeName: bridge });
        owned.set(workspace, { root, config, tools });
        ready = true;
        return ok(workspace);
      } catch { return unsafe; }
      finally { if (root !== undefined && created && !ready) await removeRoot(root); }
    },
    check: async (workspace) => {
      const info = owned.get(workspace);
      if (info === undefined) return unsafe;
      if (!hookFilesTrusted()) return refuse("hook_path_unsafe");
      const { cwd, agents, evidence, config, tools } = pathsFor(info.root);
      try {
        if (!await privateParents() || !folderMode(await lstat(info.root), 0o700)
          || !folderMode(await lstat(cwd), 0o500) || !folderMode(await lstat(agents), 0o500)
          || !folderMode(await lstat(evidence), 0o700)) return unsafe;
        const checked = await checkHookFile(config, info.config);
        return checked.ok ? await checkHookFile(tools, info.tools) : checked;
      } catch { return unsafe; }
    },
    readEvidence: async (workspace, reset = false) => {
      const info = owned.get(workspace);
      if (info === undefined) return unavailable;
      const { evidence, evidencePath } = pathsFor(info.root);
      const marker = join(evidence, AGY_DENIAL_MARKER);
      try {
        if (!await privateParents() || !folderMode(await lstat(info.root), 0o700)) return unavailable;
        const folder = await lstat(evidence);
        if (!folderMode(folder, 0o700)) return unavailable;
        const denial = await denialStatus(marker);
        const status = denial ?? await readAllows(evidencePath, reset);
        const latest = denial === undefined ? await denialStatus(marker) : denial;
        const current = await lstat(evidence);
        if (!folderMode(current, 0o700) || folder.dev !== current.dev || folder.ino !== current.ino) return unavailable;
        return latest ?? status;
      } catch { return unavailable; }
    },
    markPending: async (workspace) => {
      const info = owned.get(workspace);
      if (info === undefined) return unsafe;
      try {
        if (!await privateParents() || !folderMode(await lstat(info.root), 0o700)) return unsafe;
        return await writeOwner(join(info.root, OWNER_RECORD), PENDING) ? ok(undefined) : unsafe;
      } catch { return unsafe; }
    },
    markStarted: async (workspace, pid, time) => {
      const info = owned.get(workspace);
      if (info === undefined || !groupNumber(pid) || !START_TIME.test(time)) return unsafe;
      const path = join(info.root, OWNER_RECORD);
      const staged = `${path}.${randomUUID()}`;
      try {
        if (!await privateParents() || !folderMode(await lstat(info.root), 0o700)) return unsafe;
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
