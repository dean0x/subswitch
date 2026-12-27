import { randomBytes } from "node:crypto";
import { lstatSync, realpathSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  prepareAcpWorkspaces, workspaceClock, type AcpWorkspaceFault, type AcpWorkspaceOptions, type AcpWorkspaceProfile, type AcpWorkspaces,
} from "./acp-workspace.js";
import { readBoundedRegularFile } from "./bounded-file.js";
import { DEVIN_CONFIG_PATH } from "./devin-contract.js";
import type { DevinCommandFolders } from "./devin-runner.js";
import { object } from "./plain-object.js";
import { err, ok, type Result } from "./result.js";
import { ensureStateDir, isPrivateFolder } from "./routing/state-dir.js";

const MAX_STATE_DEPTH = 128;
const MAX_MCP_CONFIG_BYTES = 4096;
const MCP_CONFIG = "mcp_config.json";
const HOOK_PROOF_MS = 5_000;
const HOOK_POLL_MS = 25;
const MAX_HOOK_PROOF_BYTES = 64;
const EMPTY_MCP_CONFIG = /^[ \t\r\n]*\{[ \t\r\n]*(?:"mcpServers"[ \t\r\n]*:[ \t\r\n]*\{[ \t\r\n]*\}[ \t\r\n]*)?\}[ \t\r\n]*$/u;
const unsafe = err({ code: "controls_unavailable", cause: "workspace_unsafe" } as const);
const changed = err({ code: "controls_unavailable", cause: "config_changed" } as const);
const unconfirmed = err({ code: "hooks_unconfirmed" } as const);
const inRepository = err({ code: "state_in_repository" } as const);
const pass = ok(undefined);
type Cause = "config_changed" | "state_in_repository";
type StateFault = typeof unsafe.error | typeof inRepository.error;
export type DevinWorkspaceFault = AcpWorkspaceFault<Cause> | typeof inRepository.error;
export interface DevinWorkspace extends DevinCommandFolders {
  readonly bridgeName: string;
  /** The start hook writes this value. It is new for each start. */
  readonly hookProof: string;
}
export type DevinWorkspaces = Omit<AcpWorkspaces<DevinWorkspace, Cause>, "check" | "checkedRoot"> & {
  readonly checkControls: AcpWorkspaces<DevinWorkspace, Cause>["check"];
  /** Wait until Devin ran the start hook of this workspace. Send no prompt before that. */
  readonly confirmHooks: (workspace: DevinWorkspace) => Promise<Result<void, typeof unconfirmed.error>>;
};

// Check both the given path and the real ancestors of its nearest existing folder.
export const checkDevinState = (stateDir: string): Result<void, StateFault> => {
  if (!isAbsolute(stateDir) || stateDir.includes("\0")) return unsafe;
  let canonical: string | undefined;
  const scan = (start: string, findCanonical: boolean): Result<void, StateFault> => {
    let path = start;
    for (let depth = 0; depth < MAX_STATE_DEPTH; depth++) {
      if (lstatSync(join(path, ".git"), { throwIfNoEntry: false }) !== undefined) return inRepository;
      if (findCanonical && canonical === undefined && lstatSync(path, { throwIfNoEntry: false }) !== undefined) {
        const real = realpathSync(path);
        if (!lstatSync(real).isDirectory()) return unsafe;
        canonical = real === path ? start : real;
      }
      const parent = dirname(path);
      if (parent === path) return pass;
      path = parent;
    }
    return unsafe;
  };
  const given = normalize(stateDir);
  try {
    const checked = scan(given, true);
    if (!checked.ok) return checked;
    if (canonical === undefined) return unsafe;
    return canonical === given ? pass : scan(canonical, false);
  } catch { return unsafe; }
};

export const devinHookFiles = (cwd: string) => ({ ready: join(dirname(cwd), "hook-ready"), blocked: join(dirname(cwd), "hook-blocked") });
export const quoted = (path: string): string => `'${path.replaceAll("'", "'\\''")}'`;

