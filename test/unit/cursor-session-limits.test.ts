import assert from "node:assert/strict";
import { it } from "node:test";
import { CURSOR_CHANNEL_LIMITS } from "../../src/cursor-host-protocol.js";
import { createCursorRunQueue } from "../../src/cursor-host-run.js";
import type { CursorHost } from "../../src/cursor-host.js";
import { ok } from "../../src/result.js";
import { createFakeHost, settle } from "../helpers/cursor-fake-host.js";
import { codeOfStart, contextOf, count, sessionRig, toolCall } from "../helpers/cursor-session-rig.js";

const MIB = 1024 * 1024;
const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], isError: false });
const range = (length: number) => Array.from({ length }, (_, i) => i + 1);

for (const [name, expected] of [["Read_a-1", "ok"], ["x".repeat(128), "ok"], ["Task", "ok"], ["x".repeat(129), "tool_name_unsupported"],
  ["a.b", "tool_name_unsupported"], ["task", "tool_name_unsupported"], ["Read\n", "tool_name_unsupported"]] as const) {
  it(`gives ${expected} for the tool name ${JSON.stringify(name.slice(0, 12))} of ${name.length} characters`, async () => {
    const fake = createFakeHost();
    assert.equal(await codeOfStart(contextOf(["Read", name]), {}, fake), expected);
    assert.equal(fake.children.length, expected === "ok" ? 1 : 0);
    if (expected === "ok") assert.deepEqual(fake.child().last("create").tools.map((tool) => tool.name), ["Read", name]);
  });
}

it("starts no chat when the signal is already aborted", async () => {
  const fake = createFakeHost();
  const side = contextOf();
  side.startup.abort();
  assert.equal(await codeOfStart(side, {}, fake), "relay_shutting_down");
  assert.equal(fake.children.length, 0);
});

it("closes a chat that comes after the slot is gone", async () => {
  const fake = createFakeHost({ mute: ["create"] });
  const side = contextOf();
  const start = codeOfStart(side, {}, fake);
  await settle();
  side.startup.abort();
  fake.child().reply(fake.child().last("create"), { kind: "ack" });
  assert.equal(await start, "relay_shutting_down");
  assert.deepEqual(fake.child().kinds(), ["hello", "create", "close"]);
});

it("refuses a new run over the carried token total, but not at the limit", async () => {
  const fake = createFakeHost();
  assert.equal(await codeOfStart(contextOf(["Read"], { tokens: 1_001 }), {}, fake), "conversation_tokens_exceeded");
  assert.equal(fake.children.length, 0);
  assert.equal(await codeOfStart(contextOf(["Read"], { tokens: 1_000 }), {}, fake), "ok");
});

it("sends a prompt of 4 MiB and refuses one more byte", async () => {
  const rig = await sessionRig();
  assert.equal(await rig.prompt("x".repeat(4 * MIB + 1)), "prompt_too_large");
  assert.equal(rig.child().kinds().includes("send"), false);
  await rig.run("x".repeat(4 * MIB));
  assert.equal(rig.child().last("send").prompt.length, 4 * MIB);
});

it("gives prompt_too_large when the JSON form does not fit in one line of the channel", async () => {
  const rig = await sessionRig();
  assert.equal(await rig.prompt("\0".repeat(2 * MIB)), "prompt_too_large");
});

it("sends the same output limit for each run, whatever the cap of the config", async () => {
  const rig = await sessionRig();
  await rig.run();
  assert.deepEqual(rig.child().last("send").limits, { maxSteps: 256, maxOutputTokens: 328_000 });
});

it("sends a result of 1 MiB and ends the run at one more byte", async () => {
  const empty = Buffer.byteLength(JSON.stringify(text("")));
  for (const [extra, failures] of [[0, []], [1, ["tool_result_too_large"]]] as const) {
    const rig = await sessionRig();
    await rig.run();
    await rig.emit(toolCall(1, 1));
    assert.equal(rig.held[0]?.answer(text("x".repeat(MIB - empty + extra))), true);
    await settle();
    assert.deepEqual([rig.failures, rig.child().kinds().filter((kind) => kind === "answer").length], [failures, 1 - extra]);
  }
});

