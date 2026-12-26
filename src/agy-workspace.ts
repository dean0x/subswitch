import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  folderMode, NO_FOLLOW, optionalStat, prepareAcpWorkspaces, privateFileMode, sameFile,
  type AcpWorkspaceFault, type AcpWorkspaceOptions, type AcpWorkspaceProfile,
} from "./acp-workspace.js";
export type { AcpStartTime as AgyStartTime } from "./acp-workspace.js";
import { AGY_HOOK_CONTRACT } from "./agy-contract.js";
import { AGY_ALLOW_RECORD_BYTES, AGY_DENIAL_MARKER, agyBridgeKey, type AgyHookEvidence } from "./agy-controls.js";
import { AGY_FIXED_LIMITS } from "./agy-limits.js";
import { livePrivateGroup, resolveTrustedExecutable, resolveTrustedFile, type BinaryTrustFs } from "./binary-trust.js";
import { err, ok, type Result } from "./result.js";

const SAFE_ARG = /^[A-Za-z0-9._/-]+$/;
const ENTRY = fileURLToPath(new URL("./agy-deny-hook.js", import.meta.url));
const liveFileFs: BinaryTrustFs = {
  uid: process.getuid?.(), platform: process.platform, realpath: realpathSync, lstat: lstatSync,
  checkExecutable: (path) => accessSync(path, constants.X_OK), privateGroup: livePrivateGroup(process.getuid?.()),
};

const resolveTrustedNode = (nodePath: string, fs: BinaryTrustFs) =>
  resolveTrustedExecutable(nodePath, fs, { allowHomebrewCellar: true });
const resolveTrustedEntry = (entryPath: string, fs: BinaryTrustFs) =>
  resolveTrustedFile(entryPath, fs, { allowHomebrewLib: true });

export interface AgyWorkspaceOptions extends AcpWorkspaceOptions {
  readonly entryPath?: string;
  readonly nodePath?: string;
  readonly fileFs?: BinaryTrustFs;
}

export interface AgyWorkspace {
  readonly cwd: string;
  readonly evidencePath: string;
  readonly bridgeName: string;
}
type Cause = "hook_format_unknown" | "hook_path_unsafe";
export type AgyWorkspaceFault = AcpWorkspaceFault<Cause>;
const hookUnsafe = err({ code: "controls_unavailable", cause: "hook_path_unsafe" } as const);
const workspaceUnsafe = err({ code: "controls_unavailable", cause: "workspace_unsafe" } as const);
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

const unavailable = { status: "evidence_unavailable" } as const;
const denied = { status: "deny_present" } as const;

// Local evidence files are optional, but a present file must be safe and stable.
const denialStatus = async (path: string): Promise<typeof unavailable | typeof denied | undefined> => {
  const stat = await optionalStat(path);
  if (stat === undefined) return undefined;
  if (!privateFileMode(stat, 0o600) || stat.size !== 0) return unavailable;
  const file = await open(path, constants.O_RDONLY | NO_FOLLOW);
  try { return sameFile(stat, await file.stat()) && sameFile(stat, await lstat(path)) ? denied : unavailable; }
  finally { await file.close(); }
};

const readAllows = async (path: string, reset: boolean): Promise<Evidence> => {
  const allows = new Map<string, number>();
  const stat = await optionalStat(path);
  if (stat === undefined) return { status: "no_deny_record", allows };
  if (!privateFileMode(stat, 0o600) || stat.size > AGY_FIXED_LIMITS.maxHookEvidenceBytes - AGY_ALLOW_RECORD_BYTES) return unavailable;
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
      if (!privateFileMode(cleared, 0o600) || cleared.size !== 0 || !sameFile(cleared, await lstat(path))) return unavailable;
    }
    return { status: "no_deny_record", allows };
  } finally { await file.close(); }
};

