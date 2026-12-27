import { join } from "node:path";
import {
  prepareAcpWorkspaces, withAcpCommandFolders, workspaceClock, type AcpWorkspaceFault, type AcpWorkspaceOptions, type AcpWorkspaceProfile, type AcpWorkspaces,
} from "./acp-workspace.js";
import { checkDevinState } from "./devin-workspace.js";
import { GROK_GUARD_PATH, GROK_HOOK_LIMIT_S } from "./grok-contract.js";
import { GROK_GUARD_HEADER, grokGuardFiles, hookCommand, type GrokGuard, type GrokGuardRecord } from "./grok-guard.js";
import { err, ok, type Result } from "./result.js";

export const HOOK_PROOF_MS = 5_000;
export const HOOK_POLL_MS = 25;
/** The time limit of curl stays below the hook limit, so the command itself always gives the decision. */
const REPLY_LIMIT_S = 5;
const SILENT_REPLY_LIMIT_S = 0.3;
const unsafe = err({ code: "controls_unavailable", cause: "workspace_unsafe" } as const);
const unconfirmed = err({ code: "hooks_unconfirmed" } as const);
const inRepository = err({ code: "state_in_repository" } as const);
type Cause = "config_changed" | "state_in_repository";
export type GrokWorkspaceFault = AcpWorkspaceFault<Cause> | typeof inRepository.error;

export interface GrokWorkspace {
  readonly bridgeName: string;
  /** The empty folder in which Grok runs. */
  readonly cwd: string;
  readonly pluginDir: string;
  readonly tmp: string;
  /** Hook files for the self-test. Grok does not load them. */
  readonly faultDirs: Readonly<Record<keyof GrokGuardRecord["keys"]["faults"], string>>;
  readonly guard: GrokGuardRecord;
}

export type GrokCommandFolders = Pick<GrokWorkspace, "cwd" | "tmp">;

export type GrokWorkspaces = Omit<AcpWorkspaces<GrokWorkspace, Cause>, "check" | "checkedRoot"> & {
  readonly checkControls: AcpWorkspaces<GrokWorkspace, Cause>["check"];
  /** Wait until Grok ran the start hook of this workspace. Send no prompt before that. */
  readonly confirmHooks: (workspace: GrokWorkspace) => Promise<Result<void, typeof unconfirmed.error>>;
};

const curlConfig = (port: number, secret: string, seconds: number): string => [
  "silent", "fail", 'noproxy = "*"', `max-time = ${seconds}`, 'data-binary = "@-"',
  `header = "${GROK_GUARD_HEADER}: ${secret}"`, `url = "http://127.0.0.1:${port}${GROK_GUARD_PATH}"`, "",
].join("\n");

// The start hook decides nothing, and Grok ignores `failClosed` for it. So only the tool hook has that option.
const hooksConfig = (pluginDir: string): string => {
  const hook = (command: string, more: object = {}) => [{ hooks: [{ type: "command", command, timeout: GROK_HOOK_LIMIT_S, ...more }] }];
  return JSON.stringify({ hooks: {
    SessionStart: hook(hookCommand(pluginDir, "SessionStart")),
    PreToolUse: hook(hookCommand(pluginDir, "PreToolUse"), { failClosed: true }),
  } });
};

const guardFiles = (folder: string, port: number, secret: string, replyValue: string, seconds: number) => {
  const { curl, reply } = grokGuardFiles(folder);
  return [{ path: curl, content: Buffer.from(curlConfig(port, secret, seconds)) },
    { path: reply, content: Buffer.from(`${replyValue}\n`) }];
};

type GrokControls = ReturnType<AcpWorkspaceProfile<GrokWorkspace, Cause>["prepare"]>;
type CheckState = Extract<GrokControls, { ok: true }>["value"]["checkState"];

const checkState: CheckState = (state) => {
  const checked = checkDevinState(state);
  if (checked.ok) return checked;
  return checked.error.code === "state_in_repository"
    ? err({ code: "controls_unavailable", cause: "state_in_repository" }) : unsafe;
};