it("takes only the first answer of an open call", async () => {
  const rig = await sessionRig();
  await rig.run();
  const idle = rig.pending();
  await rig.emit(toolCall(1, 1));
  const [call] = rig.held;
  assert.equal(call?.isOpen(), true);
  assert.deepEqual([call?.answer(text("one")), call?.isOpen(), call?.answer(text("two"))], [true, false, false]);
  await settle();
  assert.equal(rig.pending(), idle);
  assert.equal(rig.child().kinds().filter((kind) => kind === "answer").length, 1);
});

it("ends the run with a closed code when the host refuses an answer", async () => {
  const rig = await sessionRig({}, createFakeHost({ mute: ["answer"] }));
  const run = await rig.run();
  await rig.emit(toolCall(1, 1));
  assert.equal(rig.held[0]?.answer(text("one")), true);
  await settle();
  rig.child().reply(rig.child().last("answer"), { kind: "operation_fault", code: "run_failed" });
  await settle();
  assert.deepEqual([rig.failures, run.end], [["run_failed"], "run_failed"]);
  assert.equal(rig.child().kinds().filter((kind) => kind === "cancel").length, 1);
});

for (const end of ["cancel", "stop", "revoke", "run end", "limit"] as const) {
  it(`settles each open call one time and clears its timer: ${end}`, async () => {
    const rig = await sessionRig();
    await rig.run();
    const idle = rig.pending();
    await rig.emit(toolCall(1, 1), toolCall(2, 1), toolCall(3, 2));
    assert.deepEqual([rig.held.length, rig.pending() - idle], [2, 3]);
    if (end === "cancel") rig.session.cancel();
    else if (end === "stop") void rig.session.stop();
    else if (end === "revoke") rig.session.revoke();
    else if (end === "run end") await rig.emit({ kind: "run_end", outcome: "completed" });
    else await rig.advance(30 * 60_000);
    assert.deepEqual(rig.held.map((call) => call.isOpen()), [false, false]);
    assert.deepEqual(rig.held.map((call) => call.answer(text("late"))), [false, false]);
    await settle();
    assert.ok(rig.pending() <= idle);
    assert.equal(rig.child().kinds().includes("answer"), false);
    assert.equal(rig.lost.length, end === "limit" ? 1 : 0);
    if (end === "limit") assert.equal(rig.lost[0], rig.held[0]);
    const cancels = rig.child().kinds().filter((kind) => kind === "cancel").length;
    assert.equal(cancels, end === "run end" || end === "revoke" ? 0 : 1);
    if (end === "revoke") await rig.emit(toolCall(4, 1));
    assert.equal(rig.held.length, 2);
  });
}

it("gives the calls of the next step to the engine only after the last answer", async () => {
  const rig = await sessionRig();
  await rig.run();
  await rig.emit(toolCall(1, 1), toolCall(2, 1), toolCall(3, 2));
  rig.held[0]?.answer(text("one"));
  assert.equal(rig.held.length, 2);
  rig.held[1]?.answer(text("two"));
  assert.equal(rig.held.length, 3);
});

it("ends the run at a call of a lower step than the open one", async () => {
  const rig = await sessionRig();
  await rig.run();
  await rig.emit(count(1, 10, 1), count(2, 10, 1), toolCall(1, 3), toolCall(2, 2));
  assert.deepEqual([rig.held.length, rig.failures], [1, ["late_tool_call"]]);
});

it("ends the run with the code of the engine when the engine refuses a call", async () => {
  const rig = await sessionRig();
  const run = await rig.run();
  await rig.emit(toolCall(1, 1), toolCall(2, 2), toolCall(3, 2));
  rig.refusal.code = "conversation_busy";
  rig.held[0]?.answer(text("one"));
  await settle();
  assert.deepEqual([rig.held.length, rig.failures, run.end], [2, ["conversation_busy"], "conversation_busy"]);
});

