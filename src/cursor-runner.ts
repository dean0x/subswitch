import type { Stats } from "node:fs";
import { lstat, mkdir } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import {
  CURSOR_FOLDERS, CURSOR_KILL_GRACE_MS, CURSOR_MAX_STDERR_BYTES, CURSOR_MCP_SERVER_NAME,
} from "./cursor-contract.js";
import type { CursorErrorCode } from "./cursor-errors.js";
import { isCursorModelId } from "./cursor-models.js";
import { err, ok, type Result } from "./result.js";
import { isPrivateFolder } from "./routing/state-dir.js";

const MAX_PATH_ENTRIES = 1024;
const MAX_BINARY_PARENT_DEPTH = 1024;
export const CLOSE_AFTER_KILL_MS = 500;
const MODELS_TIMEOUT_MS = 10_000;
const MAX_MODELS_BYTES = 256 * 1024;
const MAX_MODEL_IDS = 2000;
const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const ENV_NAME = /^(?:HOME|USER|LOGNAME|LANG|LC_[A-Za-z0-9_]*|TMPDIR)$/;

type BinaryStat = Pick<Stats, "isFile" | "isDirectory" | "uid" | "mode">;

export interface CursorBinaryFs {
  readonly realpath: (path: string) => string;
  readonly lstat: (path: string) => BinaryStat;
  readonly checkExecutable: (path: string) => void;
  readonly uid: number | undefined;
}

const ownedByUserOrRoot = (stat: BinaryStat, uid: number): boolean => stat.uid === uid || stat.uid === 0;
const sharedWrite = (stat: BinaryStat): boolean => (stat.mode & 0o022) !== 0;
const isTrustedBinaryFile = (stat: BinaryStat, uid: number): boolean =>
  stat.isFile() && ownedByUserOrRoot(stat, uid) && !sharedWrite(stat);

const checkBinaryParents = (directory: string, fs: CursorBinaryFs, uid: number): boolean => {
  let parent = directory;
  for (let depth = 0; depth < MAX_BINARY_PARENT_DEPTH; depth++) {
    const stat = fs.lstat(parent);
    if (!stat.isDirectory() || !ownedByUserOrRoot(stat, uid)) return false;
    if (sharedWrite(stat) && (stat.mode & 0o1000) === 0) return false;
    const next = dirname(parent);
    if (next === parent) return true;
    parent = next;
  }
  return false;
};

const checkLauncherFiles = (launcher: string, directory: string, fs: CursorBinaryFs, uid: number): boolean => {
  const versions = dirname(directory);
  // The standard versioned Cursor launcher uses its bundled Node and JS entry point.
  if (basename(launcher) !== "cursor-agent" || basename(versions) !== "versions"
    || basename(dirname(versions)) !== "cursor-agent") return true;
  const node = join(directory, "node");
  if (!isTrustedBinaryFile(fs.lstat(node), uid) || !isTrustedBinaryFile(fs.lstat(join(directory, "index.js")), uid)) {
    return false;
  }
  fs.checkExecutable(node);
  return true;
};

export const resolveCursorBinary = (
  binaryPath: string | undefined, path: string | undefined, fs: CursorBinaryFs,
): Result<string, "binary_missing"> => {
  const check = (candidate: string): string | undefined => {
    const uid = fs.uid;
    if (!isAbsolute(candidate) || uid === undefined) return;
    try {
      const real = fs.realpath(candidate);
      const directory = dirname(real);
      if (!isAbsolute(real) || directory.includes(delimiter) || !isTrustedBinaryFile(fs.lstat(real), uid)) return;
      if (!checkBinaryParents(directory, fs, uid) || !checkLauncherFiles(real, directory, fs, uid)) return;
      fs.checkExecutable(real);
      return real;
    } catch {
      return;
    }
  };
  if (binaryPath !== undefined) {
    const real = check(binaryPath);
    return real === undefined ? err("binary_missing") : ok(real);
  }
  const directories = (path ?? "").split(delimiter, MAX_PATH_ENTRIES).filter(isAbsolute);
  for (const name of ["agent", "cursor-agent"]) {
    for (const directory of directories) {
      const real = check(join(directory, name));
      if (real !== undefined) return ok(real);
    }
  }
  return err("binary_missing");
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

interface CursorExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

interface CursorChild {
  readonly pid?: number | undefined;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  once(event: "error", listener: (cause: Error) => void): unknown;
  once(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
}

export type CursorSpawn = (binary: string, args: Args, options: {
  readonly cwd: string;
  readonly env: Readonly<NodeJS.ProcessEnv>;
}) => CursorChild;

export interface CursorProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  /** Bounded diagnostics for local classification only. Do not log or render them. */
  readonly stderr: Promise<Result<Buffer, CursorErrorCode>>;
  readonly exited: Promise<Result<CursorExit, CursorErrorCode>>;
  readonly killGroup: () => void;
}

export interface CursorRunner {
  readonly start: (form: CursorArgv) => Result<CursorProcess, CursorErrorCode>;
}

const readCapped = (stream: Readable, cap: number, stop: () => void): Promise<Result<Buffer, CursorErrorCode>> =>
  new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const fail = (): void => {
      if (done) return;
      done = true;
      chunks.length = 0;
      stop();
      resolve(err("run_failed"));
    };
    stream.on("data", (chunk: Buffer) => {
      if (done || chunk.length === 0) return;
      size += chunk.length;
      if (size > cap) fail();
      else chunks.push(chunk);
    });
    stream.once("error", fail);
    stream.once("close", fail);
    stream.once("end", () => {
      if (done) return;
      done = true;
      resolve(ok(Buffer.concat(chunks, size)));
      chunks.length = 0;
    });
  });

