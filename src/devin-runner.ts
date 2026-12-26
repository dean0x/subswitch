import { dirname, isAbsolute, join } from "node:path";
import { ACP_FIXED_LIMITS } from "./acp-limits.js";
import { checkExecutableLinks, homebrewCaskroomFor, type LinkedBinaryTrustFs } from "./binary-trust.js";
import {
  isSameBinaryFile, readNativeBinaryStat, resolveCliBinary, supportedCliVersion, type CliBinaryFs, type CliBinaryStat,
} from "./cli-binary.js";
import {
  readCliCommandOutput, trackCliProcess, type CliProcess, type CliSpawn, type SignalGroup, type createCliGroupOwner,
} from "./cli-process.js";
import { cliChildEnv } from "./cursor-runner.js";
import { DEVIN_CONFIG_PATH, DEVIN_MIN_VERSION, DEVIN_TELEMETRY_PATH, DEVIN_VERSION_LINE, DEVIN_VERSION_MAX_BYTES,
  DEVIN_VERSION_TIMEOUT_MS, DEVIN_STATUS_MAX_BYTES } from "./devin-contract.js";
import { isDevinModelId } from "./devin-models.js";
import { err, ok, type Result } from "./result.js";

export interface DevinCommandFolders {
  readonly cwd: string;
  readonly home: string;
  readonly configHome: string;
  readonly sessions: string;
}

type DevinCommand = { readonly folders: DevinCommandFolders };
export type DevinArgv = DevinCommand & (
  | { readonly kind: "acp"; readonly modelId: string; readonly versionFolders: DevinCommandFolders }
  | { readonly kind: "auth-status" }
  | { readonly kind: "version" }
);

type DevinLayout = "curl" | "homebrew";
export interface DevinInstall {
  readonly binaryPath: string;
  readonly layout: DevinLayout;
}
type CheckedFile = { readonly path: string; readonly stat: CliBinaryStat };
type CheckedInstall = { readonly install: DevinInstall; readonly executable: CheckedFile; readonly helper: CheckedFile };
type LayoutFault = { readonly code: "binary_missing" | "launcher_unverified" };
export type DevinStartFault = LayoutFault
  | { readonly code: "bad_id" | "controls_unavailable" | "relay_shutting_down" | "start_failed" }
  | { readonly code: "version_unsupported"; readonly layout: DevinLayout };
type ProcessFault = "process_exited" | "acp_protocol" | "start_failed";
export type DevinProcess = CliProcess<ProcessFault> & { readonly pid: number | undefined };

export interface DevinRunnerIo {
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly home: string;
  /** The lookup searches these folders after PATH. The child does not get them. */
  readonly installFolders: readonly string[];
  readonly fs: CliBinaryFs & LinkedBinaryTrustFs;
  readonly spawn: CliSpawn;
  readonly signalGroup: SignalGroup;
  readonly groups?: ReturnType<typeof createCliGroupOwner>;
}

export interface DevinRunner {
  readonly checkLayout: () => Result<DevinInstall, LayoutFault>;
  readonly checkVersion: (folders: DevinCommandFolders, signal?: AbortSignal) =>
    Promise<Result<DevinInstall & { readonly version: string }, DevinStartFault>>;
  readonly start: (form: Exclude<DevinArgv, { kind: "version" }>, signal?: AbortSignal) =>
    Promise<Result<DevinProcess, DevinStartFault>>;
}

export interface DevinCommandDeps {
  readonly stateDir: string;
  readonly runner: (binaryPath: string | undefined) => DevinRunner;
}

const trustOptions = { allowHomebrewCaskroom: "devin-cli" };
const nativeHeader = { headerBytes: 4, magicNumbers: [
  0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca, 0x7f454c46,
] };
const untrusted = err({ code: "launcher_unverified" } as const);
const cannotStart = err({ code: "start_failed" } as const);
const stopping = err({ code: "relay_shutting_down" } as const);
const noControls = err({ code: "controls_unavailable" } as const);

const checkInstall = (binaryPath: string | undefined, io: DevinRunnerIo): Result<CheckedInstall, LayoutFault> => {
  const resolve = (path: string | undefined) => resolveCliBinary(path, io.env["PATH"], io.fs, ["devin"],
    (real, _directory, _fs, _uid, candidate) => checkExecutableLinks(candidate, real, io.fs, trustOptions), trustOptions,
    io.installFolders);
  const binary = resolve(binaryPath);
  if (!binary.ok) return binary.error === "missing_path" ? err({ code: "binary_missing" }) : untrusted;
  const helper = resolve(join(dirname(binary.value), DEVIN_TELEMETRY_PATH));
  if (!helper.ok) return untrusted;
  const caskroom = homebrewCaskroomFor(binary.value);
  if (homebrewCaskroomFor(helper.value) !== caskroom) return untrusted;
  const executableStat = readNativeBinaryStat(binary.value, io.fs, nativeHeader);
  const helperStat = readNativeBinaryStat(helper.value, io.fs, nativeHeader);
  if (!executableStat.ok || !helperStat.ok) return untrusted;
  return ok({ install: { binaryPath: binary.value, layout: caskroom === undefined ? "curl" : "homebrew" },
    executable: { path: binary.value, stat: executableStat.value }, helper: { path: helper.value, stat: helperStat.value } });
};

const sameFile = (first: CheckedFile, next: CheckedFile): boolean =>
  first.path === next.path && isSameBinaryFile(first.stat, next.stat);

const safeAbsolute = (path: string): boolean => isAbsolute(path) && !path.includes("\0");

