import { constants } from "node:os";
import type { CursorHost } from "./cursor-host.js";

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Run the host task of one command, and stop its host in every case. After a stop signal, or when nobody can read
 * the output any more, the command ends here, but not before its host process and its store are gone.
 */
export const withCursorHost = async <T>(host: CursorHost, task: (host: CursorHost) => Promise<T>): Promise<T> => {
  let exitCode: number | undefined;
  const interrupt = (code: number): void => {
    exitCode ??= code;
    void host.stop();
  };
  const onSignal = (signal: (typeof STOP_SIGNALS)[number]): void => interrupt(128 + constants.signals[signal]);
  const onClosedOutput = (): void => interrupt(1);
  for (const signal of STOP_SIGNALS) process.on(signal, onSignal);
  process.stdout.on("error", onClosedOutput);
  try {
    return await task(host);
  } finally {
    await host.stop();
    if (exitCode !== undefined) process.exit(exitCode);
    for (const signal of STOP_SIGNALS) process.off(signal, onSignal);
    process.stdout.off("error", onClosedOutput);
  }
};
