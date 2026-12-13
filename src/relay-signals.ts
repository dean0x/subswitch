import type { RelayStopFields } from "./relay-log.js";

export type RelaySignal = NonNullable<RelayStopFields["signal"]> | "SIGUSR2";
export type RelaySignalHandler = (signal: RelaySignal, at: number) => void;

// A client can verify the child after the record rename but before the IPC ack.
// Queue one signal until ownership is certain. A stop takes priority over a restart.
export function watchRelaySignals(
  on: (signal: RelaySignal, listener: () => void) => void,
  platform: NodeJS.Platform,
  now: () => number,
): (run: RelaySignalHandler) => void {
  let pending: { signal: RelaySignal; at: number } | undefined;
  let handle: RelaySignalHandler = (signal, at) => {
    if (pending === undefined || pending.signal === "SIGUSR2") pending = { signal, at };
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGUSR2"] as const) {
    if (signal === "SIGUSR2" && platform === "win32") continue;
    on(signal, () => handle(signal, now()));
  }
  return (run) => {
    handle = run;
    if (pending !== undefined) run(pending.signal, pending.at);
  };
}