it("uses only the counts of a run after its cancel", async () => {
  const rig = await sessionRig({}, createFakeHost({ mute: ["cancel"] }));
  const run = await rig.run();
  rig.session.cancel();
  await rig.emit({ kind: "text_delta", text: "late" }, { kind: "hidden_usage", bytes: 9 }, toolCall(1, 1), count(1, 10, 1));
  assert.deepEqual([rig.updates.length, rig.held.length, rig.failures, run.end], [0, 0, [], undefined]);
  await rig.emit({ kind: "run_end", outcome: "cancelled" });
  assert.equal(run.end, "cancelled");
  assert.equal(rig.session.usage?.final({ inputTokens: 0, outputTokens: 0, source: "estimate" }).outputTokens, 1);
});

it("ends the stop only after the counts of the run are here", async () => {
  const rig = await sessionRig({}, createFakeHost({ mute: ["cancel"] }));
  await rig.run();
  let stopped = false;
  void rig.session.stop().then(() => { stopped = true; });
  await settle();
  rig.child().reply(rig.child().last("cancel"), { kind: "ack" });
  await settle();
  assert.deepEqual([rig.child().kinds().at(-1), stopped], ["close", false]);
  await rig.emit({ kind: "run_end", outcome: "cancelled", counts: { input: 10, output: 3, cacheRead: 0, cacheWrite: 0 } });
  assert.equal(stopped, true);
  assert.deepEqual(rig.session.usage?.final({ inputTokens: 0, outputTokens: 0, source: "estimate" }),
    { inputTokens: 10, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, source: "acp" });
});

it("gives run_failed for a cancelled run that nobody cancelled", async () => {
  const rig = await sessionRig();
  const run = await rig.run();
  await rig.emit({ kind: "run_end", outcome: "cancelled" });
  assert.equal(run.end, "run_failed");
});

it("holds 32 calls of one step and ends the run at 33", async () => {
  const rig = await sessionRig();
  await rig.run();
  await rig.emit(...range(32).map((call) => toolCall(call, 1)));
  assert.deepEqual([rig.held.length, rig.failures], [32, []]);
  await rig.emit(toolCall(33, 1));
  assert.deepEqual([rig.held.length, rig.failures], [32, ["too_many_tool_calls"]]);
});

it("lets 32 calls wait for the next step and ends the run at 33", async () => {
  const rig = await sessionRig();
  await rig.run();
  await rig.emit(toolCall(1, 1), ...range(32).map((call) => toolCall(call + 1, 2)));
  assert.deepEqual([rig.held.length, rig.failures], [1, []]);
  await rig.emit(toolCall(34, 2));
  assert.deepEqual([rig.held.length, rig.failures], [1, ["too_many_tool_calls"]]);
});

it("takes 256 calls in one run, asks for a new run at 200 and ends the run at 257", async () => {
  const rig = await sessionRig();
  await rig.run();
  for (const call of range(256)) {
    await rig.emit(toolCall(call, Math.ceil(call / 2)));
    if (call === 199 || call === 200) assert.equal(rig.session.rotation?.due(), call === 200);
    assert.equal(rig.held.at(-1)?.answer(text("ok")), true);
  }
  assert.deepEqual([rig.held.length, rig.failures], [256, []]);
  await rig.emit(toolCall(257, 200));
  assert.deepEqual([rig.held.length, rig.failures], [256, ["too_many_tool_calls"]]);
});

it("asks for a new run at 200 model steps", async () => {
  const rig = await sessionRig();
  await rig.run();
  await rig.emit(count(199, 10, 1));
  assert.equal(rig.session.rotation?.due(), false);
  await rig.emit(count(200, 10, 1));
  assert.equal(rig.session.rotation?.due(), true);
});

for (const [given, limit] of [[5, 5], [1_000, 200]] as const) {
  it(`asks for a new run at ${limit} model steps if the caller gives ${given}`, async () => {
    const rig = await sessionRig({ rotateModelSteps: given });
    await rig.run();
    await rig.emit(count(limit - 1, 10, 1));
    assert.equal(rig.session.rotation?.due(), false);
    await rig.emit(count(limit, 10, 1));
    assert.equal(rig.session.rotation?.due(), true);
  });
}

