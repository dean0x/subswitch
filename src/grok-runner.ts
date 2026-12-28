import { dirname, join, sep } from "node:path";
import { ACP_FIXED_LIMITS } from "./acp-limits.js";
import { checkExecutableLinks, homebrewCaskroomFor, HOMEBREW_PREFIXES, type LinkedBinaryTrustFs } from "./binary-trust.js";
import { readBoundedRegularFile } from "./bounded-file.js";
import {
  cliInstallFolders, isSameBinaryFile, resolveCliBinary, supportedCliVersion, type CliBinaryFs, type CliBinaryStat,
} from "./cli-binary.js";
import {
  cliChildEnv, readCliAnyExitOutput, readCliCommandOutput, trackCliProcess,
  type CliProcess, type CliSpawn, type SignalGroup, type createCliGroupOwner,
} from "./cli-process.js";
import { checkDevinState } from "./devin-workspace.js";
import {
  GROK_ENV, GROK_HOMEBREW_CASK, GROK_HOOK_LIMIT_S, GROK_MIN_VERSION, GROK_OWN_TOOL_NAMES, GROK_VERSION_LINE,
  GROK_SHELL, GROK_VERSION_MAX_BYTES, GROK_VERSION_TIMEOUT_MS, grokStartArgs,
} from "./grok-contract.js";
import type { GrokErrorCode } from "./grok-errors.js";
import { GROK_HOOK_ALLOW, GROK_HOOK_DENY, GROK_LOOKUP_TOOL, grokGuardFiles, hookCommand } from "./grok-guard.js";
import type { GrokCommandFolders, GrokWorkspace } from "./grok-workspace.js";
import { object } from "./plain-object.js";
import { err, ok, type Result } from "./result.js";

const TRUST = { allowHomebrewCaskroom: GROK_HOMEBREW_CASK };
const MAX_HOOKS_FILE_BYTES = 64 * 1024;
const MAX_HOOK_OUTPUT_BYTES = 4_096;

type LayoutFault = Extract<GrokErrorCode, "binary_missing" | "launcher_unverified">;
type GuardTestFault = "guard_failed" | "guard_timeout";
export type GrokStartFault = LayoutFault | GuardTestFault | Extract<GrokErrorCode, "controls_unavailable" | "program_changed"
  | "relay_shutting_down" | "start_failed" | "start_timeout" | "version_unsupported" | "version_untested">;
type ProcessFault = "process_exited" | "acp_protocol" | "start_failed";
export type GrokProcess = CliProcess<ProcessFault> & { readonly pid: number | undefined };
export interface GrokInstall { readonly binaryPath: string }
/** The installer of Grok uses its own folder below the home folder. */
export const grokInstallFolders = (home: string): readonly string[] => cliInstallFolders(home, [join(home, ".grok", "bin")]);

export interface GrokRunnerIo {
  readonly env: Readonly<NodeJS.ProcessEnv>;
  /** The home folder of the user. The repository rule does not apply to an install folder below it. */
  readonly home: string;
  /** The lookup searches these folders after PATH. The child does not get them. */
  readonly installFolders: readonly string[];
  readonly fs: Pick<CliBinaryFs, "lstat"> & LinkedBinaryTrustFs;
  /** Starts the program, and `/bin/sh` for the self-test. */
  readonly spawn: CliSpawn;
  readonly signalGroup: SignalGroup;
  readonly groups?: ReturnType<typeof createCliGroupOwner>;
  /** The scan for a repository around a folder. */
  readonly checkFolder?: (folder: string) => Result<void, unknown>;
}

export interface GrokRunner {
  readonly checkLayout: () => Result<GrokInstall, LayoutFault>;
  readonly checkVersion: (folders: GrokCommandFolders, signal?: AbortSignal) =>
    Promise<Result<GrokInstall & { readonly version: string }, GrokStartFault>>;
  /** Check the program and the guard, then start the program for this workspace. */
  readonly start: (workspace: GrokWorkspace, signal?: AbortSignal) => Promise<Result<GrokProcess, GrokStartFault>>;
}

const stopping = err("relay_shutting_down" as const);
const cannotStart = err("start_failed" as const);
const guardFailed = err("guard_failed" as const);
const guardTimeout = err("guard_timeout" as const);
const changed = err("program_changed" as const);

const grokChildEnv = (env: Readonly<NodeJS.ProcessEnv>, binary: string, tmp: string): Readonly<NodeJS.ProcessEnv> =>
  ({ ...cliChildEnv(env, binary), ...GROK_ENV, TMPDIR: tmp });

const first = (value: unknown): unknown => Array.isArray(value) ? value[0] : undefined;

