import type { CursorHostToParent } from "./cursor-host-protocol.js";

const MAX_QUEUE_BYTES = 4 * 1024 * 1024;
/** The estimated cost of an event with no text. */
const EVENT_BYTES = 256;

type RunMessage = Extract<CursorHostToParent, { event: number }>;
type RunEnd = Extract<RunMessage, { kind: "run_end" }>;
type RunFault = Extract<RunMessage, { kind: "run_fault" }>;

/** The host is gone. No answer can come from it. */
export type CursorHostLost = "host_stopped" | "relay_shutting_down";
export type CursorHostEvent = Exclude<RunMessage, RunEnd | RunFault>;
export type CursorHostRunEnd =
  | Pick<RunEnd, "kind" | "outcome" | "counts">
  | { readonly kind: "run_fault"; readonly code: RunFault["code"] | CursorHostLost | "client_too_slow"; readonly counts?: RunFault["counts"] };

export interface CursorHostRun {
  /** Give the next event, and then the end of the run. Only one reader can wait. */
  next(): Promise<CursorHostEvent | CursorHostRunEnd>;
  /** The chat is free for the next prompt, or the host is gone. */
  readonly ended: Promise<CursorHostRunEnd>;
}

const sizeOf = (event: CursorHostEvent): number => {
  if (event.kind === "text_delta") return EVENT_BYTES + Buffer.byteLength(event.text);
  return event.kind === "tool_call" ? EVENT_BYTES + Buffer.byteLength(JSON.stringify(event.input)) : EVENT_BYTES;
};

/** The queue between the channel reader and one client. The reader never waits for the client. */
export const createCursorRunQueue = (onFull: () => void) => {
  let queue: { readonly event: CursorHostEvent; readonly bytes: number }[] = [];
  let queued = 0;
  let lastEvent = 0;
  let full = false;
  let end: CursorHostRunEnd | undefined;
  let wake: ((next: CursorHostEvent | CursorHostRunEnd) => void) | undefined;
  let waiting: Promise<CursorHostEvent | CursorHostRunEnd> | undefined;
  let settle = (_end: CursorHostRunEnd): void => {};
  const ended = new Promise<CursorHostRunEnd>((resolve) => { settle = resolve; });

  const handOver = (next: CursorHostEvent | CursorHostRunEnd): boolean => {
    if (wake === undefined) return false;
    wake(next);
    wake = undefined;
    waiting = undefined;
    return true;
  };

  const add = (event: CursorHostEvent): void => {
    // Only the counts of a cancelled run are of use.
    if (full && event.kind !== "usage") return;
    if (handOver(event)) return;
    const bytes = sizeOf(event);
    if (queued + bytes <= MAX_QUEUE_BYTES) {
      queue.push({ event, bytes });
      queued += bytes;
    } else if (!full) {
      full = true;
      queue = queue.filter((item) => item.event.kind === "usage");
      queued = queue.length * EVENT_BYTES;
      onFull();
    }
  };

  const finish = (last: CursorHostRunEnd): void => {
    if (end !== undefined) return;
    end = full ? { kind: "run_fault", code: "client_too_slow", ...(last.counts === undefined ? {} : { counts: last.counts }) } : last;
    settle(end);
    handOver(end);
  };

  const run: CursorHostRun = {
    next() {
      const item = queue.shift();
      if (item !== undefined) {
        queued -= item.bytes;
        return Promise.resolve(item.event);
      }
      if (end !== undefined) return Promise.resolve(end);
      return waiting ??= new Promise((resolve) => { wake = resolve; });
    },
    ended,
  };
  return {
    run, finish,
    /** Return false if an event is lost or repeated. */
    accept(message: RunMessage): boolean {
      if (message.event !== ++lastEvent) return false;
      if (message.kind === "run_end" || message.kind === "run_fault") finish(message);
      else add(message);
      return true;
    },
  };
};
