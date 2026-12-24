import assert from "node:assert/strict";
import { afterEach, beforeEach, it, mock } from "node:test";
import { CURSOR_CHANNEL_LIMITS } from "../../src/cursor-host-protocol.js";
import { createRunOutput, type CursorRunEvent } from "../../src/cursor-sdk-output.js";
import { startCursorRun, type SdkAgent } from "../../src/cursor-sdk-run.js";
import {
  CHANNEL_COUNTS, modelCallCompleted, SDK_AGENT, SDK_CALL, SDK_USAGE, summaryStarted, textDelta, toolEvent, toolMessage,
} from "../fixtures/cursor-sdk-events.js";
import { READ_TOOL } from "../helpers/cursor-host-child.js";

beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
afterEach(() => mock.timers.reset());

/** Let all promise steps run. The timers of the test stay still. */
const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });
const tick = async (ms: number) => { mock.timers.tick(ms); await settle(); };

interface SendOptions {
  readonly limits: object;
  readonly signal: AbortSignal;
  readonly local: { readonly customTools: Readonly<Record<string, { execute(input: unknown, context: unknown): Promise<unknown> }>> };
  onDelta(args: { readonly update: unknown }): void;
}

/** A run of the SDK in this process. The test controls each step. */
const setup = async (sdk: { readonly maxSteps?: number; readonly cancel?: () => Promise<void>; readonly send?: () => Promise<unknown>; readonly lastMessage?: object } = {}) => {
  const events: CursorRunEvent[] = [];
  let options: SendOptions | undefined;
  let finish = (_result: unknown): void => {};
  let cancels = 0;
  let lost = 0;
  const waited = new Promise((resolve) => { finish = resolve; });
  const agent: SdkAgent = {
    agentId: SDK_AGENT, close: () => {},
    send: async (_prompt, given) => {
      options = given as SendOptions;
      return sdk.send?.() ?? {
        wait: () => waited, async *stream() {
          await waited;
          await settle();
          if (sdk.lastMessage !== undefined) yield sdk.lastMessage;
        },
        cancel: () => { cancels++; return sdk.cancel?.() ?? Promise.resolve(finish({ status: "cancelled", usage: SDK_USAGE })); },
      };
    },
  };
  const run = startCursorRun({
    agent, tools: [READ_TOOL], fs: {}, classify: () => "run_failed",
    emit: (_event, body) => { events.push(body); return true; }, cancelLost: () => { lost++; },
  }, "prompt", { maxSteps: sdk.maxSteps ?? 256, maxOutputTokens: 1000 });
  await settle();
  const update = (value: unknown): void => options?.onDelta({ update: value });
  const execute = (toolCallId = SDK_CALL, context: object = {}) =>
    options?.local.customTools.read?.execute({}, { toolCallId, sessionId: SDK_AGENT, ...context });
  const last = () => events.at(-1);
  return { run, events, update, execute, last, options: () => options, finish: (result: unknown) => finish(result), cancels: () => cancels, lost: () => lost };
};

it("gives the SDK the step limit, the output limit and a stop signal", async () => {
  const { options, finish, run } = await setup();
  assert.deepEqual(options()?.limits, { maxSteps: 256, maxOutputTokens: 1000 });
  assert.equal(options()?.signal.aborted, false);
  finish({ status: "finished" });
  await run.ended;
});

it("cancels a run if a call has no event in 5 s", async () => {
  const { execute, last, cancels } = await setup();
  const result = execute();
  await tick(4_999);
  assert.equal(cancels(), 0);
  await tick(1);
  assert.deepEqual(last(), { kind: "run_fault", code: "tool_event_timeout", counts: CHANNEL_COUNTS });
  assert.equal(cancels(), 1);
  assert.deepEqual(await result, { content: [{ type: "text", text: "This tool call did not complete." }], isError: true });
});

it("does not guess the model step if an event has no model call ID", async () => {
  const { execute, update, events, last } = await setup();
  void execute();
  update(toolEvent("read", SDK_CALL, ""));
  await tick(4_999);
  assert.deepEqual(events, []);
  await tick(1);
  assert.equal(last()?.kind === "run_fault" && last(), last());
  assert.deepEqual(last(), { kind: "run_fault", code: "tool_event_timeout", counts: CHANNEL_COUNTS });
});

it("accepts an event with no tool name only if a custom tool gets the call in 5 s", async () => {
  const known = await setup();
  known.update(toolEvent(undefined));
  void known.execute();
  await tick(10_000);
  assert.deepEqual(known.events.map(({ kind }) => kind), ["tool_call"]);
  const unknown = await setup();
  unknown.update(toolEvent(undefined));
  await tick(5_000);
  assert.deepEqual(unknown.last(), { kind: "run_fault", code: "foreign_tool", counts: CHANNEL_COUNTS });
});

it("refuses a call with another name than its event", async () => {
  const { update, last } = await setup();
  const other = await setup();
  update({ ...toolEvent("read"), toolCall: { type: "mcp", args: { toolName: "write" } } });
  await settle();
  assert.equal(last()?.kind, "run_fault");
  // The run of one tool has no second name, so give the event of a call that already ran.
  void other.execute("a");
  other.update(toolEvent("read", "a"));
  void other.execute("a");
  await settle();
  assert.deepEqual(other.last(), { kind: "run_fault", code: "run_failed", counts: CHANNEL_COUNTS });
});

it("stops a call that no relay settles after 31 minutes", async () => {
  const { execute, update, last } = await setup();
  void execute();
  update(toolEvent("read"));
  await tick(31 * 60_000 - 1);
  assert.equal(last()?.kind, "tool_call");
  await tick(1);
  assert.deepEqual(last(), { kind: "run_fault", code: "tool_call_lost", counts: CHANNEL_COUNTS });
});