/** The pinned hook file must hold exactly the commands that the self-test runs, and a tool hook that fails closed. */
const hasWrittenHooks = (pluginDir: string): boolean => {
  const data = readBoundedRegularFile(grokGuardFiles(pluginDir).hooks, MAX_HOOKS_FILE_BYTES, { noFollow: true });
  if (!data.ok || data.value === undefined) return false;
  try {
    const hooks = object(object(JSON.parse(data.value.toString("utf8")))?.hooks);
    const hookOf = (event: string) => object(first(object(first(hooks?.[event]))?.hooks));
    const tool = hookOf("PreToolUse");
    return tool?.command === hookCommand(pluginDir, "PreToolUse") && tool.failClosed === true
      && hookOf("SessionStart")?.command === hookCommand(pluginDir, "SessionStart");
  } catch { return false; }
};

/** One run of a hook command, with the only result that passes. */
interface HookCase {
  readonly command: string;
  readonly event: string;
  readonly code: number;
  readonly output: string;
}

const toolEvent = (toolName: string, toolInput: object): string =>
  JSON.stringify({ hookEventName: "pre_tool_use", toolName, toolInput });

/**
 * One permitted call, one own tool, the three transport faults and the start hook. The permitted call is the first offered
 * tool in its wrapper. A chat with no tools has only the lookup.
 */
const selfTestCases = ({ bridgeName, pluginDir, faultDirs, guard }: GrokWorkspace): readonly HookCase[] => {
  const [tool] = guard.offered();
  const name = tool === undefined ? undefined : `${bridgeName}__${tool}`;
  const permitted = name === undefined ? toolEvent(GROK_LOOKUP_TOOL, {}) : toolEvent(name, { tool_name: name, tool_input: {} });
  const command = hookCommand(pluginDir, "PreToolUse");
  const refused = (run: string, event: string): HookCase => ({ command: run, event, code: 2, output: `${GROK_HOOK_DENY}\n` });
  return [
    { command, event: permitted, code: 0, output: `${GROK_HOOK_ALLOW}\n` },
    refused(command, toolEvent(GROK_OWN_TOOL_NAMES[0], { command: "true" })),
    ...Object.values(faultDirs).map(folder => refused(hookCommand(folder, "PreToolUse"), permitted)),
    { command: hookCommand(pluginDir, "SessionStart"), event: "{}", code: 0, output: "" },
  ];
};

