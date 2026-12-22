import type { Stats } from "node:fs";
import { isAbsolute } from "node:path";
import { AGY_HEADER_BYTES, AGY_LAYOUTS, AGY_MIN_VERSION, AGY_VERSION_MAX_BYTES, AGY_VERSION_TIMEOUT_MS } from "./agy-contract.js";
import type { AgyErrorCode } from "./agy-errors.js";
import { AGY_FIXED_LIMITS } from "./agy-limits.js";
import type { AgyStartTime } from "./agy-workspace.js";
import { isTrustedBinaryFile, type BinaryTrustFs } from "./binary-trust.js";
import {
  cliChildEnv, readCliCommandOutput, resolveCliBinary, trackCursorProcess,
  type CliProcess, type CliSpawn, type SignalGroup,
} from "./cursor-runner.js";
import { err, ok, type Result } from "./result.js";

export type AgyBinaryStat = Pick<Stats, "isFile" | "uid" | "mode" | "dev" | "ino" | "ctimeMs" | "mtimeMs" | "size">;
export interface AgyBinaryFs extends BinaryTrustFs {
  readonly lstat: (path: string) => AgyBinaryStat & Pick<Stats, "isDirectory">;
  readonly readHeader: (path: string, maxBytes: number) => { readonly bytes: Buffer; readonly stat: AgyBinaryStat };
}

type AgyInstall = { readonly binaryPath: string; readonly layout: "native" };
type CheckedInstall = AgyInstall & { readonly stat: AgyBinaryStat };
type AgyVersion = AgyInstall & { readonly version: string };
type AgyLayoutError = "binary_missing" | "launcher_unverified";
export type AgyStartError = Extract<AgyErrorCode, AgyLayoutError | "controls_unavailable" | "version_unsupported"
  | "start_failed" | "start_timeout" | "relay_shutting_down">;
export type AgyProcess = CliProcess<"process_exited" | "acp_protocol" | "start_failed"> & {
  readonly identity?: { readonly pid: number; readonly startTime: ReturnType<AgyStartTime>; readonly gone: () => boolean };
};

export const createAgyGroupOwner = (signalGroup: SignalGroup) => {
  const groups = new Set<number>();
  const stop = (): void => { for (const pid of groups) signalGroup(pid, "SIGKILL"); };
  return {
    track(pid: number, exited: AgyProcess["exited"]): void {
      if (pid <= 1 || pid === process.pid || groups.has(pid)) return;
      if (groups.size === 0) process.once("exit", stop);
      groups.add(pid);
      void exited.then(() => {
        groups.delete(pid);
        if (groups.size === 0) process.off("exit", stop);
      });
    },
    close(): void { process.off("exit", stop); groups.clear(); },
  };
};

export interface AgyRunner {
  readonly checkLayout: () => Result<AgyInstall, AgyLayoutError>;
  readonly checkVersion: (cwd: string, signal?: AbortSignal) => Promise<Result<AgyVersion, AgyStartError>>;
  readonly start: (cwd: string, signal?: AbortSignal) => Promise<Result<AgyProcess, AgyStartError>>;
}

const sameFile = (stat: AgyBinaryStat, next: AgyBinaryStat): boolean =>
  stat.dev === next.dev && stat.ino === next.ino && stat.ctimeMs === next.ctimeMs
  && stat.mtimeMs === next.mtimeMs && stat.size === next.size;

const checkAgyLayout = (
  binaryPath: string | undefined, path: string | undefined, fs: AgyBinaryFs,
): Result<CheckedInstall, AgyLayoutError> => {
  const binary = resolveCliBinary(binaryPath, path, fs, ["agy"]);
  if (!binary.ok) return err(binary.error === "missing_path" ? "binary_missing" : "launcher_unverified");
  try {
    const { bytes, stat } = fs.readHeader(binary.value, AGY_HEADER_BYTES);
    if (fs.uid === undefined || !isTrustedBinaryFile(stat, fs.uid) || bytes.length < 4 || bytes.length > AGY_HEADER_BYTES) {
      return err("launcher_unverified");
    }
    const magic = bytes.readUInt32BE(0);
    if (!AGY_LAYOUTS.native.some((allowed) => magic === allowed)) return err("launcher_unverified");
    // Compare the open file with the file at the path that the runner will start.
    if (!sameFile(stat, fs.lstat(binary.value))) return err("launcher_unverified");
    return ok({ binaryPath: binary.value, layout: "native", stat });
  } catch {
    return err("launcher_unverified");
  }
};

// Accept one release number. Extra output and pre-release builds are unverified.
const VERSION = /^(?:agy )?((0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8}))(?:\r?\n)?$/;
const supportedVersion = (output: Buffer): Result<string, "version_unsupported"> => {
  const match = VERSION.exec(output.toString("utf8"));
  const version = match?.[1];
  if (version === undefined || match?.[0].length !== output.length) return err("version_unsupported");
  for (const [index, floor] of AGY_MIN_VERSION.entries()) {
    const part = Number(match[index + 2]);
    if (part > floor) return ok(version);
    if (part < floor) return err("version_unsupported");
  }
  return ok(version);
};

