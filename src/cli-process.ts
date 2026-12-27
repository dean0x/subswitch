import { dirname } from "node:path";
import type { Readable, Writable } from "node:stream";
import { err, ok, type Result } from "./result.js";

export const CLI_KILL_GRACE_MS = 2_000;
export const CLOSE_AFTER_KILL_MS = 500;
const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
const ENV_NAME = /^(?:HOME|USER|LOGNAME|LANG|LC_[A-Za-z0-9_]*|TMPDIR)$/;

export const cliChildEnv = (source: Readonly<NodeJS.ProcessEnv>, binary: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...source };
  for (const name of Object.keys(env)) {
    if (!ENV_NAME.test(name)) Reflect.deleteProperty(env, name);
  }
  env["PATH"] = `${dirname(binary)}:${SYSTEM_PATH}`;
  return env;
};

interface CliExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

interface CliChild {
  readonly pid?: number | undefined;
  readonly stdin: Writable | null | undefined;
  readonly stdout: Readable | null | undefined;
  readonly stderr: Readable | null | undefined;
  on(event: "error", listener: (cause: Error) => void): unknown;
  once(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
}

export type CliSpawn = (binary: string, args: readonly string[], options: {
  readonly cwd: string;
  readonly env: Readonly<NodeJS.ProcessEnv>;
}) => CliChild;

export interface CliProcess<E> {
  readonly stdin: Writable;
  readonly stdout: Readable;
  /** Bounded diagnostics for local classification only. Do not log or render them. */
  readonly stderr: Promise<Result<Buffer, E>>;
  readonly exited: Promise<Result<CliExit, E>>;
  readonly killGroup: () => void;
  readonly countOutput?: (bytes: number) => boolean;
  /** The total bytes of the error output, with the dropped part. */
  readonly errorOutputBytes?: () => number;
}

const readCapped = <T, E>(stream: Readable, cap: number, stop: () => void, failure: E, reader: {
  readonly chunk: (chunk: Buffer) => void;
  readonly finish: () => T;
  readonly clear: () => void;
}, countOutput?: (bytes: number) => boolean): Promise<Result<T, E>> =>
  new Promise((resolve) => {
    let size = 0;
    let done = false;
    const fail = (): void => {
      if (done) return;
      done = true;
      reader.clear();
      stop();
      resolve(err(failure));
    };
    stream.on("data", (chunk: Buffer) => {
      if (done || chunk.length === 0) return;
      size += chunk.length;
      if (size > cap || countOutput?.(chunk.length) === false) fail();
      else reader.chunk(chunk);
    });
    stream.once("error", fail);
    stream.once("close", fail);
    stream.once("end", () => {
      if (done) return;
      done = true;
      resolve(ok(reader.finish()));
      reader.clear();
    });
  });

const bufferReader = (capture = true) => {
  const chunks: Buffer[] = [];
  return { chunk: (chunk: Buffer) => { if (capture) chunks.push(chunk); },
    finish: () => Buffer.concat(chunks), clear: () => { chunks.length = 0; } };
};

/** Keep the first bytes. Count and drop the rest, so that the child can always write. */
const prefixReader = (keep: number) => {
  const buffer = bufferReader();
  let total = 0;
  return { ...buffer, total: () => total, chunk: (chunk: Buffer) => {
    const room = keep - total;
    total += chunk.length;
    // Copy the part, so that the result does not hold the full chunk.
    if (room > 0) buffer.chunk(chunk.length <= room ? chunk : Buffer.from(chunk.subarray(0, room)));
  } };
};

export type SignalGroup = (pid: number, signal: NodeJS.Signals | 0) => boolean;

export const trackCliProcess = <E, SpawnError>(child: ReturnType<CliSpawn>, {
  signalGroup, maxStderrBytes, stderrError, closeError, spawnError, maxOutputBytes, dropExtraStderr = false,
}: {
  readonly signalGroup: SignalGroup;
  readonly maxStderrBytes: number;
  readonly stderrError: E;
  readonly maxOutputBytes?: number;
  /** Drop the error output after maxStderrBytes. By default more output stops the child. */
  readonly dropExtraStderr?: boolean;
  readonly closeError: E;
  readonly spawnError: (cause: unknown) => SpawnError;
}): Result<CliProcess<E | SpawnError>, SpawnError> => {
  // A failed spawn can emit an error after this function returns a failure.
  let handleError: ((cause: Error) => void) | undefined;
  child.on("error", (cause) => handleError?.(cause));
  const { pid, stdin, stdout, stderr: diagnostics } = child;
  const hasGroup = pid !== undefined && pid > 0;
  const terminateGroup = (afterKill?: () => void): ReturnType<typeof setTimeout> | undefined => {
    if (!hasGroup || !signalGroup(pid, "SIGTERM")) return undefined;
    return setTimeout(() => {
      signalGroup(pid, "SIGKILL");
      afterKill?.();
    }, CLI_KILL_GRACE_MS);
  };
  if (!stdin || !stdout || !diagnostics) {
    terminateGroup();
    for (const pipe of [stdin, stdout, diagnostics]) {
      pipe?.on("error", () => {});
      pipe?.destroy();
    }
    // No errno is available until the child emits its error.
    return err(spawnError(undefined));
  }

  let closed = false;
  let stopping = false;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  let closeDeadline: ReturnType<typeof setTimeout> | undefined;
  let finishClose: (() => void) | undefined;
  let settle = (_result: Result<CliExit, E | SpawnError>): void => {};
  const exited = new Promise<Result<CliExit, E | SpawnError>>((resolve) => { settle = resolve; });
  handleError = (cause) => {
    if (closed) return;
    closed = true;
    clearTimeout(escalation);
    clearTimeout(closeDeadline);
    settle(err(spawnError(cause)));
  };
  const boundPipeClose = (): void => {
    closeDeadline = setTimeout(() => {
      closed = true;
      stdout.destroy();
      diagnostics.destroy();
      settle(err(closeError));
    }, CLOSE_AFTER_KILL_MS);
  };
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    if (!stdin.writableEnded) stdin.end();
    escalation = terminateGroup(() => {
      escalation = undefined;
      if (closed) finishClose?.();
      else boundPipeClose();
    });
    if (escalation === undefined && !closed) boundPipeClose();
  };
  const killGroup = (): void => { if (!closed) stop(); };
  let outputBytes = 0;
  const countOutput = maxOutputBytes === undefined ? undefined : (bytes: number) => (outputBytes += bytes) <= maxOutputBytes;
  const prefix = dropExtraStderr ? prefixReader(maxStderrBytes) : undefined;
  const stderr = readCapped(diagnostics, prefix === undefined ? maxStderrBytes : Infinity, killGroup, stderrError,
    prefix ?? bufferReader(maxOutputBytes === undefined), countOutput);
  // The child can close stdin before the caller writes. Use its fixed exit result, not EPIPE.
  stdin.on("error", () => {});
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
  return ok({ stdin, stdout, stderr, exited, killGroup, ...(countOutput === undefined ? {} : { countOutput }),
    ...(prefix === undefined ? {} : { errorOutputBytes: prefix.total }) });
};