// The hook pattern has no lookahead. So list each point at which a name can differ from our MCP names.
// No name here is the start of another one, and each name has only letters, digits and "_".
// The pattern covers the full name, so it also works if Devin compares the full name.
const otherToolNames = (bridge: string): string => {
  const names = ["mcp_call_tool", "mcp_list_servers", "mcp_list_tools"], tools = `mcp__${bridge}__`;
  const next = new Map<string, Set<string>>();
  for (const name of [...names, tools]) for (let i = 0; i < name.length; i++) {
    const start = name.slice(0, i);
    next.set(start, (next.get(start) ?? new Set()).add(name.charAt(i)));
  }
  const different = [...next].map(([start, letters]) => `${start}($|[^${[...letters].join("")}])`);
  return `^(${[...different, ...names.map(name => `${name}[\\s\\S]`)].join("|")})[\\s\\S]*$`;
};

// Use only commands that each shell has. A failed record must not change exit code 2, which blocks the tool.
// With `fail_closed`, Devin also blocks the tool if the hook can not run.
const pinnedHooks = ({ bridgeName, cwd, hookProof }: DevinWorkspace) => {
  const { ready, blocked } = devinHookFiles(cwd);
  return {
    SessionStart: [{ hooks: [{ type: "command", command: `umask 077; echo ${hookProof} > ${quoted(ready)}` }] }],
    PreToolUse: [{ matcher: otherToolNames(bridgeName),
      hooks: [{ type: "command", command: `echo 1 > ${quoted(blocked)}; exit 2`, timeout: 60, fail_closed: true }] }],
  };
};

const pinnedConfig = (workspace: DevinWorkspace) => ({
  auto_update: false, subagents_enabled: false, process_model: "in-process", permission_mode: "normal",
  read_config_from: { agents_standard: false, cursor: false, windsurf: false, claude: false, copilot: false,
    codex: false, kiro: false, opencode: false, zed: false, cloud: false },
  disabled_tools: ["read", "edit", "write", "grep", "glob", "exec", "get_output", "kill_shell", "notebook_read",
    "webfetch", "web_search", "code_search", "browser_preview", "close_browser_preview", "browser_tab",
    "run_subagent", "read_subagent", "request_scope", "ask_user_question", "exit_plan_mode", "add_workspace_directory",
    "todo", "sidekick", "update_goal", "scripted_tools", "mcp_read_resource", "skill", "read_page_content", "fetch",
    "apply_patch", "find_file_by_name", "notebook_edit", "shell_command", "todo_write", "update_plan", "view_image", "write_plan",
    "write_to_process", "computer"],
  permissions: { deny: ["read", "edit", "write", "grep", "glob", "exec", "Read(**)", "Write(**)", "Exec(*)", "Fetch(*)"],
    allow: ["mcp_list_servers", "mcp_list_tools"], ask: [`mcp__${workspace.bridgeName}__*`] },
  hooks: pinnedHooks(workspace),
});

const compact = (text: string): string => text.replace(/[ \t\r\n]/gu, "");
// The CLI rewrites its config at session start and adds one format version. Refuse each other change.
const acceptConfigRewrite = (pinned: object) => (data: Buffer): boolean => {
  try {
    const text = data.toString("utf8");
    const parsed = object(JSON.parse(text));
    if (parsed === undefined) return false;
    const { version, ...controls } = parsed;
    // With no white space on each side, a different text shows a repeated key.
    return typeof version === "number" && Number.isSafeInteger(version) && version >= 0
      && compact(JSON.stringify(parsed)) === compact(text) && isDeepStrictEqual(controls, pinned);
  } catch { return false; }
};

const ownFile = { noFollow: true,
  acceptStat: (stat: Stats) => stat.uid === process.getuid?.() && (stat.mode & 0o022) === 0 && stat.nlink === 1 };
const emptyMcpConfig = (path: string): boolean => {
  const data = readBoundedRegularFile(path, MAX_MCP_CONFIG_BYTES, ownFile);
  return data.ok && (data.value === undefined || EMPTY_MCP_CONFIG.test(data.value.toString("utf8")));
};

const checkMcpConfigs = (workspace: DevinWorkspace): Result<void, typeof changed.error> => {
  try {
    const config = dirname(join(workspace.configHome, DEVIN_CONFIG_PATH));
    if (!emptyMcpConfig(join(config, MCP_CONFIG))) return changed;
    const project = join(workspace.cwd, ".devin");
    const stat = lstatSync(project, { throwIfNoEntry: false });
    if (stat === undefined) return pass;
    return isPrivateFolder(stat) && emptyMcpConfig(join(project, MCP_CONFIG))
      && emptyMcpConfig(join(project, "mcp_config.local.json")) ? pass : changed;
  } catch { return changed; }
};