it("ends the run if the SDK aborts a held call, and leaves no listener", async () => {
  const { run, execute, update, last, finish } = await setup();
  const signal = new AbortController();
  const settled = execute("a", { signal: signal.signal });
  update(toolEvent("read", "a"));
  assert.equal(run.answer(1, { content: [], isError: false }), true);
  assert.deepEqual(await settled, { content: [], isError: false });
  signal.abort();
  await settle();
  assert.equal(last()?.kind, "tool_call");
  const held = new AbortController();
  void execute("b", { signal: held.signal });
  update(toolEvent("read", "b"));
  held.abort();
  await settle();
  assert.deepEqual(last(), { kind: "run_fault", code: "tool_call_lost", counts: CHANNEL_COUNTS });
  finish(undefined);
});

it("reports a cancel that the SDK does not confirm in 5 s", async () => {
  const { run, lost, last, execute, update } = await setup({ cancel: () => new Promise(() => {}) });
  let settled = false;
  void execute()?.then(() => { settled = true; });
  update(toolEvent("read"));
  let confirmed = false;
  void run.stop().then(() => { confirmed = true; });
  await settle();
  // The held call does not wait for the cancel.
  assert.equal(settled, true);
  await tick(4_999);
  assert.deepEqual([confirmed, lost()], [false, 0]);
  await tick(1);
  assert.deepEqual([confirmed, lost()], [true, 1]);
  assert.deepEqual(last(), { kind: "run_end", outcome: "cancelled" });
});

it("waits at most 5 s for the counts of a cancelled run", async () => {
  const { run, lost, events, update } = await setup({ cancel: async () => {} });
  await run.stop();
  update(textDelta("late"));
  update(summaryStarted);
  update(modelCallCompleted());
  await tick(4_999);
  assert.deepEqual(events, [{ kind: "usage", modelStep: 1, counts: CHANNEL_COUNTS }]);
  await tick(1);
  assert.deepEqual(events.at(-1), { kind: "run_end", outcome: "cancelled" });
  assert.equal(lost(), 0);
});

it("reads the last stream message before it ends a run", async () => {
  const { run, finish, last } = await setup({ lastMessage: toolMessage("shell") });
  finish({ status: "finished", usage: SDK_USAGE });
  await run.ended;
  assert.deepEqual(last(), { kind: "run_fault", code: "foreign_tool", counts: CHANNEL_COUNTS });
});

it("bounds a send that never gives a run", async () => {
  const { last, lost } = await setup({ send: () => new Promise(() => {}) });
  await tick(119_999);
  assert.equal(last(), undefined);
  await tick(1);
  assert.deepEqual(last(), { kind: "run_fault", code: "network_error" });
  await tick(5_000);
  assert.equal(lost(), 1);
});

it("gives the SDK a lower step limit of the caller, and stops a run that passes it", async () => {
  const { events, update, last, options } = await setup({ maxSteps: 2 });
  assert.deepEqual(options()?.limits, { maxSteps: 2, maxOutputTokens: 1000 });
  for (const step of ["m1", "m2", "m3"]) update(modelCallCompleted(step));
  await settle();
  assert.deepEqual(last(), { kind: "run_fault", code: "run_limit_reached", counts: CHANNEL_COUNTS });
  assert.equal(events.length, 3);
});

it("stops a run at 256 model steps and at 256 tool calls", async () => {
  const steps = await setup();
  for (let step = 1; step <= 256; step++) steps.update(modelCallCompleted(`m${step}`));
  assert.equal(steps.events.length, 256);
  steps.update(modelCallCompleted("m257"));
  await settle();
  assert.deepEqual(steps.last(), { kind: "run_fault", code: "run_limit_reached", counts: CHANNEL_COUNTS });
  const calls = await setup();
  for (let call = 1; call <= 256; call++) {
    void calls.execute(`c${call}`);
    calls.update(toolEvent("read", `c${call}`));
    assert.equal(calls.run.answer(call, { content: [], isError: false }), true);
  }
  void calls.execute("c257");
  await settle();
  assert.deepEqual(calls.last(), { kind: "run_fault", code: "too_many_tool_calls", counts: CHANNEL_COUNTS });
});

it("ends a finished run one time, and ignores what comes later", async () => {
  const { run, events, update, execute, finish } = await setup();
  finish({ status: "finished", usage: { ...SDK_USAGE, inputTokens: -1 } });
  await run.ended;
  update(textDelta("late"));
  await run.stop();
  assert.deepEqual(events, [{ kind: "run_end", outcome: "completed" }]);
  assert.equal((await execute() as { isError: boolean }).isError, true);
});

it("keeps the last event number for the end, and joins text for longer after half of the numbers", () => {
  const numbers: number[] = [];
  const faults: string[] = [];
  const output = createRunOutput((event) => { numbers.push(event); return true; }, (fault) => { faults.push(fault); });
  const half = CURSOR_CHANNEL_LIMITS.runEvents / 2;
  for (let event = 1; event < half; event++) output.send({ kind: "summary_started" });
  output.text("a");
  output.text("b");
  assert.equal(numbers.length, half);
  mock.timers.tick(499);
  assert.equal(numbers.length, half);
  mock.timers.tick(1);
  assert.equal(numbers.length, half + 1);
  for (let event = half + 2; event < CURSOR_CHANNEL_LIMITS.runEvents; event++) output.send({ kind: "summary_started" });
  assert.deepEqual(faults, []);
  assert.equal(output.send({ kind: "summary_started" }), false);
  assert.deepEqual(faults, ["run_limit_reached"]);
  output.end({ kind: "run_fault", code: "run_limit_reached" });
  assert.equal(numbers.at(-1), CURSOR_CHANNEL_LIMITS.runEvents);
});
