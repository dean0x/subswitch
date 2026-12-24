import type { CursorParentToHost } from "./cursor-host-protocol.js";
import { attempt, within } from "./cursor-sdk-bounded.js";
import { createToolCalls, type CursorToolResult } from "./cursor-sdk-calls.js";
import type { CursorRunFault } from "./cursor-sdk-errors.js";
import { parseSdkMessage, parseSdkResult, parseSdkUpdate, type SdkRunResult, type SdkUpdate } from "./cursor-sdk-events.js";
import { createRunOutput, type CursorRunEvent, type EmitRunEvent } from "./cursor-sdk-output.js";
import { ok, type Result } from "./result.js";

const START_MS = 120_000;
const STOP_MS = 5_000;
const LAST_MESSAGES_MS = 2_000;
const RUN_MS = 24 * 60 * 60_000;
const MAX_MODEL_STEPS = 256;

export type CursorTool = Extract<CursorParentToHost, { kind: "create" }>["tools"][number];
type RunTool = (name: string, input: unknown, context: unknown) => Promise<CursorToolResult>;

/** The members of an SDK agent and of an SDK run that the host uses. */
export interface SdkAgent {
  readonly agentId: string;
  send(prompt: string, options: object): Promise<unknown>;
  close(): void;
}
interface SdkRun {
  stream(): AsyncIterable<unknown>;
  wait(): Promise<unknown>;
  cancel(): Promise<unknown>;
}
const hasFunctions = (value: unknown, names: readonly string[]): value is object =>
  typeof value === "object" && value !== null && names.every((name) => typeof Reflect.get(value, name) === "function");
export const isSdkAgent = (value: unknown): value is SdkAgent =>
  hasFunctions(value, ["send", "close"]) && "agentId" in value && typeof value.agentId === "string" && value.agentId !== "";
const isSdkRun = (value: unknown): value is SdkRun => hasFunctions(value, ["stream", "wait", "cancel"]);

export const customTools = (tools: readonly CursorTool[], run: RunTool): object => Object.fromEntries(tools.map(
  ({ name, description, inputSchema }) => [name, {
    ...(description === undefined ? {} : { description }), inputSchema,
    execute: (input: unknown, context: unknown) => run(name, input, context),
  }],
));

export interface CursorRunDeps {
  readonly agent: SdkAgent;
  readonly tools: readonly CursorTool[];
  /** The empty file system of the chat. */
  readonly fs: unknown;
  readonly emit: EmitRunEvent;
  readonly classify: (fault: unknown) => CursorRunFault;
  /** The SDK did not confirm a cancel. The host must stop, because the run can still use the account. */
  readonly cancelLost: () => void;
}
export interface CursorRun {
  answer(call: number, result: CursorToolResult): boolean;
  /** Cancel the run. The promise ends when the SDK confirms it. */
  stop(): Promise<void>;
  /** Ends after the last event of the run. */
  readonly ended: Promise<void>;
}