const confirmHooks = async ({ cwd, hookProof }: DevinWorkspace, clock: NonNullable<AcpWorkspaceOptions["clock"]>):
Promise<Result<void, typeof unconfirmed.error>> => {
  const { ready } = devinHookFiles(cwd), deadline = clock.now() + HOOK_PROOF_MS;
  for (let i = 0; i <= HOOK_PROOF_MS / HOOK_POLL_MS && clock.now() < deadline; i++) {
    const data = readBoundedRegularFile(ready, MAX_HOOK_PROOF_BYTES, ownFile);
    if (data.ok && data.value?.toString("utf8") === `${hookProof}\n`) return pass;
    await clock.wait(HOOK_POLL_MS);
  }
  return unconfirmed;
};

const profile: AcpWorkspaceProfile<DevinWorkspace, Cause> = {
  providerFolder: "devin",
  folders: [
    { path: "cwd", mode: 0o500 }, { path: "home", mode: 0o700 }, { path: "config", mode: 0o700 },
    { path: "config/devin", mode: 0o700 }, { path: "sessions", mode: 0o700 },
  ],
  contentMismatch: "config_changed",
  prepare: () => ok({
    checkState: (state) => {
      const checked = checkDevinState(state);
      if (checked.ok) return checked;
      return checked.error.code === "state_in_repository"
        ? err({ code: "controls_unavailable", cause: "state_in_repository" }) : unsafe;
    },
    createWorkspace: (root, bridgeName) => ok({ bridgeName, hookProof: randomBytes(16).toString("hex"), cwd: join(root, "cwd"), home: join(root, "home"),
      configHome: join(root, "config"), sessions: join(root, "sessions") }),
    pinnedFiles: (_root, workspace) => {
      const config = pinnedConfig(workspace);
      return ok([{ path: join(workspace.configHome, DEVIN_CONFIG_PATH), content: Buffer.from(JSON.stringify(config)),
        acceptRewrite: acceptConfigRewrite(config) }]);
    },
    check: () => pass,
  }),
};

const prepare = async (stateDir: string, scope: number | "commands", options?: AcpWorkspaceOptions):
Promise<Result<AcpWorkspaces<DevinWorkspace, Cause>, DevinWorkspaceFault>> => {
  const outside = checkDevinState(stateDir);
  if (!outside.ok) return outside;
  const result = await prepareAcpWorkspaces(stateDir, scope, profile, options);
  return !result.ok && result.error.cause === "state_in_repository" ? inRepository : result;
};

export const prepareDevinWorkspaces = async (stateDir: string, port: number, options?: AcpWorkspaceOptions):
Promise<Result<DevinWorkspaces, DevinWorkspaceFault>> => {
  const result = await prepare(stateDir, port, options);
  if (!result.ok) return result;
  const { create, check, markPending, markStarted, remove } = result.value;
  return ok({ create, markPending, markStarted, remove, checkControls: async (workspace) => {
    const checked = await check(workspace);
    return checked.ok ? checkMcpConfigs(workspace) : checked;
  }, confirmHooks: (workspace) => confirmHooks(workspace, options?.clock ?? workspaceClock) });
};

/** The callback must wait for the command to stop before it returns. */
export const withDevinCommandFolders = async <T, E>(
  stateDir: string, run: (folders: DevinCommandFolders) => Promise<Result<T, E>>,
): Promise<Result<T, DevinWorkspaceFault | E>> => {
  const checked = checkDevinState(stateDir);
  if (!checked.ok) return checked;
  if (!(await ensureStateDir(stateDir)).ok) return unsafe;
  const prepared = await prepare(stateDir, "commands");
  if (!prepared.ok) return prepared;
  const { create, remove } = prepared.value;
  const created = await create();
  if (!created.ok) return created;
  let result: Result<T, DevinWorkspaceFault | E>;
  try { result = await run(created.value); }
  catch { result = unsafe; }
  const removed = await remove(created.value);
  return removed.ok ? result : removed;
};
