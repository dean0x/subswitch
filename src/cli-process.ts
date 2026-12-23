import type { Readable, Writable } from "node:stream";
import { err, ok, type Result } from "./result.js";

export const CLI_KILL_GRACE_MS = 2_000;
export const CLOSE_AFTER_KILL_MS = 500;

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
}

const readCapped = <E>(stream: Readable, cap: number, stop: () => void, failure: E): Promise<Result<Buffer, E>> =>
  new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const fail = (): void => {
      if (done) return;
      done = true;
      chunks.length = 0;
      stop();
      resolve(err(failure));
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

export type SignalGroup = (pid: number, signal: NodeJS.Signals | 0) => boolean;

export const trackCliProcess = <E, SpawnError>(child: ReturnType<CliSpawn>, {
  signalGroup, maxStderrBytes, stderrError, closeError, spawnError,
}: {
  readonly signalGroup: SignalGroup;
  readonly maxStderrBytes: number;
  readonly stderrError: E;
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
  const stderr = readCapped(diagnostics, maxStderrBytes, killGroup, stderrError);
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
  return ok({ stdin, stdout, stderr, exited, killGroup });
};

export const readCliCommandOutput = async <E>(child: CliProcess<E>, {
  timeoutMs, maxBytes, signal, failed, aborted, timeout, waitForStop,
}: {
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly signal?: AbortSignal | undefined;
  readonly failed: E;
  readonly aborted: E;
  readonly timeout: E;
  readonly waitForStop: boolean;
}): Promise<Result<Buffer, E>> => {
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
    const output = readCapped(child.stdout, maxBytes, () => interrupt(failed), failed);
    if (!child.stdin.writableEnded) child.stdin.end();
    const completed = child.exited.then((exit) => {
      if (!exit.ok) return exit;
      if (exit.value.code !== 0 || exit.value.signal !== null) return err(failed);
      return output;
    });
    const result = await Promise.race([completed, interrupted]);
    if (waitForStop && stopped) await child.exited;
    return result;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", callerAbort);
  }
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