const profile = (port: number, guard: GrokGuard, maxHeldCalls: number): AcpWorkspaceProfile<GrokWorkspace, Cause> => ({
  providerFolder: "grok",
  folders: [
    { path: "work", mode: 0o500 }, { path: "plugin", mode: 0o500 }, { path: "plugin/hooks", mode: 0o500 }, { path: "tmp", mode: 0o700 },
    { path: "fault-drop", mode: 0o500 }, { path: "fault-silent", mode: 0o500 }, { path: "fault-wrong", mode: 0o500 },
  ],
  contentMismatch: "config_changed",
  prepare: () => ok({
    checkState,
    createWorkspace: (root, bridgeName) => ok({
      bridgeName, cwd: join(root, "work"), pluginDir: join(root, "plugin"), tmp: join(root, "tmp"),
      faultDirs: { drop: join(root, "fault-drop"), silent: join(root, "fault-silent"), wrong: join(root, "fault-wrong") },
      guard: guard.record(bridgeName, maxHeldCalls),
    }),
    pinnedFiles: (_root, { pluginDir, faultDirs, guard: { keys } }) => ok([
      { path: grokGuardFiles(pluginDir).hooks, content: Buffer.from(hooksConfig(pluginDir)) },
      ...guardFiles(pluginDir, port, keys.secret, keys.replyValue, REPLY_LIMIT_S),
      // A fault folder differs from the plugin folder only in its secret and, for the silent one, its time limit.
      ...guardFiles(faultDirs.drop, port, keys.faults.drop, keys.replyValue, REPLY_LIMIT_S),
      ...guardFiles(faultDirs.silent, port, keys.faults.silent, keys.replyValue, SILENT_REPLY_LIMIT_S),
      ...guardFiles(faultDirs.wrong, port, keys.faults.wrong, keys.replyValue, REPLY_LIMIT_S),
    ]),
    check: () => ok(undefined),
  }),
});

/** The folders of one command of the program. A command has no guard and no pinned file. */
const commandProfile: AcpWorkspaceProfile<GrokCommandFolders, Cause> = {
  providerFolder: "grok",
  folders: [{ path: "work", mode: 0o500 }, { path: "tmp", mode: 0o700 }],
  contentMismatch: "config_changed",
  prepare: () => ok({
    checkState,
    createWorkspace: (root) => ok({ cwd: join(root, "work"), tmp: join(root, "tmp") }),
    pinnedFiles: () => ok([]),
    check: () => ok(undefined),
  }),
};

export const withGrokCommandFolders = async <T, E>(
  stateDir: string, run: (folders: GrokCommandFolders) => Promise<Result<T, E>>,
): Promise<Result<T, GrokWorkspaceFault | E>> => {
  const outside = checkDevinState(stateDir);
  return outside.ok
    ? withAcpCommandFolders(stateDir, () => prepareAcpWorkspaces(stateDir, "commands", commandProfile), run) : outside;
};

const confirmHooks = async ({ guard }: GrokWorkspace, clock: NonNullable<AcpWorkspaceOptions["clock"]>):
Promise<Result<void, typeof unconfirmed.error>> => {
  const deadline = clock.now() + HOOK_PROOF_MS;
  for (let i = 0; i <= HOOK_PROOF_MS / HOOK_POLL_MS; i++) {
    if (guard.started()) return ok(undefined);
    if (clock.now() >= deadline) break;
    await clock.wait(HOOK_POLL_MS);
  }
  return unconfirmed;
};

export const prepareGrokWorkspaces = async (
  stateDir: string, port: number, { guard, maxHeldCalls }: { readonly guard: GrokGuard; readonly maxHeldCalls: number },
  options?: AcpWorkspaceOptions,
): Promise<Result<GrokWorkspaces, GrokWorkspaceFault>> => {
  const outside = checkDevinState(stateDir);
  if (!outside.ok) return outside;
  const prepared = await prepareAcpWorkspaces(stateDir, port, profile(port, guard, maxHeldCalls), options);
  if (!prepared.ok) return prepared.error.cause === "state_in_repository" ? inRepository : prepared;
  const { create, check, markPending, markStarted, remove } = prepared.value;
  const end = async (workspace: GrokWorkspace) => {
    workspace.guard.end();
    return remove(workspace);
  };
  return ok({
    create: async (tools = []) => {
      const created = await create(tools);
      if (!created.ok || created.value.guard.open(tools).ok) return created;
      await end(created.value);
      return unsafe;
    },
    markPending, markStarted, remove: end, checkControls: check,
    confirmHooks: (workspace) => confirmHooks(workspace, options?.clock ?? workspaceClock),
  });
};