const hookConfig = (args: readonly string[]): Buffer => {
  const { name, event, matcher, timeoutSeconds: timeout } = AGY_HOOK_CONTRACT;
  const command = args.map((arg) => `'${arg}'`).join(" ");
  return Buffer.from(JSON.stringify({ [name]: { [event]: [{ matcher, hooks: [{ command, timeout }] }] } }));
};

const evidenceFolder = (root: string) => join(root, "evidence");
const hookEvidencePath = (root: string) => join(evidenceFolder(root), "hook.jsonl");

const workspaceProfile = (options: AgyWorkspaceOptions): AcpWorkspaceProfile<AgyWorkspace, Cause> => ({
  providerFolder: "agy",
  folders: [{ path: "cwd", mode: 0o500 }, { path: "cwd/.agents", mode: 0o500 }, { path: "evidence", mode: 0o700 }],
  contentMismatch: "hook_format_unknown",
  prepare: () => {
    const fs = options.fileFs ?? liveFileFs;
    const nodePath = options.nodePath ?? process.execPath;
    const entryPath = options.entryPath ?? ENTRY;
    const node = resolveTrustedNode(nodePath, fs);
    const entry = resolveTrustedEntry(entryPath, fs);
    if (!node.ok || !entry.ok || !safeArg(node.value) || !safeArg(entry.value)) return hookUnsafe;
    const hookFilesTrusted = (): boolean => {
      const currentNode = resolveTrustedNode(nodePath, fs);
      const currentEntry = resolveTrustedEntry(entryPath, fs);
      return currentNode.ok && currentNode.value === node.value && currentEntry.ok && currentEntry.value === entry.value;
    };
    const argsFor = (workspace: AgyWorkspace) =>
      [node.value, entry.value, "--bridge", workspace.bridgeName, "--evidence", workspace.evidencePath];
    return ok({
      checkState: (state) => safeArg(state) ? ok(undefined) : hookUnsafe,
      createWorkspace: (root, bridgeName) => {
        const workspace = { cwd: join(root, "cwd"), evidencePath: hookEvidencePath(root), bridgeName };
        return argsFor(workspace).every(safeArg) && hookFilesTrusted() ? ok(workspace) : hookUnsafe;
      },
      check: () => hookFilesTrusted() ? ok(undefined) : hookUnsafe,
      pinnedFiles: (root, workspace, offered) => {
        const config = hookConfig(argsFor(workspace));
        const tools = Buffer.from(offered.map((tool) => `${agyBridgeKey(workspace.bridgeName, tool)}\n`).join(""));
        if (tools.length > AGY_FIXED_LIMITS.maxHookToolsBytes) return workspaceUnsafe;
        return ok([
          { path: join(workspace.cwd, ".agents", "hooks.json"), content: config },
          { path: join(root, "bridge-tools"), content: tools },
        ]);
      },
    });
  },
});

export const prepareAgyWorkspaces = async (
  stateDir: string, port: number, options: AgyWorkspaceOptions = {},
): Promise<Result<AgyWorkspaces, AgyWorkspaceFault>> => {
  const prepared = await prepareAcpWorkspaces(stateDir, port, workspaceProfile(options), options);
  if (!prepared.ok) return prepared;
  const { create, check, checkedRoot, markPending, markStarted, remove } = prepared.value;
  return ok({
    create,
    check,
    readEvidence: async (workspace, reset = false) => {
      const root = await checkedRoot(workspace);
      if (!root.ok) return unavailable;
      const evidence = evidenceFolder(root.value);
      const marker = join(evidence, AGY_DENIAL_MARKER);
      try {
        const folder = await lstat(evidence);
        if (!folderMode(folder, 0o700)) return unavailable;
        const denial = await denialStatus(marker);
        const status = denial ?? await readAllows(workspace.evidencePath, reset);
        const latest = denial === undefined ? await denialStatus(marker) : denial;
        const current = await lstat(evidence);
        if (!folderMode(current, 0o700) || folder.dev !== current.dev || folder.ino !== current.ino) return unavailable;
        return latest ?? status;
      } catch { return unavailable; }
    },
    markPending,
    markStarted,
    remove,
  });
};