export const startCursorRun = (deps: CursorRunDeps, prompt: string, maxOutputTokens: number): CursorRun => {
  const { agent, tools } = deps;
  const steps = new Map<string, number>();
  const counted = new Set<number>();
  const beforeStart = new AbortController();
  let requestStop = (): void => {};
  const stopRequested = new Promise<void>((resolve) => { requestStop = resolve; });
  let run: SdkRun | undefined;
  let fault: CursorRunFault | undefined;
  // The SDK can call back during its cancel, so this mark comes before the cancel starts.
  let stopping = false;
  let stopped: Promise<void> | undefined;
  let over = false;

  const refuse = (code: CursorRunFault): void => {
    if (over || stopping) return;
    fault = code;
    void stop();
  };
  const output = createRunOutput(deps.emit, refuse);

  /** Give each model call its own number. The ID of the SDK stays here. */
  const modelStep = (modelCallId: string): number | undefined => {
    const known = steps.get(modelCallId);
    if (known !== undefined) return known;
    if (steps.size >= MAX_MODEL_STEPS) {
      refuse("run_limit_reached");
      return undefined;
    }
    steps.set(modelCallId, steps.size + 1);
    return steps.size;
  };
  const calls = createToolCalls({
    sessionId: agent.agentId, names: new Set(tools.map(({ name }) => name)), modelStep, refuse,
    forward: (call) => output.send({ kind: "tool_call", ...call }),
  });

  const accept = (update: SdkUpdate | undefined): void => {
    if (over || fault !== undefined) return;
    if (update === undefined) return refuse("run_failed");
    // Counts can come after a cancel. Nothing else of that run is of use.
    if (stopping && update.kind !== "usage") return;
    switch (update.kind) {
      case "text": return output.text(update.text);
      case "hidden": return output.hidden(update.bytes);
      case "tool": return calls.note(update);
      case "foreign_tool": return refuse("foreign_tool");
      case "summary_started": return void output.send({ kind: "summary_started" });
      case "usage": {
        const step = modelStep(update.modelCallId);
        if (step === undefined || counted.has(step)) return;
        counted.add(step);
        return void output.send({ kind: "usage", modelStep: step, counts: update.counts });
      }
      case "ignored": return;
      default: {
        const unreachable: never = update;
        return unreachable;
      }
    }
  };

  // Give the tools and each isolation option again. The limits stop a run that no other check stops.
  const sent = attempt(async () => {
    // The SDK can send an update before send returns. All parts of the run must exist then.
    await Promise.resolve();
    beforeStart.signal.throwIfAborted();
    return agent.send(prompt, {
      mcpServers: {}, limits: { maxSteps: MAX_MODEL_STEPS, maxOutputTokens }, signal: beforeStart.signal,
      local: { fs: deps.fs, customTools: customTools(tools, calls.execute) },
      onDelta: ({ update }: { readonly update: unknown }) => accept(parseSdkUpdate(update)),
    });
  }).then((result) => {
    if (result.ok && isSdkRun(result.value)) run = result.value;
    return result;
  });

  /** Return false if the SDK does not confirm in time. An abort works only before the run exists. */
  const cancelRun = async (): Promise<boolean> => {
    if (run === undefined) {
      beforeStart.abort();
      if (!(await within(sent, STOP_MS)).ok) return false;
    }
    const current = run;
    if (current === undefined) return true;
    const cancelled = await within(attempt(() => current.cancel()), STOP_MS);
    // A run that ended by itself can refuse a cancel.
    return cancelled.ok && (cancelled.value.ok || (await within(attempt(() => current.wait()), STOP_MS)).ok);
  };
  const halt = async (): Promise<void> => {
    output.close();
    requestStop();
    // Start the cancel before the held calls settle. If not, the model can use their fixed result.
    const confirmed = cancelRun();
    calls.close();
    if (!await confirmed) deps.cancelLost();
  };
  const stop = (): Promise<void> => {
    if (stopped !== undefined || over) return stopped ?? Promise.resolve();
    stopping = true;
    return stopped = halt();
  };

  const readMessages = async (current: SdkRun): Promise<void> => {
    for await (const message of current.stream()) accept(parseSdkMessage(message));
  };

  const waitForResult = async (current: SdkRun): Promise<Result<unknown, unknown> | undefined> => {
    const messages = attempt(() => readMessages(current));
    const waited = attempt(() => current.wait());
    const first = await within(Promise.race([waited, stopRequested]), RUN_MS);
    if (!first.ok) refuse("run_limit_reached");
    // The last tool event can still be in the stream. A fault there comes before the end of the run.
    else if (!stopping) await within(messages, LAST_MESSAGES_MS);
    if (!stopping) return waited;
    // The counts of a cancelled run come with its result.
    const late = await within(waited, STOP_MS);
    return late.ok ? late.value : undefined;
  };

  const lastEvent = (result: Result<unknown, unknown> | undefined): CursorRunEvent => {
    const end: SdkRunResult | undefined = result?.ok ? parseSdkResult(result.value) : undefined;
    const counts = end?.counts === undefined ? {} : { counts: end.counts };
    if (fault !== undefined) return { kind: "run_fault", code: fault, ...counts };
    if (end?.status === "finished") return { kind: "run_end", outcome: "completed", ...counts };
    if (stopping || end?.status === "cancelled") return { kind: "run_end", outcome: "cancelled", ...counts };
    return { kind: "run_fault", code: deps.classify(result?.ok ? end?.error : result?.error), ...counts };
  };

  const play = async (): Promise<void> => {
    const start = await within(sent, START_MS);
    if (!start.ok) refuse("network_error");
    const result = run === undefined ? (start.ok && !start.value.ok ? start.value : ok(undefined)) : await waitForResult(run);
    over = true;
    calls.close();
    output.end(lastEvent(result));
  };

  return { answer: calls.answer, stop, ended: play() };
};