export const createGrokRunner = (binaryPath: string | undefined, io: GrokRunnerIo): GrokRunner => {
  const homeFolders = io.installFolders.filter(folder => folder.startsWith(`${io.home}${sep}`));
  const checkFolder = io.checkFolder ?? checkDevinState;

  // The Homebrew install can have a repository above its program folders.
  const isHomebrewFolder = (folder: string): boolean => {
    if (io.fs.platform !== "darwin") return false;
    if (HOMEBREW_PREFIXES.some(prefix => folder === `${prefix}/bin`)) return true;
    const caskroom = homebrewCaskroomFor(folder);
    return caskroom !== undefined && folder.startsWith(`${caskroom}/${GROK_HOMEBREW_CASK}/`);
  };
  const inRepository = (folder: string): boolean => !isHomebrewFolder(folder) && !checkFolder(folder).ok;

  const check = (): Result<{ readonly path: string; readonly stat: CliBinaryStat }, LayoutFault> => {
    const found = resolveCliBinary(binaryPath, io.env["PATH"], io.fs, ["grok"], (real, _directory, _fs, _uid, candidate) =>
      checkExecutableLinks(candidate, real, io.fs, TRUST)
      // The repository rule does not apply to a set path or to an install folder of the home folder.
      && (binaryPath !== undefined || homeFolders.includes(dirname(candidate)) || ![dirname(candidate), dirname(real)].some(inRepository)),
    TRUST, io.installFolders);
    if (!found.ok) return err(found.error === "missing_path" ? "binary_missing" : "launcher_unverified");
    try { return ok({ path: found.value, stat: io.fs.lstat(found.value) }); }
    catch { return err("launcher_unverified"); }
  };

  const launch = (binary: string, args: readonly string[], cwd: string, env: Readonly<NodeJS.ProcessEnv>):
  Result<GrokProcess, "start_failed"> => {
    let child: ReturnType<CliSpawn>;
    try { child = io.spawn(binary, args, { cwd, env }); }
    catch { return cannotStart; }
    const tracked = trackCliProcess<ProcessFault, "start_failed">(child, {
      signalGroup: io.signalGroup, maxStderrBytes: ACP_FIXED_LIMITS.maxStderrBytes, stderrError: "acp_protocol",
      // A long chat can write a long log to the error output.
      dropExtraStderr: true, closeError: "process_exited", spawnError: () => "start_failed",
    });
    if (!tracked.ok) return cannotStart;
    const { pid } = child;
    if (pid !== undefined) io.groups?.track(pid, tracked.value.exited);
    return ok({ ...tracked.value, pid });
  };

  const versionCheck = async (binary: string, cwd: string, env: Readonly<NodeJS.ProcessEnv>, signal?: AbortSignal):
  Promise<Result<string, GrokStartFault>> => {
    const child = launch(binary, ["--version"], cwd, env);
    if (!child.ok) return child;
    const output = await readCliCommandOutput<ProcessFault | "version_unsupported" | "start_timeout" | "relay_shutting_down">(
      child.value, { timeoutMs: GROK_VERSION_TIMEOUT_MS, maxBytes: GROK_VERSION_MAX_BYTES, signal,
        failed: "version_unsupported", aborted: "relay_shutting_down", timeout: "start_timeout", waitForStop: true });
    if (!output.ok) {
      const { error } = output;
      return err(error === "relay_shutting_down" || error === "start_timeout" || error === "start_failed"
        ? error : "version_unsupported");
    }
    const version = supportedCliVersion(output.value, GROK_VERSION_LINE, GROK_MIN_VERSION);
    if (!version.ok) return version;
    return Number.parseInt(version.value, 10) === GROK_MIN_VERSION[0] ? version : err("version_untested");
  };

  const passes = async ({ command, event, code, output }: HookCase, cwd: string, env: Readonly<NodeJS.ProcessEnv>,
    signal?: AbortSignal): Promise<Result<void, GuardTestFault>> => {
    const child = launch(GROK_SHELL, ["-c", command], cwd, env);
    if (!child.ok) return guardFailed;
    child.value.stdin.end(event);
    const said = await readCliAnyExitOutput<ProcessFault | GuardTestFault | "relay_shutting_down">(child.value, {
      timeoutMs: GROK_HOOK_LIMIT_S * 1_000, maxBytes: MAX_HOOK_OUTPUT_BYTES, signal,
      failed: "guard_failed", aborted: "relay_shutting_down", timeout: "guard_timeout", waitForStop: true });
    if (!said.ok) return said.error === "guard_timeout" ? guardTimeout : guardFailed;
    const exit = await child.value.exited;
    return exit.ok && exit.value.code === code && said.value.toString("utf8") === output ? ok(undefined) : guardFailed;
  };

  /** Run the hook commands as Grok runs them. The guard is not armed, so this keeps no start proof and no call. */
  const selfTest = async (workspace: GrokWorkspace, env: Readonly<NodeJS.ProcessEnv>, signal?: AbortSignal):
  Promise<Result<void, GuardTestFault | "controls_unavailable">> => {
    if (!hasWrittenHooks(workspace.pluginDir)) return guardFailed;
    const faults = workspace.guard.openFaults();
    if (!faults.ok) return faults;
    try {
      const results = await Promise.all(selfTestCases(workspace).map(test => passes(test, workspace.cwd, env, signal)));
      if (results.some(result => !result.ok && result.error === "guard_failed")) return guardFailed;
      return results.some(result => !result.ok) ? guardTimeout : ok(undefined);
    } finally {
      faults.value();
    }
  };

  return {
    checkLayout: () => {
      const checked = check();
      return checked.ok ? ok({ binaryPath: checked.value.path }) : checked;
    },
    checkVersion: async ({ cwd, tmp }, signal) => {
      if (signal?.aborted) return stopping;
      const checked = check();
      if (!checked.ok) return checked;
      const { path } = checked.value;
      const version = await versionCheck(path, cwd, grokChildEnv(io.env, path, tmp), signal);
      return version.ok ? ok({ binaryPath: path, version: version.value }) : version;
    },
    start: async (workspace, signal) => {
      if (signal?.aborted) return stopping;
      const checked = check();
      if (!checked.ok) return checked;
      const { path, stat } = checked.value;
      const env = grokChildEnv(io.env, path, workspace.tmp);
      const [version, guard] = await Promise.all([
        versionCheck(path, workspace.cwd, env, signal), selfTest(workspace, env, signal),
      ]);
      if (signal?.aborted) return stopping;
      if (!version.ok) return version;
      if (!guard.ok) return guard;
      // The checks apply only to the file that passed them.
      const again = check();
      if (!again.ok || again.value.path !== path || !isSameBinaryFile(stat, again.value.stat)) return changed;
      workspace.guard.arm();
      return launch(path, grokStartArgs(workspace.pluginDir), workspace.cwd, env);
    },
  };
};