it("asks for a new run at 200,000 output tokens", async () => {
  const rig = await sessionRig();
  await rig.run();
  await rig.emit(count(1, 10, 199_999));
  assert.equal(rig.session.rotation?.due(), false);
  await rig.emit({ kind: "text_delta", text: "four" });
  assert.equal(rig.session.rotation?.due(), true);
});

it("refuses a second prompt while the last run did not end, and each prompt after the stop", async () => {
  const rig = await sessionRig();
  await rig.run();
  assert.equal(await rig.prompt(), "chat_busy");
  rig.session.cancel();
  await settle();
  assert.equal(rig.child().kinds().at(-1), "cancel");
  await rig.session.stop();
  assert.equal(await rig.prompt(), "chat_ended");
  assert.equal(rig.child().kinds().filter((kind) => kind === "cancel").length, 1);
});

/** A host with a real queue and no channel, for a large quantity of data. */
const dataHost = () => {
  const calls: string[] = [];
  let queue = createCursorRunQueue(() => { calls.push("full"); });
  let event = 0;
  const host: Pick<CursorHost, "create" | "check" | "send" | "answer" | "cancel" | "close"> = {
    create: async () => ok(1),
    check: async () => ok(undefined),
    send: async () => { queue = createCursorRunQueue(() => { calls.push("full"); }); event = 0; return ok(queue.run); },
    answer: () => Promise.reject(new Error("no host")),
    cancel: () => { calls.push("cancel"); return Promise.reject(new Error("no host")); },
    close: async () => { calls.push("close"); },
  };
  const emit = async (body: object): Promise<void> => {
    queue.accept({ generation: 1, operationId: 1, chat: 1, event: ++event, ...body } as Parameters<typeof queue.accept>[0]);
    await settle();
  };
  return { host, calls, emit };
};

it("takes 64 MiB in one reply, ends the run at one more event, and starts at zero for each reply", async () => {
  const { host, calls, emit } = dataHost();
  const rig = await sessionRig({ host });
  const block = "x".repeat(CURSOR_CHANNEL_LIMITS.promptBytes);
  /** Exactly 64 MiB: text, a hidden event of 256 bytes and a tool input of 2 bytes. */
  const fill = async (step: number): Promise<void> => {
    for (let i = 0; i < 15; i++) await emit({ kind: "text_delta", text: block });
    await emit({ kind: "text_delta", text: block.slice(0, 4 * MIB - 256 - 2) });
    await emit({ kind: "hidden_usage", bytes: 1 });
    await emit(toolCall(step, step));
  };
  await rig.run();
  await fill(1);
  await emit({ kind: "run_end", outcome: "completed" });
  await rig.run();
  await fill(1);
  await rig.session.checkControls(["Read"]);
  await fill(2);
  assert.deepEqual([rig.failures, calls], [[], []]);
  await emit({ kind: "text_delta", text: "x" });
  assert.deepEqual([rig.failures, calls], [["run_limit_reached"], ["cancel"]]);
});

it("handles a host client that rejects an answer and a cancel", async () => {
  const { host, calls, emit } = dataHost();
  const rig = await sessionRig({ host });
  await rig.run();
  await emit(toolCall(1, 1));
  assert.equal(rig.held[0]?.answer(text("one")), true);
  await settle();
  rig.session.cancel();
  await emit({ kind: "run_end", outcome: "cancelled" });
  await rig.session.stop();
  assert.deepEqual([rig.failures, calls], [["run_failed"], ["cancel", "close"]]);
});

it("reads the events without a pause while a call is held", async () => {
  const { host, calls, emit } = dataHost();
  const rig = await sessionRig({ host });
  await rig.run();
  await emit(toolCall(1, 1));
  for (let i = 0; i < 3; i++) await emit({ kind: "text_delta", text: "x".repeat(3 * MIB) });
  assert.deepEqual(calls, []);
  assert.equal(rig.updates.length, 4);
});
