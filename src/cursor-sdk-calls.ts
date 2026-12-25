import type { CursorJsonObject, CursorParentToHost } from "./cursor-host-protocol.js";
import type { CursorRunFault } from "./cursor-sdk-errors.js";
import type { SdkToolEvent } from "./cursor-sdk-events.js";
import { err, ok, type Result } from "./result.js";

const EVENT_WAIT_MS = 5_000;
/** The relay stops a held run before this limit. This is the second limit, for a relay that does not. */
const HOLD_MS = 31 * 60_000;
const MAX_OPEN_CALLS = 32;
const MAX_RUN_CALLS = 256;

export type CursorToolResult = Extract<CursorParentToHost, { kind: "answer" }>["result"];
export interface CursorToolCall {
  readonly call: number;
  readonly modelStep: number;
  readonly name: string;
  readonly input: CursorJsonObject;
}

export const refusedToolResult = (): CursorToolResult =>
  ({ content: [{ type: "text", text: "This tool call did not complete." }], isError: true });

interface OpenCall {
  readonly name: string;
  readonly input: CursorJsonObject;
  readonly settle: (result: CursorToolResult) => void;
  timer: NodeJS.Timeout;
  handle?: number;
}
interface KnownEvent {
  readonly modelCallId?: string;
  readonly name?: string;
  readonly unnamedTimer?: NodeJS.Timeout;
}
interface ToolCallDeps {
  readonly sessionId: string;
  readonly names: ReadonlySet<string>;
  readonly modelStep: (modelCallId: string) => number | undefined;
  readonly forward: (call: CursorToolCall) => boolean;
  /** Stop the run. The owner then calls close. */
  readonly refuse: (fault: CursorRunFault) => void;
}

interface AdmittedCall {
  readonly id: string;
  readonly input: CursorJsonObject;
  readonly signal?: AbortSignal;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
// The channel codec checks each value of the input.
const isInput = (value: unknown): value is CursorJsonObject => isObject(value);

/** The tool calls of one run. Each call that the SDK starts waits here for its event and then for its result. */
export const createToolCalls = (deps: ToolCallDeps) => {
  const events = new Map<string, KnownEvent>();
  const started = new Set<string>();
  const open = new Map<string, OpenCall>();
  const ids = new Map<number, string>();
  let handles = 0;
  let closed = false;

  const settle = (id: string, result: CursorToolResult): boolean => {
    const call = open.get(id);
    if (call === undefined) return false;
    open.delete(id);
    if (call.handle !== undefined) ids.delete(call.handle);
    clearTimeout(call.timer);
    call.settle(result);
    return true;
  };

  /** Give a call to the relay when both the call and its event are here. */
  const bind = (id: string): void => {
    const call = open.get(id);
    const event = events.get(id);
    if (call === undefined || call.handle !== undefined || event?.modelCallId === undefined) return;
    if (event.name !== undefined && event.name !== call.name) return deps.refuse("foreign_tool");
    const modelStep = deps.modelStep(event.modelCallId);
    if (modelStep === undefined) return;
    clearTimeout(call.timer);
    call.timer = setTimeout(() => deps.refuse("tool_call_lost"), HOLD_MS);
    const handle = ++handles;
    call.handle = handle;
    ids.set(handle, id);
    if (!deps.forward({ call: handle, modelStep, name: call.name, input: call.input })) deps.refuse("tool_input_too_large");
  };

  const hold = (name: string, { id, input, signal }: AdmittedCall): Promise<CursorToolResult> =>
    new Promise((resolve) => {
      const lost = (): void => deps.refuse("tool_call_lost");
      open.set(id, {
        name, input, timer: setTimeout(() => deps.refuse("tool_event_timeout"), EVENT_WAIT_MS),
        settle: (result) => {
          signal?.removeEventListener("abort", lost);
          resolve(result);
        },
      });
      if (signal?.aborted) return lost();
      signal?.addEventListener("abort", lost, { once: true });
      bind(id);
    });

  /** Check a call of the SDK before it can wait. */
  const admit = (input: unknown, context: unknown): Result<AdmittedCall, CursorRunFault> => {
    if (!isObject(context) || context.sessionId !== deps.sessionId) return err("foreign_session");
    if (open.size >= MAX_OPEN_CALLS || started.size >= MAX_RUN_CALLS) return err("too_many_tool_calls");
    const { toolCallId: id, signal } = context;
    // A call with no ID can never match an event.
    if (typeof id !== "string" || id === "") return err("tool_event_timeout");
    if (started.has(id) || !isInput(input)) return err("run_failed");
    return ok({ id, input, ...(signal instanceof AbortSignal ? { signal } : {}) });
  };

  return {
    /** Check the tool name of an event, and keep the model step of its call. */
    note({ callId, modelCallId, stage, tool }: SdkToolEvent): void {
      if (closed) return;
      if (tool.kind === "foreign" || (tool.kind === "custom" && !deps.names.has(tool.name))) return deps.refuse("foreign_tool");
      const known = started.has(callId);
      if (stage === "completed" && tool.kind === "unnamed" && !known) return deps.refuse("foreign_tool");
      if (stage !== "started" || events.has(callId)) return;
      if (events.size >= MAX_RUN_CALLS) return deps.refuse("too_many_tool_calls");
      events.set(callId, {
        ...(modelCallId === undefined ? {} : { modelCallId }),
        ...(tool.kind === "custom" ? { name: tool.name } : {}),
        // An event can have no tool name. Then only a call of a custom tool shows that the tool is ours.
        ...(tool.kind === "unnamed" && !known ? { unnamedTimer: setTimeout(() => deps.refuse("foreign_tool"), EVENT_WAIT_MS) } : {}),
      });
      bind(callId);
    },
    async execute(name: string, input: unknown, context: unknown): Promise<CursorToolResult> {
      if (closed) return refusedToolResult();
      const call = admit(input, context);
      if (!call.ok) {
        deps.refuse(call.error);
        return refusedToolResult();
      }
      started.add(call.value.id);
      clearTimeout(events.get(call.value.id)?.unnamedTimer);
      return hold(name, call.value);
    },
    answer(handle: number, result: CursorToolResult): boolean {
      const id = ids.get(handle);
      return id !== undefined && settle(id, result);
    },
    /** Settle each open call one time. A later call gets the same fixed error. */
    close(): void {
      closed = true;
      for (const { unnamedTimer } of events.values()) clearTimeout(unnamedTimer);
      for (const id of [...open.keys()]) settle(id, refusedToolResult());
    },
  };
};
export type CursorToolCalls = ReturnType<typeof createToolCalls>;
