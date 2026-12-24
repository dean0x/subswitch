import { CURSOR_CHANNEL_LIMITS, type CursorHostToParent } from "./cursor-host-protocol.js";
import type { CursorRunFault } from "./cursor-sdk-errors.js";

type RunMessage = Extract<CursorHostToParent, { event: number }>;
type Body<M> = M extends unknown ? Omit<M, "generation" | "operationId" | "chat" | "event"> : never;
export type CursorRunEvent = Body<RunMessage>;
export type EmitRunEvent = (event: number, body: CursorRunEvent) => boolean;

const FLUSH_MS = 50;
const SLOW_FLUSH_MS = 500;
const FLUSH_LENGTH = 64 * 1024;

/**
 * Number the events of one run and join small text parts. The SDK can send more parts than a run has events,
 * so the wait becomes longer when half of the events are used. The last number stays free for the end of the run.
 */
export const createRunOutput = (emit: EmitRunEvent, refuse: (fault: CursorRunFault) => void) => {
  let used = 0;
  let text = "";
  let hidden = 0;
  let timer: NodeJS.Timeout | undefined;
  let closed = false;

  const put = (body: CursorRunEvent): boolean => {
    if (used >= CURSOR_CHANNEL_LIMITS.runEvents - 1) {
      refuse("run_limit_reached");
      return false;
    }
    return emit(++used, body);
  };
  const flush = (): void => {
    if (hidden > 0 && !put({ kind: "hidden_usage", bytes: Math.min(hidden, CURSOR_CHANNEL_LIMITS.promptBytes) })) refuse("run_failed");
    hidden = 0;
    const part = text;
    text = "";
    if (part !== "" && !closed && !put({ kind: "text_delta", text: part })) refuse("run_failed");
  };
  const discard = (): void => {
    clearTimeout(timer);
    text = "";
    hidden = 0;
  };
  const wait = (): void => {
    timer = setTimeout(() => {
      timer = undefined;
      if (text === "" && hidden === 0) return;
      flush();
      if (!closed) wait();
    }, used < CURSOR_CHANNEL_LIMITS.runEvents / 2 ? FLUSH_MS : SLOW_FLUSH_MS);
  };
  const pending = (): void => {
    if (text.length >= FLUSH_LENGTH) flush();
    if (timer !== undefined || closed) return;
    flush();
    wait();
  };

  return {
    text(part: string): void { text += part; pending(); },
    hidden(bytes: number): void { hidden += bytes; pending(); },
    /** Send an event after all text that came before it. */
    send(body: CursorRunEvent): boolean {
      if (!closed) flush();
      return put(body);
    },
    /** Send no more text. */
    close(): void {
      closed = true;
      discard();
    },
    end(body: CursorRunEvent): void {
      if (!closed) flush();
      closed = true;
      discard();
      emit(used + 1, body);
    },
  };
};
