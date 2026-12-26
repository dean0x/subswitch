import type { Stats } from "node:fs";
import { lstat, mkdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { isTrustedBinaryFile, type BinaryTrustFs } from "./binary-trust.js";
import { resolveCliBinary } from "./cli-binary.js";
import { readCliCommandOutput, trackCliProcess, type CliProcess, type CliSpawn, type SignalGroup } from "./cli-process.js";
import { CURSOR_FOLDERS, CURSOR_MAX_STDERR_BYTES, CURSOR_MCP_SERVER_NAME } from "./cursor-contract.js";
import type { CursorErrorCode } from "./cursor-errors.js";
import { isCursorModelId } from "./cursor-models.js";
import { err, ok, type Result } from "./result.js";
import { isPrivateFolder } from "./routing/state-dir.js";

export { resolveCliBinary } from "./cli-binary.js";
export { CLOSE_AFTER_KILL_MS, type CliSpawn } from "./cli-process.js";

const MODELS_TIMEOUT_MS = 10_000;
const MAX_MODELS_BYTES = 256 * 1024;
const MAX_MODEL_IDS = 2000;
const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const ENV_NAME = /^(?:HOME|USER|LOGNAME|LANG|LC_[A-Za-z0-9_]*|TMPDIR)$/;

const checkLauncherFiles = (launcher: string, directory: string, fs: BinaryTrustFs, uid: number): boolean => {
  const versions = dirname(directory);
  // The standard versioned Cursor launcher uses its bundled Node and JS entry point.
  if (basename(launcher) !== "cursor-agent" || basename(versions) !== "versions"
    || basename(dirname(versions)) !== "cursor-agent") return true;
  const node = join(directory, "node");
  if (!isTrustedBinaryFile(fs.lstat(node), uid, fs) || !isTrustedBinaryFile(fs.lstat(join(directory, "index.js")), uid, fs)) {
    return false;
  }
  fs.checkExecutable(node);
  return true;
};

export const resolveCursorBinary = (
  binaryPath: string | undefined, path: string | undefined, fs: BinaryTrustFs,
  names: readonly [string] | readonly [string, string] = ["agent", "cursor-agent"],
): Result<string, "binary_missing"> => {
  const result = resolveCliBinary(binaryPath, path, fs, names, checkLauncherFiles);
  return result.ok ? result : err("binary_missing");
};

export interface CursorFolders {
  readonly neutralCwd: string;
  readonly cliConfigDir: string;
}

interface CursorFolderFs {
  readonly lstat: (path: string) => Promise<Stats>;
  readonly mkdir: (path: string, options: { readonly mode: number }) => Promise<void>;
}

const folderFs: CursorFolderFs = { lstat, mkdir };

export const isPrivateCursorFolder = (stat: Stats): boolean =>
  isPrivateFolder(stat) && (stat.mode & 0o7777) === 0o700;

export const prepareCursorFolders = async (
  stateDir: string, port: number, fs: CursorFolderFs = folderFs,
): Promise<Result<CursorFolders, "state_folder">> => {
  if (!isAbsolute(stateDir) || !Number.isInteger(port) || port < 1 || port > 65535) return err("state_folder");
  const neutralCwd = join(stateDir, CURSOR_FOLDERS.neutral);
  const configRoot = join(stateDir, CURSOR_FOLDERS.configRoot);
  const configPort = join(configRoot, String(port));
  const cliConfigDir = join(configPort, CURSOR_FOLDERS.cliConfig);
  try {
    if (!isPrivateFolder(await fs.lstat(stateDir))) return err("state_folder");
    for (const path of [neutralCwd, configRoot, configPort, cliConfigDir]) {
      try {
        await fs.mkdir(path, { mode: 0o700 });
      } catch (cause) {
        if (errorCode(cause) !== "EEXIST") return err("state_folder");
      }
      if (!isPrivateCursorFolder(await fs.lstat(path))) return err("state_folder");
    }
    return ok({ neutralCwd, cliConfigDir });
  } catch {
    return err("state_folder");
  }
};

declare const workspaceBrand: unique symbol;
/** Only the workspace owner supplies this pair. Both paths belong to one workspace ID. */
export type WorkspaceDir = {
  readonly cwd: string;
  readonly configDir: string;
  readonly [workspaceBrand]: true;
};

export type CursorArgv =
  | { readonly kind: "run"; readonly workspace: WorkspaceDir; readonly model: string; readonly resume?: string }
  | { readonly kind: "mcp-enable"; readonly workspace: WorkspaceDir }
  | { readonly kind: "mcp-list" }
  | { readonly kind: "models" }
  | { readonly kind: "status"; readonly workspace?: WorkspaceDir }
  | { readonly kind: "version" };

type Args = readonly string[];
const commandArgs = (form: CursorArgv): Result<Args, CursorErrorCode> => {
  switch (form.kind) {
    case "run": {
      if (!isCursorModelId(form.model)) return err("bad_id");
      if (form.resume !== undefined && !UUID.test(form.resume)) return err("run_failed");
      const args = ["-p", "--output-format", "stream-json", "--stream-partial-output", "--model", form.model,
        "--trust", "--sandbox", "enabled"] as const;
      return ok(form.resume === undefined ? args : [...args, "--resume", form.resume]);
    }
    case "mcp-enable": return ok(["mcp", "enable", CURSOR_MCP_SERVER_NAME]);
    case "mcp-list": return ok(["mcp", "list"]);
    case "models": return ok(["models"]);
    case "status": return ok(["status"]);
    case "version": return ok(["--version"]);
    default: {
      const invalid: never = form;
      void invalid;
      return err("run_failed");
    }
  }
};

const errorCode = (cause: unknown): unknown =>
  cause !== null && typeof cause === "object" && "code" in cause ? cause.code : undefined;

const spawnError = (cause: unknown): CursorErrorCode => errorCode(cause) === "ENOENT" ? "binary_missing" : "run_failed";

export type CursorSpawn = CliSpawn;
export type CursorProcess = CliProcess<CursorErrorCode>;

export interface CursorRunner {
  readonly start: (form: CursorArgv) => Result<CursorProcess, CursorErrorCode>;
}
export const cliChildEnv = (source: Readonly<NodeJS.ProcessEnv>, binary: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...source };
  for (const name of Object.keys(env)) {
    if (!ENV_NAME.test(name)) Reflect.deleteProperty(env, name);
  }
  env["PATH"] = `${dirname(binary)}:${SYSTEM_PATH}`;
  return env;
};