interface CommandOutputOptions<E> {
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly signal?: AbortSignal | undefined;
  readonly failed: E;
  readonly aborted: E;
  readonly timeout: E;
  readonly waitForStop: boolean;
}

const readCommand = async <T, E>(child: CliProcess<E>, {
  timeoutMs, maxBytes, signal, failed, aborted, timeout, waitForStop,
}: CommandOutputOptions<E>, reader: Parameters<typeof readCapped<T, E>>[4], requireSuccess: boolean): Promise<Result<T, E>> => {
  let interrupt = (_failure: E): void => {};
  let stopped = false;
  const interrupted = new Promise<Result<never, E>>((resolve) => {
    interrupt = (failure) => {
      if (stopped) return;
      stopped = true;
      resolve(err(failure));
      child.killGroup();
    };
  });
  const callerAbort = (): void => interrupt(aborted);
  if (signal?.aborted) callerAbort();
  else signal?.addEventListener("abort", callerAbort, { once: true });
  const timer = setTimeout(() => interrupt(timeout), timeoutMs);
  try {
    const output = readCapped(child.stdout, maxBytes, () => interrupt(failed), failed, reader, child.countOutput);
    if (!child.stdin.writableEnded) child.stdin.end();
    const completed = child.exited.then((exit) => {
      if (!exit.ok) return exit;
      if (exit.value.signal !== null || (requireSuccess && exit.value.code !== 0)) return err(failed);
      return output;
    });
    const result = await Promise.race([completed, interrupted]);
    if (waitForStop && stopped) await child.exited;
    return result;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", callerAbort);
    reader.clear();
  }
};

export const readCliCommandOutput = <E>(child: CliProcess<E>, options: CommandOutputOptions<E>): Promise<Result<Buffer, E>> =>
  readCommand(child, options, bufferReader(), true);

/** The output of a command that can end with each exit code. The caller reads the code from `child.exited`. */
export const readCliAnyExitOutput = <E>(child: CliProcess<E>, options: CommandOutputOptions<E>): Promise<Result<Buffer, E>> =>
  readCommand(child, options, bufferReader(), false);

/** Count every byte. Pass only the first line to the classifier. */
export const readCliFirstLine = <T, E>(child: CliProcess<E>, options: CommandOutputOptions<E>,
  classify: (line: Buffer) => T): Promise<Result<T, E>> => {
  const chunks: Buffer[] = [];
  let line: { readonly state: T } | undefined;
  const finish = () => {
    if (line !== undefined) return line.state;
    const first = Buffer.concat(chunks);
    try { return classify(first); }
    finally { first.fill(0); chunks.length = 0; }
  };
  return readCommand(child, options, {
    chunk: (chunk) => {
      if (line !== undefined) return;
      const newline = chunk.indexOf(10);
      chunks.push(newline < 0 ? chunk : chunk.subarray(0, newline));
      if (newline >= 0) line = { state: finish() };
    }, finish, clear: () => { chunks.length = 0; },
  }, false);
};

export const createCliGroupOwner = (signalGroup: SignalGroup) => {
  const groups = new Set<number>();
  const stop = (): void => { for (const pid of groups) signalGroup(pid, "SIGKILL"); };
  return {
    track(pid: number, exited: CliProcess<unknown>["exited"]): void {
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