type AgyArgv = { readonly kind: "acp" } | { readonly kind: "version" };
const commandArgs = (form: AgyArgv): Result<readonly string[], "start_failed"> => {
  switch (form.kind) {
    case "acp": return ok(["acp"]);
    case "version": return ok(["--version"]);
    default: {
      const invalid: never = form;
      void invalid;
      return err("start_failed");
    }
  }
};

export const createAgyRunner = (binaryPath: string | undefined, io: {
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly fs: AgyBinaryFs;
  readonly spawn: CliSpawn;
  readonly signalGroup: SignalGroup;
  readonly groups?: ReturnType<typeof createAgyGroupOwner>;
  readonly processIdentity?: { readonly startTime: AgyStartTime; readonly gone: (pid: number) => boolean };
  readonly admitSpawn?: (kind: AgyArgv["kind"]) => boolean;
}): AgyRunner => {
  const check = () => checkAgyLayout(binaryPath, io.env["PATH"], io.fs);
  const spawnChecked = (install: CheckedInstall, form: AgyArgv, cwd: string): Result<AgyProcess, "start_failed"> => {
    const args = commandArgs(form);
    if (!args.ok) return args;
    if (io.admitSpawn?.(form.kind) === false) return err("start_failed");
    let child: ReturnType<CliSpawn>;
    try {
      child = io.spawn(install.binaryPath, args.value, { cwd, env: cliChildEnv(io.env, install.binaryPath) });
    } catch {
      return err("start_failed");
    }
    const tracked = trackCursorProcess<"acp_protocol" | "process_exited", "start_failed">(child, {
      signalGroup: io.signalGroup, maxStderrBytes: AGY_FIXED_LIMITS.maxStderrBytes,
      stderrError: "acp_protocol", closeError: "process_exited", spawnError: () => "start_failed",
    });
    if (!tracked.ok) return tracked;
    const pid = child.pid;
    if (pid !== undefined) io.groups?.track(pid, tracked.value.exited);
    const processIdentity = io.processIdentity;
    if (form.kind !== "acp" || processIdentity === undefined) return tracked;
    if (pid === undefined || pid <= 1 || pid === process.pid) {
      tracked.value.killGroup();
      return err("start_failed");
    }
    return ok({ ...tracked.value, identity: { pid,
      startTime: processIdentity.startTime(pid, AGY_FIXED_LIMITS.processStartCheckMs).catch(() => err("query_failed" as const)),
      gone: () => processIdentity.gone(pid) } });
  };

  const versionCheck = async (cwd: string, signal?: AbortSignal):
  Promise<Result<{ readonly install: CheckedInstall; readonly version: string }, AgyStartError>> => {
    if (signal?.aborted) return err("relay_shutting_down");
    if (!isAbsolute(cwd)) return err("controls_unavailable");
    const install = check();
    if (!install.ok) return install;
    const child = spawnChecked(install.value, { kind: "version" }, cwd);
    if (!child.ok) return child;
    const output = await readCliCommandOutput<AgyStartError | "process_exited" | "acp_protocol">(child.value, {
      timeoutMs: AGY_VERSION_TIMEOUT_MS, maxBytes: AGY_VERSION_MAX_BYTES, signal,
      failed: "version_unsupported", aborted: "relay_shutting_down", timeout: "start_timeout", waitForStop: true,
    });
    if (!output.ok) {
      return err(output.error === "process_exited" || output.error === "acp_protocol" ? "version_unsupported" : output.error);
    }
    const version = supportedVersion(output.value);
    return version.ok ? ok({ install: install.value, version: version.value }) : version;
  };

  return {
    checkLayout: () => {
      const install = check();
      return install.ok ? ok({ binaryPath: install.value.binaryPath, layout: install.value.layout }) : install;
    },
    checkVersion: async (cwd, signal) => {
      const result = await versionCheck(cwd, signal);
      if (!result.ok) return result;
      const { install: { binaryPath, layout }, version } = result.value;
      return ok({ binaryPath, layout, version });
    },
    start: async (cwd, signal) => {
      const ready = await versionCheck(cwd, signal);
      if (!ready.ok) return ready;
      if (signal?.aborted) return err("relay_shutting_down");
      // Check the current install again; never reuse a version result for a different file.
      const install = check();
      if (!install.ok) return install;
      if (ready.value.install.binaryPath !== install.value.binaryPath || !sameFile(ready.value.install.stat, install.value.stat)) {
        return err("launcher_unverified");
      }
      return spawnChecked(install.value, { kind: "acp" }, cwd);
    },
  };
};
