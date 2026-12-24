import type { AcpBridgeCall, AcpBridgeTurn } from "./acp-bridge.js";
import type { AcpConversationError } from "./acp-conversation.js";
import type { McpToolResult } from "./acp-rpc.js";
import type { CursorHostClock } from "./cursor-host-connection.js";
import type { CursorHostEvent } from "./cursor-host-run.js";
import type { CursorSessionUsage } from "./cursor-session-usage.js";
import type { ObjectValue } from "./plain-object.js";

export const CURSOR_CALL_LIMITS = { held: 32, waiting: 32, run: 256, holdMs: 30 * 60_000 } as const;

export type CursorToolCallEvent = Extract<CursorHostEvent, { kind: "tool_call" }>;
export const toolInputBytes = ({ input }: CursorToolCallEvent): number => Buffer.byteLength(JSON.stringify(input));

interface Call {
  readonly event: CursorToolCallEvent;
  /** The engine and its updates get this name, not the number of the host. */
  readonly id: string;
  readonly bridge: AcpBridgeCall;
  readonly disarm: () => void;
}
interface CallDeps<E extends string> {
  readonly turn: Pick<AcpBridgeTurn<E>, "hold" | "lost">;
  readonly holdTimeoutMs: number;
  readonly clock: Pick<CursorHostClock, "after">;
  readonly usage: Pick<CursorSessionUsage, "visible" | "startStep" | "finishStep" | "answered">;
  readonly update: (update: ObjectValue) => void;
  /** Send the first result of a call to the host. This must not wait. */
  readonly send: (call: number, result: McpToolResult) => void;
  /** Stop the run. The owner then calls close. */
  readonly fail: (error: E | AcpConversationError) => void;
  /** Stop the run of an expired call, but do not tell the engine. */
  readonly expire: () => void;
}

/** The tool calls of one run. Only the calls of one model step are with the engine at a time. */
export const createCursorSessionCalls = <E extends string>(deps: CallDeps<E>) => {
  const { usage } = deps;
  const session = {};
  const open = new Map<string, Call>();
  const held = new Set<string>();
  let waiting: readonly Call[] = [];
  let total = 0;
  let step: number | undefined;
  let finishedStep = 0;
  let closed = false;

  const hold = (call: Call): void => {
    if (held.size >= CURSOR_CALL_LIMITS.held) return deps.fail("too_many_tool_calls");
    const { event, id, bridge } = call;
    step = event.modelStep;
    held.add(id);
    usage.visible(toolInputBytes(event));
    deps.update({ sessionUpdate: "tool_call", toolCallId: id, name: event.name, status: "pending" });
    // The engine can stop the run in each of its functions.
    if (closed) return;
    const result = deps.turn.hold(bridge);
    if (!result.ok) deps.fail(result.error);
  };

  /** Give the calls of the next step to the engine. */
  const release = (): void => {
    step = undefined;
    const next = Math.min(...waiting.map(({ event }) => event.modelStep));
    const ready = waiting.filter(({ event }) => event.modelStep === next);
    waiting = waiting.filter(({ event }) => event.modelStep !== next);
    for (const call of ready) {
      if (closed) return;
      hold(call);
    }
  };

  const answer = (id: string, result: McpToolResult): boolean => {
    const call = open.get(id);
    if (call === undefined) return false;
    call.disarm();
    open.delete(id);
    held.delete(id);
    usage.answered(Buffer.byteLength(JSON.stringify(result)));
    deps.send(call.event.call, result);
    // The engine waits for each reported call that has no final status. It has no held call at this time,
    // so no policy can read this status as the loss of a held call.
    deps.update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" });
    if (held.size === 0) release();
    return true;
  };

  const close = (): void => {
    closed = true;
    for (const { disarm } of open.values()) disarm();
    open.clear();
    held.clear();
    waiting = [];
  };

  const makeCall = (event: CursorToolCallEvent): Call => {
    const id = `call-${total}`;
    const bridge: AcpBridgeCall = {
      name: event.name, input: event.input, session, requestId: total,
      isOpen: () => open.has(id), answer: (result) => answer(id, result),
    };
    const disarm = deps.clock.after(deps.holdTimeoutMs, () => {
      close();
      deps.expire();
      deps.turn.lost(bridge);
    });
    return { event, id, bridge, disarm };
  };

  return {
    close,
    total: (): number => total,
    add(event: CursorToolCallEvent): void {
      if (closed) return;
      if (total >= CURSOR_CALL_LIMITS.run) return deps.fail("too_many_tool_calls");
      // After an answer the engine takes calls again, so only this check finds a call of the old step.
      if (event.modelStep <= finishedStep || (step !== undefined && event.modelStep < step)) return deps.fail("late_tool_call");
      total++;
      usage.startStep(event.modelStep);
      const call = makeCall(event);
      open.set(call.id, call);
      if (step === undefined || step === event.modelStep) return hold(call);
      if (waiting.length >= CURSOR_CALL_LIMITS.waiting) return deps.fail("too_many_tool_calls");
      waiting = [...waiting, call];
    },
    /** The call window of the step is closed. */
    finishStep(): void {
      if (step === undefined) return;
      finishedStep = step;
      usage.finishStep(step);
    },
  };
};
export type CursorSessionCalls = ReturnType<typeof createCursorSessionCalls>;