export const devinDataHome = (env: Readonly<NodeJS.ProcessEnv>, home: string): string => {
  const data = env["XDG_DATA_HOME"];
  return data !== undefined && safeAbsolute(data) ? data : join(home, ".local", "share");
};

export const devinChildEnv = (env: Readonly<NodeJS.ProcessEnv>, home: string, binary: string,
  folders: DevinCommandFolders): Readonly<NodeJS.ProcessEnv> => ({
  ...cliChildEnv(env, binary), HOME: folders.home, XDG_CONFIG_HOME: folders.configHome,
  XDG_DATA_HOME: devinDataHome(env, home), DEVIN_SESSIONS_DIR: folders.sessions,
});

const privatePaths = ({ cwd, home, configHome, sessions }: DevinCommandFolders): boolean =>
  [cwd, home, configHome, sessions].every(safeAbsolute);

const commandArgs = (form: DevinArgv): Result<readonly string[], DevinStartFault> => {
  switch (form.kind) {
    case "acp": {
      if (!isDevinModelId(form.modelId)) return err({ code: "bad_id" });
      return ok(["--config", join(form.folders.configHome, DEVIN_CONFIG_PATH), "--sandbox",
        "acp", "--process-model", "in-process", "--model", form.modelId]);
    }
    case "auth-status": return ok(["auth", "status", "--process-model", "in-process"]);
    case "version": return ok(["--version"]);
    default: {
      const invalid: never = form;
      void invalid;
      return cannotStart;
    }
  }
};

export const createDevinRunner = (binaryPath: string | undefined, io: DevinRunnerIo): DevinRunner => {
  const check = () => checkInstall(binaryPath, io);
  const spawnChecked = ({ install }: CheckedInstall, args: readonly string[], folders: DevinCommandFolders,
    stderrLimit: number, output: { readonly maxOutputBytes?: number; readonly dropExtraStderr?: boolean } = {}): Result<DevinProcess, typeof cannotStart.error> => {
    const env = devinChildEnv(io.env, io.home, install.binaryPath, folders);
    let child: ReturnType<CliSpawn>;
    try { child = io.spawn(install.binaryPath, args, { cwd: folders.cwd, env }); }
    catch { return cannotStart; }
    const tracked = trackCliProcess<ProcessFault, "start_failed">(child, {
      signalGroup: io.signalGroup, maxStderrBytes: stderrLimit, stderrError: "acp_protocol",
      ...output,
      closeError: "process_exited", spawnError: () => "start_failed",
    });
    if (!tracked.ok) return cannotStart;
    const pid = child.pid;
    if (pid !== undefined) io.groups?.track(pid, tracked.value.exited);
    return ok({ ...tracked.value, pid });
  };

  const versionCheck = async (folders: DevinCommandFolders, signal?: AbortSignal):
  Promise<Result<{ readonly checked: CheckedInstall; readonly version: string }, DevinStartFault>> => {
    if (signal?.aborted) return stopping;
    if (!privatePaths(folders) || !safeAbsolute(io.home)) return noControls;
    const checked = check();
    if (!checked.ok) return checked;
    const args = commandArgs({ kind: "version", folders });
    if (!args.ok) return args;
    const unsupported = err({ code: "version_unsupported", layout: checked.value.install.layout } as const);
    const child = spawnChecked(checked.value, args.value, folders, DEVIN_VERSION_MAX_BYTES);
    if (!child.ok) return unsupported;
    const output = await readCliCommandOutput<ProcessFault | "version_unsupported" | "relay_shutting_down">(child.value, {
      timeoutMs: DEVIN_VERSION_TIMEOUT_MS, maxBytes: DEVIN_VERSION_MAX_BYTES, signal,
      failed: "version_unsupported", aborted: "relay_shutting_down", timeout: "version_unsupported", waitForStop: true,
    });
    if (!output.ok) return output.error === "relay_shutting_down" ? stopping : unsupported;
    const version = supportedCliVersion(output.value, DEVIN_VERSION_LINE, DEVIN_MIN_VERSION);
    return version.ok ? ok({ checked: checked.value, version: version.value }) : unsupported;
  };

  return {
    checkLayout: () => {
      const checked = check();
      return checked.ok ? ok(checked.value.install) : checked;
    },
    checkVersion: async (folders, signal) => {
      const result = await versionCheck(folders, signal);
      return result.ok ? ok({ ...result.value.checked.install, version: result.value.version }) : result;
    },
    start: async (form, signal) => {
      if (signal?.aborted) return stopping;
      if (form.kind !== "acp" && form.kind !== "auth-status") return cannotStart;
      if (!privatePaths(form.folders) || !safeAbsolute(io.home)) return noControls;
      const args = commandArgs(form);
      if (!args.ok) return args;
      if (form.kind === "auth-status") {
        const checked = check();
        return checked.ok ? spawnChecked(checked.value, args.value, form.folders, DEVIN_STATUS_MAX_BYTES, { maxOutputBytes: DEVIN_STATUS_MAX_BYTES }) : checked;
      }
      const ready = await versionCheck(form.versionFolders, signal);
      if (!ready.ok) return ready;
      if (signal?.aborted) return stopping;
      // A release check applies only to the files that passed it.
      const checked = check();
      if (!checked.ok) return checked;
      const previous = ready.value.checked;
      if (!sameFile(previous.executable, checked.value.executable) || !sameFile(previous.helper, checked.value.helper)) {
        return untrusted;
      }
      // Devin writes a log to its error output for the full life of a chat.
      return spawnChecked(checked.value, args.value, form.folders, ACP_FIXED_LIMITS.maxStderrBytes, { dropExtraStderr: true });
    },
  };
};