export const createCursorRunner = (binary: string, folders: CursorFolders, io: {
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly spawn: CursorSpawn;
  readonly signalGroup: SignalGroup;
}): CursorRunner => {
  const env = cliChildEnv(io.env, binary);
  return {
    start: (form) => {
      const args = commandArgs(form);
      if (!args.ok) return args;
      const workspace = form.kind === "run" || form.kind === "mcp-enable" || form.kind === "status" ? form.workspace : undefined;
      const paths = workspace ?? { cwd: folders.neutralCwd, configDir: folders.cliConfigDir };
      if (!isAbsolute(binary)) return err("binary_missing");
      if (!isAbsolute(paths.cwd) || !isAbsolute(paths.configDir)) return err("state_folder");
      let child: ReturnType<CursorSpawn>;
      try {
        child = io.spawn(binary, args.value, { cwd: paths.cwd, env: {
          ...env, CURSOR_CONFIG_DIR: paths.configDir,
        } });
      } catch (cause) {
        return err(spawnError(cause));
      }
      return trackCliProcess(child, {
        signalGroup: io.signalGroup, maxStderrBytes: CURSOR_MAX_STDERR_BYTES,
        stderrError: "run_failed", closeError: "run_failed", spawnError,
      });
    },
  };
};

const parseModelIds = (output: Buffer): Result<readonly string[], CursorErrorCode> => {
  const rows = output.toString("utf8").replace(/\r?\n$/, "").split(/\r?\n/);
  if (rows[0] !== "Available models" || rows[1] !== "" || rows.at(-2) !== "" || !rows.at(-1)?.startsWith("Tip:")) {
    return err("run_failed");
  }
  const count = rows.length - 4;
  if (count < 1 || count > MAX_MODEL_IDS) return err("run_failed");
  const ids: string[] = [];
  for (const row of rows.slice(2, -2)) {
    const separator = row.indexOf(" - ");
    if (separator < 1 || separator + 3 === row.length) return err("run_failed");
    const id = row.slice(0, separator);
    if (!isCursorModelId(id)) return err("run_failed");
    ids.push(id);
  }
  return ok(ids);
};

/** Collect a bounded reply from a CLI command that takes no input. */
export const readCursorCommandOutput = async (
  runner: CursorRunner, form: Exclude<CursorArgv, { kind: "run" }>,
  { timeoutMs, maxBytes, signal }: {
    readonly timeoutMs: number;
    readonly maxBytes: number;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<Result<Buffer, CursorErrorCode>> => {
  if (signal?.aborted || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    return err("run_failed");
  }
  const started = runner.start(form);
  if (!started.ok) return started;
  return readCliCommandOutput<CursorErrorCode>(started.value, {
    timeoutMs, maxBytes, signal, failed: "run_failed", aborted: "run_failed", timeout: "timeout",
    waitForStop: form.kind === "status",
  });
};

/** One bounded, uncached call for doctor or the models command. Never call it on a request path. */
export const readCursorModels = async (
  runner: CursorRunner, signal?: AbortSignal,
): Promise<Result<readonly string[], CursorErrorCode>> => {
  const output = await readCursorCommandOutput(runner, { kind: "models" }, {
    maxBytes: MAX_MODELS_BYTES, timeoutMs: MODELS_TIMEOUT_MS, signal,
  });
  return output.ok ? parseModelIds(output.value) : output;
};