type SignalGroup = (pid: number, signal: NodeJS.Signals | 0) => boolean;

const trackCursorProcess = (child: CursorChild, signalGroup: SignalGroup): CursorProcess => {
  const pid = child.pid;
  const hasGroup = pid !== undefined && pid > 0;
  let closed = false;
  let stopping = false;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  let closeDeadline: ReturnType<typeof setTimeout> | undefined;
  let finishClose: (() => void) | undefined;
  let settle = (_result: Result<CursorExit, CursorErrorCode>): void => {};
  const exited = new Promise<Result<CursorExit, CursorErrorCode>>((resolve) => { settle = resolve; });
  const boundPipeClose = (): void => {
    closeDeadline = setTimeout(() => {
      closed = true;
      child.stdout.destroy();
      child.stderr.destroy();
      settle(err("run_failed"));
    }, CLOSE_AFTER_KILL_MS);
  };
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    if (hasGroup && signalGroup(pid, "SIGTERM")) {
      escalation = setTimeout(() => {
        escalation = undefined;
        signalGroup(pid, "SIGKILL");
        if (closed) finishClose?.();
        else boundPipeClose();
      }, CURSOR_KILL_GRACE_MS);
    } else if (!closed) {
      boundPipeClose();
    }
  };
  const killGroup = (): void => { if (!closed) stop(); };
  const stderr = readCapped(child.stderr, CURSOR_MAX_STDERR_BYTES, killGroup);
  // The child can close stdin before the caller writes. Use its fixed exit result, not EPIPE.
  child.stdin.on("error", () => {});
  child.once("error", (cause) => {
    if (closed) return;
    closed = true;
    clearTimeout(escalation);
    clearTimeout(closeDeadline);
    settle(err(spawnError(cause)));
  });
  child.once("close", (code, signal) => {
    if (closed) return;
    closed = true;
    clearTimeout(closeDeadline);
    const finish = (): void => { void stderr.then((output) => settle(output.ok ? ok({ code, signal }) : output)); };
    // The leader can close its pipes before a descendant leaves the group.
    if (hasGroup && (!stopping || escalation !== undefined) && signalGroup(pid, 0)) {
      stop();
      if (escalation !== undefined) {
        finishClose = finish;
        return;
      }
    }
    clearTimeout(escalation);
    finish();
  });
  return { stdin: child.stdin, stdout: child.stdout, stderr, exited, killGroup };
};

export const createCursorRunner = (binary: string, folders: CursorFolders, io: {
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly spawn: CursorSpawn;
  readonly signalGroup: SignalGroup;
}): CursorRunner => {
  // Copy, then drop each name outside the allow list (same form as childEnvWithoutTogetherKey).
  const env: NodeJS.ProcessEnv = { ...io.env };
  for (const name of Object.keys(env)) {
    if (!ENV_NAME.test(name)) Reflect.deleteProperty(env, name);
  }
  return {
    start: (form) => {
      const args = commandArgs(form);
      if (!args.ok) return args;
      const workspace = form.kind === "run" || form.kind === "mcp-enable" || form.kind === "status" ? form.workspace : undefined;
      const paths = workspace ?? { cwd: folders.neutralCwd, configDir: folders.cliConfigDir };
      if (!isAbsolute(binary)) return err("binary_missing");
      if (!isAbsolute(paths.cwd) || !isAbsolute(paths.configDir)) return err("state_folder");
      let child: CursorChild;
      try {
        child = io.spawn(binary, args.value, { cwd: paths.cwd, env: {
          ...env, PATH: `${dirname(binary)}:${SYSTEM_PATH}`, CURSOR_CONFIG_DIR: paths.configDir,
        } });
      } catch (cause) {
        return err(spawnError(cause));
      }
      return ok(trackCursorProcess(child, io.signalGroup));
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
  const child = started.value;
  const control = new AbortController();
  const callerAbort = (): void => control.abort("run_failed");
  signal?.addEventListener("abort", callerAbort, { once: true });
  const timer = setTimeout(() => control.abort("timeout"), timeoutMs);
  try {
    const interrupted = new Promise<Result<never, CursorErrorCode>>((resolve) => {
      control.signal.addEventListener("abort", () => {
        child.killGroup();
        resolve(err(control.signal.reason === "timeout" ? "timeout" : "run_failed"));
      }, { once: true });
    });
    if (signal?.aborted) callerAbort();
    const output = readCapped(child.stdout, maxBytes, callerAbort);
    child.stdin.end();
    const completed = child.exited.then((exit) => {
      if (!exit.ok) return exit;
      if (exit.value.code !== 0 || exit.value.signal !== null) return err("run_failed" as const);
      return output;
    });
    const result = await Promise.race([completed, interrupted]);
    // Status checks run in sequence. Wait for the bounded process stop before the next one.
    if (form.kind === "status" && control.signal.aborted) await child.exited;
    return result;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", callerAbort);
  }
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
