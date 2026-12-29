import assert from "node:assert/strict";
import { it } from "node:test";
import type { AcpBridgeCall } from "../../src/acp-bridge.js";
import { createAcpConversations, type AcpConversationDeps, type AcpConversationLimits,
  type AcpConversationPolicy, type AcpConversationReply, type AcpSession } from "../../src/acp-conversation.js";
import type { AcpToolUse } from "../../src/acp-history.js";
import { lostResults } from "../../src/devin-profile.js";
import { object, type ObjectValue } from "../../src/plain-object.js";
import { err, ok } from "../../src/result.js";
import { withChangedInput } from "../fixtures/changed-input.js";
import { CLIENT_TOOLS, FOUND_TOOLS, searchResult } from "../fixtures/tool-search.js";

const toolIdPrefix = "toolu_sample_";
const tool = { name: "Read", input_schema: { type: "object" } };
const user = (content: string | readonly object[]) => ({ role: "user", content });
const assistant = (content: string | readonly object[]) => ({ role: "assistant", content });
const result = (id: string, content: unknown = "answer") => ({ type: "tool_result", tool_use_id: id, content });
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const deferred = <T>() => {
  let resolve = (_value: T): void => {};
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};
const limits = { maxHeldCalls: 2, maxConversations: 2, maxLiveProcesses: 2, maxActivePrompts: 2,
  conversationIdleMs: 300, toolCallWindowMs: 10, startTimeoutMs: 500, requestTimeoutMs: 900,
  streamIdleTimeoutMs: 1_000, maxPromptBytes: 4096, maxRunOutputTokens: 1000 } satisfies AcpConversationLimits;
const profile: AcpConversationPolicy<never, "sample_error"> = {
  toolIdPrefix, conversationIdPrefix: "sample-", resolveModel: (model) => model,
  bridgeTool: (call) => typeof call?.name === "string" ? call.name : undefined,
  admitPermission: ({ tool, tools }) => tools?.has(tool) === true,
  finalStatus: ({ status }, open, held) => open < held && (status === "failed" || status === "cancelled"),
  usageScope: "prompt", maxTurnCalls: 8,
  countsAsReportedCall: (_name, free) => !free,
  finishedCalls: "prompt",
  lostResults: () => "refuse",
  reuseAfterCancel: true, repeat: "non_stream", restartKeepsLimits: false,
  classifyEnd: (end) => ok(end), keepStartFault: () => true,
};

type Deps = AcpConversationDeps<"sample_error">;
type Peer = ReturnType<typeof peer>;
const peer = (context: Parameters<Deps["start"]>[0], beforeStop: (() => Promise<void>) | undefined,
  beforeAnswer?: () => Promise<void>, checkOwnCalls?: () => boolean) => {
  const operations: string[] = [];
  const prompts: { text: string; timeout: number }[] = [];
  const sessionId = {};
  let requestId = 0;
  let pending = deferred<Awaited<ReturnType<AcpSession<"sample_error">["prompt"]>>>();
  const session: AcpSession<"sample_error"> = {
    bridgeName: "ssabcdefghijklmnop", checkControls: async phase => {
      if (phase === "answer") await beforeAnswer?.();
      return ok(undefined);
    },
    ...(checkOwnCalls === undefined ? {} : { checkOwnCalls }),
    prompt: (text, timeout) => { prompts.push({ text, timeout }); pending = deferred(); return pending.promise; },
    cancel: () => { operations.push("cancel"); return ok(undefined); }, revoke: () => { operations.push("revoke"); },
    stop: async () => { operations.push("stop"); await beforeStop?.(); },
  };
  const update = (id: string, name: string | undefined, status = "pending", kind = "tool_call") =>
    context.onUpdate({ sessionUpdate: kind, toolCallId: id, name, status });
  const answers: [number, string | undefined][] = [];
  let lastCall: AcpBridgeCall | undefined;
  const call = (name = tool.name) => {
    const turn = context.currentTurn();
    assert.ok(turn);
    const id = ++requestId;
    lastCall = { name, input: {}, session: sessionId, requestId: id, isOpen: () => true,
      answer: ({ content }) => { answers.push([id, content[0]?.text]); return true; } };
    return turn.hold(lastCall);
  };
  const lose = (expired = false) => { assert.ok(lastCall); context.currentTurn()?.lost(lastCall, expired); };
  return { session, context, operations, prompts, update, call, lose, answers,
    text: (text: string) => context.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }),
    usage: (outputTokens: number) => context.onUpdate({ sessionUpdate: "usage_update", inputTokens: 2, outputTokens }),
    end: (stopReason: Parameters<AcpConversationReply["end"]>[0]["stopReason"] = "end_turn") => pending.resolve(ok({ stopReason })),
  };
};
const rig = (policy: Partial<typeof profile> = {}, options: Partial<AcpConversationLimits> = {}, deps: Partial<Deps> = {}, lifecycle: {
  readonly beforeStart?: (index: number) => Promise<void> | undefined;
  readonly beforeStop?: (index: number) => Promise<void> | undefined;
  readonly beforeAnswer?: () => Promise<void>;
  readonly checkOwnCalls?: () => boolean;
} = {}) => {
  let time = 0;
  let ids = 0;
  const timers = new Map<() => void, number>();
  const peers: Peer[] = [];
  const reports: string[] = [];
  const sources: unknown[] = [];
  const skips: string[] = [];
  const usage: unknown[] = [];
  const yields: unknown[][] = [];
  const reportsYield = { reportHeldYield: (...details: unknown[]) => { yields.push(details); } };
  const manager = createAcpConversations({ ...limits, ...options }, {
    // Node discards the fractional part of a timer delay.
    now: () => time, schedule: (ms, call) => { timers.set(call, time + Math.trunc(ms)); return () => { timers.delete(call); }; },
    randomToolId: () => (++ids).toString(16).padStart(32, "0"),
    start: async (context) => {
      const index = peers.length;
      const started = peer(context, lifecycle.beforeStop === undefined ? undefined : async () => lifecycle.beforeStop?.(index),
        lifecycle.beforeAnswer, lifecycle.checkOwnCalls);
      peers.push(started);
      await lifecycle.beforeStart?.(index);
      return ok(started.session);
    },
    report: (error, stop) => { reports.push(error); sources.push(stop?.stopSource); }, reportSkip: source => { skips.push(source); },
    recordUsage: (sample) => { usage.push(sample); }, ...reportsYield, ...deps,
  }, { ...profile, ...policy });
  const getPeer = (index = 0) => { const started = peers[index]; assert.ok(started); return started; };
  const advance = (ms: number) => {
    const end = time + ms;
    for (let i = 0; i < 200; i++) {
      const due = [...timers].sort((a, b) => a[1] - b[1])[0];
      if (due === undefined || due[1] > end) { time = end; return; }
      const [fire, at] = due;
      time = at;
      timers.delete(fire);
      fire();
    }
    assert.fail("Too many timers expire at one time");
  };
  const submit = (messages: readonly object[], fields: ObjectValue = {}, model = "sample") => {
    const abort = new AbortController();
    const calls: AcpToolUse[] = [];
    const errors: [string, string | undefined][] = [];
    const ends: string[] = [];
    const text: string[] = [];
    const reply: AcpConversationReply<"sample_error"> = {
      signal: abort.signal, streamOpen: () => fields.stream === true && text.length > 0,
      text: (delta) => { text.push(delta); }, tools: (batch) => { calls.push(...batch); },
      end: ({ stopReason }) => { ends.push(stopReason); }, fail: (code, detail) => { errors.push([code, detail]); },
    };
    return { calls, errors, ends, text, abort,
      submitted: manager.submit(model, { model, max_tokens: 100, messages, tools: [tool], ...fields }, reply) };
  };
  return { submit, advance, getPeer, peers, reports, sources, skips, usage, yields };
};

const begin = async (h: ReturnType<typeof rig>, fields: ObjectValue = {}, text = "start") => {
  const history = [user(text)];
  const reply = h.submit(history, fields);
  assert.ok(reply.submitted.ok);
  await tick();
  return { history, reply, peer: h.getPeer(h.peers.length - 1) };
};
const hold = async (h: ReturnType<typeof rig>, start: Awaited<ReturnType<typeof begin>>, before?: (p: Peer) => void) => {
  before?.(start.peer);
  assert.ok(start.peer.call().ok);
  h.advance(10);
  await tick();
  const call = start.reply.calls[0];
  assert.ok(call);
  return { ...start, id: call.id, history: [...start.history, assistant([call])] };
};
const held = async (h: ReturnType<typeof rig>, before?: (p: Peer) => void) => hold(h, await begin(h), before);

const waitsForInput = {
  bridgeTool: (call) => call?.rawInput !== undefined ? profile.bridgeTool(call, "") : undefined,
  partialCalls: {
    // As for Devin, a name that differs from an earlier one makes the call invalid.
    merge: (call, prior) => ({ name: call.name != null && prior?.name != null && call.name !== prior.name ? null : call.name ?? prior?.name, rawInput: call.rawInput ?? prior?.rawInput }),
    awaitsInput: (call) => typeof call.name === "string" && call.rawInput === undefined,
  },
} satisfies Partial<typeof profile>;

/** As Devin: `Read` and `Other` go through the bridge. Each other name is a tool of the agent itself. */
const isClient = (parts: ObjectValue): boolean => parts.name === tool.name || parts.name === "Other";
const tolerantPolicy = {
  ...waitsForInput, finishedCalls: "conversation", finalStatus: () => false,
  bridgeTool: (call) => call !== undefined && isClient(call) ? waitsForInput.bridgeTool(call) : undefined,
  partialCalls: { ...waitsForInput.partialCalls, awaitsInput: (call) => isClient(call) && waitsForInput.partialCalls.awaitsInput(call) },
  classifyReport: (update, parts) => isClient(parts) ? "client" : update.status === "failed" ? "refused" : "agent",
  namesOwnTool: (parts) => parts.name != null && !isClient(parts),
} satisfies Partial<typeof profile>;
const failedReport = (p: Peer, id: string, name?: string) => p.update(id, name, "failed", "tool_call_update");
const answerHeld = async (h: ReturnType<typeof rig>, history: readonly object[], id: string) => {
  const reply = h.submit([...history, user([result(id)])]);
  assert.ok(reply.submitted.ok);
  await tick();
  return reply;
};

const reportCall = (p: Peer, toolCallId: string, name = tool.name) =>
  p.context.onUpdate({ sessionUpdate: "tool_call", toolCallId, name, rawInput: {} });
const nextTurn = async (h: ReturnType<typeof rig>, history: readonly object[], p: Peer) => {
  p.text("done"); p.end();
  await tick();
  const next = h.submit([...history, assistant("done"), user("next")]);
  assert.ok(next.submitted.ok);
  await tick();
  return next;
};

for (const name of [tool.name, "exec", undefined]) {
  it(`goes on after a first failed update at each point of a tool round: ${name ?? "no name"}`, async () => {
    const h = rig(tolerantPolicy);
    const { history, reply, peer: p } = await begin(h);
    failedReport(p, "first", name);
    reportCall(p, "one");
    for (let i = 0; i < 2; i++) assert.ok(p.call().ok);
    failedReport(p, "during-hold", name);
    h.advance(10);
    await tick();
    assert.equal(reply.calls.length, 2);
    failedReport(p, "while-held", name);
    const next = h.submit([...history, assistant(reply.calls), user(reply.calls.map(({ id }) => result(id)))]);
    assert.ok(next.submitted.ok);
    await tick();
    assert.equal(p.answers.length, 2);
    failedReport(p, "after-answer", name);
    p.text("done"); p.end();
    await tick();
    assert.deepEqual([reply.errors, next.errors, next.ends], [[], [], ["end_turn"]]);
    assert.deepEqual(h.skips, Array(4).fill("call_refused"));
  });
}

for (const [first, label, act, skips] of [
  ["exec", "a repeated failed update", p => failedReport(p, "refused", "exec"), ["call_refused"]],
  ["exec", "a failed update with no name", p => failedReport(p, "refused"), ["call_refused"]],
  [tool.name, "a client tool", p => reportCall(p, "refused"), ["call_form"]],
] as readonly (readonly [string, string, (p: Peer) => void, readonly string[]])[]) {
  it(`gives no permission for a refused call ID of ${first} that comes back with ${label}`, async () => {
    const h = rig(tolerantPolicy);
    const { history, peer: p } = await begin(h);
    failedReport(p, "refused", first);
    const next = await nextTurn(h, history, p);
    act(p);
    assert.equal(p.context.admitPermission(tool.name, "refused"), false);
    assert.deepEqual([next.errors, h.skips], [[], ["call_refused", ...skips]]);
  });
}

it("stops if the ID of a refused own tool comes back with a client tool", async () => {
  const h = rig(tolerantPolicy);
  const { history, peer: p } = await begin(h);
  failedReport(p, "refused", "exec");
  const next = await nextTurn(h, history, p);
  reportCall(p, "refused");
  assert.deepEqual([next.errors, h.sources], [[["builtin_tool_blocked", undefined]], ["call_form"]]);
});

for (const [label, act] of [
  ["a refusal", p => failedReport(p, "one")],
  ["its input", p => p.context.onUpdate({ sessionUpdate: "tool_call_update", toolCallId: "one", rawInput: {} })],
] as readonly (readonly [string, (p: Peer) => void])[]) {
  it(`counts a call that waits for its input one time, also after ${label}`, async () => {
    const h = rig({ ...tolerantPolicy, maxTurnCalls: 1 });
    const { reply, peer: p } = await begin(h);
    p.update("one", tool.name);
    act(p);
    assert.deepEqual(reply.errors, []);
    failedReport(p, "two");
    assert.deepEqual(reply.errors, [["too_many_tool_calls", undefined]]);
  });
}

it("keeps the name of a call after a refused permission with only its ID", async () => {
  const h = rig(tolerantPolicy);
  const { reply, peer: p } = await begin(h);
  p.update("one", tool.name);
  p.context.onPermissionRejected("one");
  p.update("one", undefined, "in_progress", "tool_call_update");
  assert.deepEqual([reply.errors, h.skips], [[], ["permission_refused", "call_form"]]);
});

for (const error of ["late_tool_call", "tool_results_mismatch"] as const) {
  it(`stops a strict provider and not a tolerant one if the bridge refuses a call with ${error}`, async () => {
    for (const [policy, reports, skips] of [[{}, [error], []], [tolerantPolicy, [], ["call_late"]]] as const) {
      const h = rig(policy);
      const { peer: p } = await begin(h);
      p.context.currentTurn()?.fail(error);
      assert.deepEqual([h.reports, h.skips], [reports, skips]);
    }
  });
}

for (const [source, error, act] of [
  ["text_form", "acp_protocol", p => p.context.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "image" } })],
  ["permission_refused", "builtin_tool_blocked", p => p.context.onPermissionRejected("call")],
] as readonly (readonly [string, string, (p: Peer) => void])[]) {
  it(`stops a strict provider and records ${source}`, async () => {
    const h = rig();
    const { reply, peer: p } = await begin(h);
    act(p);
    assert.deepEqual([reply.errors, h.sources, h.skips], [[[error, undefined]], [source], []]);
  });
}

for (const status of ["pending", "in_progress", "completed", undefined]) {
  it(`stops if an own tool of the agent gives ${status ?? "no"} status after it failed`, async () => {
    const h = rig(tolerantPolicy);
    const { reply, peer: p } = await begin(h);
    failedReport(p, "own", "exec");
    p.update("own", undefined, status, "tool_call_update");
    assert.deepEqual([reply.errors, h.sources], [[["builtin_tool_blocked", undefined]], ["call_form"]]);
  });
}

it("records a failed update after the client cancels", async () => {
  const h = rig({ ...tolerantPolicy, reuseAfterCancel: false });
  const { reply, peer: p } = await begin(h);
  reply.abort.abort();
  assert.deepEqual(p.operations, ["cancel"]);
  failedReport(p, "unstarted");
  assert.deepEqual([h.reports, h.skips], [[], ["call_refused"]]);
});

it("limits the refused calls of a message", async () => {
  const h = rig(tolerantPolicy);
  const { reply, peer: p } = await begin(h);
  for (let i = 0; i < profile.maxTurnCalls; i++) failedReport(p, `unstarted-${i}`);
  assert.deepEqual(reply.errors, []);
  failedReport(p, "unstarted-0");
  assert.deepEqual(reply.errors, []);
  failedReport(p, "over-limit");
  assert.deepEqual(reply.errors, [["too_many_tool_calls", undefined]]);
});

it("limits the refused permissions of a message", async () => {
  const h = rig(tolerantPolicy);
  const { reply, peer: p } = await begin(h);
  for (let i = 0; i < profile.maxTurnCalls; i++) p.context.onPermissionRejected(undefined);
  assert.deepEqual(reply.errors, []);
  p.context.onPermissionRejected(undefined);
  assert.deepEqual(reply.errors, [["too_many_tool_calls", undefined]]);
});

it("limits the kept IDs of refused calls and the reports about them", async () => {
  const h = rig({ ...tolerantPolicy, maxTurnCalls: 5_000 });
  const { reply, peer: p } = await begin(h);
  for (let i = 0; i < 4096; i++) failedReport(p, `unstarted-${i}`);
  assert.deepEqual([reply.errors, h.skips.length], [[], 256]);
  failedReport(p, "over-limit");
  assert.deepEqual(reply.errors, [["too_many_tool_calls", undefined]]);
});

const harmless = [
  ["call_id", p => p.context.onUpdate({ sessionUpdate: "tool_call", name: tool.name, rawInput: {} })],
  ["call_not_offered", p => reportCall(p, "call", "Other")],
  ["call_form", p => p.update("call", tool.name, "completed", "tool_call_update")],
  ["call_changed", p => { reportCall(p, "call"); reportCall(p, "call", "Other"); }],
  ["permission_refused", p => p.context.onPermissionRejected("call")],
  ["call_late", p => p.context.onPermissionRejected("call", "late_tool_call")],
  ["text_form", p => p.context.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "image" } })],
  ["line_form", p => p.context.onSkip?.("line_form")],
] as readonly (readonly [string, (p: Peer) => void])[];
for (const [source, act] of harmless) {
  it(`records ${source} and goes on`, async () => {
    const h = rig(tolerantPolicy, { requestTimeoutMs: 5_000, streamIdleTimeoutMs: 5_000 });
    const { reply, peer: p } = await begin(h);
    act(p);
    assert.deepEqual([reply.errors, h.skips, p.operations], [[], [source], []]);
    assert.ok(p.call().ok);
    h.advance(2_000);
    await tick();
    assert.deepEqual(reply.calls.map(({ name }) => name), [tool.name]);
  });
}

for (const [source, act] of [
  ["call_id", p => p.context.onUpdate({ sessionUpdate: "tool_call", name: "exec", rawInput: {} })],
  ["call_form", p => p.update("call", "exec")],
  ["call_form", p => p.update("call", undefined, "in_progress", "tool_call_update")],
  ["call_changed", p => { reportCall(p, "call"); reportCall(p, "call", "exec"); }],
  ["line_form", p => { p.context.onStop?.("line_form"); p.context.onFailure("acp_protocol"); }],
] as readonly (readonly [string, (p: Peer) => void])[]) {
  it(`stops at an own tool of the agent or a protocol fault and records ${source}`, async () => {
    const h = rig(tolerantPolicy);
    const { peer: p } = await begin(h);
    act(p);
    assert.deepEqual([h.sources, h.skips], [[source], []]);
  });
}

for (const [source, name, stops] of [["call_outside_turn", tool.name, false], ["call_outside_turn", "exec", true]] as const) {
  it(`${stops ? "stops at" : "ignores"} a report of ${name} between two prompts`, async () => {
    const h = rig(tolerantPolicy);
    const { reply, peer: p } = await begin(h);
    p.text("done"); p.end();
    await tick();
    assert.deepEqual(reply.ends, ["end_turn"]);
    reportCall(p, "between", name);
    assert.deepEqual([h.sources, h.skips], stops ? [[source], []] : [[], [source]]);
  });
}

for (const [name, stops] of [["Other", false], ["exec", true]] as const) {
  it(`${stops ? "stops at" : "ignores"} ${name} with the ID of a finished call`, async () => {
    const h = rig(tolerantPolicy);
    const { history, peer: p } = await begin(h);
    reportCall(p, "call");
    await nextTurn(h, history, p);
    reportCall(p, "call", name);
    assert.deepEqual([h.sources, h.skips], stops ? [["finished_call_changed"], []] : [[], ["finished_call_changed"]]);
  });
}

it("refuses a late HTTP call and keeps the held call", async () => {
  const h = rig(tolerantPolicy);
  const { history, id, peer: p } = await held(h);
  const turn = p.context.currentTurn();
  assert.deepEqual(p.call(), err("late_tool_call"));
  turn?.fail("late_tool_call");
  const reply = await answerHeld(h, history, id);
  assert.deepEqual([h.reports, h.skips, p.answers.length], [[], ["call_late"], 1]);
  assert.ok(p.call().ok);
  h.advance(10);
  await tick();
  assert.deepEqual(reply.calls.map(({ name }) => name), [tool.name]);
});

it("puts the tool guide before the first prompt of a process only", async () => {
  const h = rig({ ...tolerantPolicy, toolGuide: (bridge, tools) => `guide ${bridge} ${[...tools].join()}` });
  const { history, peer: p } = await begin(h);
  await nextTurn(h, history, p);
  const [first, second] = p.prompts;
  assert.ok(first?.text.startsWith(`guide ${p.session.bridgeName} ${tool.name}\n\n`));
  assert.equal(second?.text, "next");
});

it("refuses a prompt that is too large with the tool guide", async () => {
  const h = rig({ ...tolerantPolicy, toolGuide: () => "x".repeat(limits.maxPromptBytes) });
  const { reply } = await begin(h);
  assert.deepEqual(reply.errors, [["prompt_too_large", undefined]]);
});

it("TP-137: waits for the input of a named report", async () => {
  const h = rig(waitsForInput, { requestTimeoutMs: 5_000, streamIdleTimeoutMs: 5_000 });
  const { peer: p, reply } = await begin(h);
  p.update("one", tool.name);
  assert.ok(p.call().ok);
  h.advance(1_990);
  assert.deepEqual([reply.calls, reply.errors], [[], []]);
  p.context.onUpdate({ sessionUpdate: "tool_call_update", toolCallId: "one", rawInput: {}, status: "in_progress" });
  h.advance(10);
  await tick();
  assert.equal(reply.calls.length, 1);
  assert.deepEqual(reply.errors, []);
});

it("TP-137: stops the chat at the first report with no name", async () => {
  const h = rig(tolerantPolicy);
  const { peer: p, reply } = await begin(h);
  p.context.onUpdate({ sessionUpdate: "tool_call", toolCallId: "one", status: "pending" });
  assert.deepEqual(reply.errors, [["builtin_tool_blocked", undefined]]);
  assert.ok(p.operations.includes("stop"));
});

for (const status of ["in_progress", "completed", "failed", undefined] as const) {
  it(`TP-137: goes on after a named call with no input at ${status ?? "the deadline"}`, async () => {
    const h = rig(tolerantPolicy, { requestTimeoutMs: 5_000, streamIdleTimeoutMs: 5_000 });
    const { peer: p, reply } = await begin(h);
    p.update("one", tool.name);
    assert.ok(p.call().ok);
    h.advance(1_000);
    await tick();
    assert.deepEqual([reply.calls, h.skips], [[], []]);
    if (status !== undefined) p.update("one", undefined, status, "tool_call_update");
    h.advance(status === "completed" || status === "failed" ? 10 : 1_010);
    await tick();
    const skips = { completed: ["call_form"], failed: ["call_refused"], in_progress: ["call_input_timeout"] };
    assert.deepEqual([reply.calls.length, reply.errors, h.skips], [1, [], skips[status ?? "in_progress"]]);
  });
}

it("TP-137: accepts the input of a named call after the deadline", async () => {
  const h = rig(tolerantPolicy, { requestTimeoutMs: 9_000, streamIdleTimeoutMs: 9_000 });
  const { peer: p, reply } = await begin(h);
  p.update("one", tool.name);
  h.advance(5_000);
  p.context.onUpdate({ sessionUpdate: "tool_call_update", toolCallId: "one", rawInput: {} });
  assert.equal(p.context.admitPermission(tool.name, "one"), true);
  assert.ok(p.call().ok);
  h.advance(10);
  await tick();
  assert.deepEqual([reply.calls.length, reply.errors], [1, []]);
});

it("TP-137: blocks a report with a null name", async () => {
  const h = rig(waitsForInput);
  const { peer: p, reply } = await begin(h);
  p.context.onUpdate({ sessionUpdate: "tool_call", toolCallId: "one", name: null });
  assert.deepEqual(reply.errors, [["builtin_tool_blocked", undefined]]);
});

it("TP-137: charges the report limit for a named call with no input", async () => {
  const h = rig({ ...waitsForInput, maxTurnCalls: 1 });
  const { peer: p, reply } = await begin(h);
  p.update("one", tool.name);
  p.update("two", tool.name);
  assert.deepEqual(reply.errors, [["too_many_tool_calls", undefined]]);
});

for (const exit of ["cancel", "end", "failure"] as const) {
  it(`TP-137: clears the report wait on ${exit}`, async () => {
    const h = rig(waitsForInput, { conversationIdleMs: 5_000 });
    const { peer: p, reply } = await begin(h);
    p.update("one", tool.name);
    if (exit === "failure") p.context.onFailure("process_exited");
    else if (exit === "cancel") reply.abort.abort();
    else { p.end(); await tick(); }
    if (exit === "end") assert.deepEqual([reply.errors, reply.ends], [[], ["end_turn"]]);
    h.advance(2_000);
    assert.deepEqual(h.reports, exit === "failure" ? ["process_exited"] : []);
    assert.deepEqual(h.skips, exit === "failure" ? [] : ["call_input_missing"]);
  });
}

for (const [label, update, blocked] of [
  ["no status", {}, false], ["failed status", { status: "failed" }, false], ["cancelled status", { status: "cancelled" }, false],
  ["start status", { status: "in_progress" }, false], ["completed status", { status: "completed" }, false],
  ["the same name", { name: tool.name, status: "completed" }, false], ["a tool that is not offered", { name: "Other" }, true],
  ["an own tool of the agent", { name: "exec" }, true],
] as const) {
  it(`a cancel before input arrives records ${blocked ? "a blocked tool" : "a cancel"} after an update with ${label}`, async () => {
    const h = rig({ ...tolerantPolicy, reuseAfterCancel: false });
    const { peer: p, reply } = await begin(h);
    p.update("one", tool.name);
    reply.abort.abort();
    p.context.onUpdate({ sessionUpdate: "tool_call_update", toolCallId: "one", ...update });
    assert.equal(p.operations.includes("stop"), blocked);
    p.end("cancelled");
    await tick();
    assert.deepEqual(h.reports, blocked ? ["builtin_tool_blocked"] : []);
    assert.deepEqual(h.usage.map(sample => object(sample)?.outcome), [blocked ? "error" : "cancelled"]);
    assert.ok(p.operations.includes("stop"));
  });
}

it("TP-165: cannot answer a held call that expires during a control check", async () => {
  const check = deferred<void>();
  const h = rig({}, {}, {}, { beforeAnswer: () => check.promise });
  const round = await held(h);
  const reply = h.submit([...round.history, user([result(round.id)])]);
  assert.ok(reply.submitted.ok);
  round.peer.lose();
  check.resolve();
  await tick();
  assert.deepEqual(reply.errors, [["result_not_used", undefined]]);
  assert.deepEqual(round.peer.answers, []);
});

it("restarts the idle timer on a hidden thought", async () => {
  const h = rig({}, { streamIdleTimeoutMs: 50 });
  const { peer: p, reply } = await begin(h);
  h.advance(49);
  p.context.onUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "private" } });
  h.advance(49);
  assert.deepEqual([reply.text, reply.errors], [[], []]);
  h.advance(1);
  assert.deepEqual(reply.errors, [["stream_idle", undefined]]);
});

it("matches reversed parallel results by ID and continues a second round on one prompt", async () => {
  const h = rig();
  const { history, reply, peer: p } = await begin(h);
  assert.ok(p.call().ok);
  assert.ok(p.call().ok);
  h.advance(10);
  await tick();
  const [first, second] = reply.calls;
  assert.ok(first && second);
  assert.match(first.id, /^toolu_sample_[0-9a-f]{32}$/u);
  const next = [...history, assistant(reply.calls), user([result(second.id, "two"), result(first.id, "one")])];
  const resumed = h.submit(next);
  assert.ok(resumed.submitted.ok);
  await tick();
  assert.deepEqual(p.answers, [[1, "one"], [2, "two"]]);
  assert.ok(p.call().ok);
  h.advance(10);
  await tick();
  const [third] = resumed.calls;
  assert.ok(third);
  const last = h.submit([...next, assistant(resumed.calls), user([result(third.id, "three")])]);
  assert.ok(last.submitted.ok);
  await tick();
  p.end();
  await tick();
  assert.deepEqual(p.answers, [[1, "one"], [2, "two"], [3, "three"]]);
  assert.deepEqual(last.ends, ["end_turn"]);
  assert.equal(h.peers.length, 1);
  assert.equal(p.prompts.length, 1);
});

it("continues a held chat when an earlier or waiting tool call has a changed input", async () => {
  const h = rig();
  const { history, id, peer: p } = await held(h);
  const next = withChangedInput([...history, user([result(id, "one")])]);
  const resumed = h.submit(next);
  assert.deepEqual(resumed.submitted, ok(undefined));
  await tick();
  assert.ok(p.call().ok);
  h.advance(10);
  await tick();
  const [second] = resumed.calls;
  assert.ok(second);
  const last = h.submit(withChangedInput([...next, assistant([second]), user([result(second.id, "two")])]));
  assert.deepEqual(last.submitted, ok(undefined));
  await tick();
  assert.deepEqual(p.answers, [[1, "one"], [2, "two"]]);
  assert.equal(h.peers.length, 1);
});

it("reuses an idle chat when an earlier tool call has a changed input", async () => {
  const h = rig();
  const { history, id, peer: p } = await held(h);
  const next = [...history, user([result(id)])];
  assert.ok(h.submit(next).submitted.ok);
  await tick();
  p.text("done");
  p.end();
  await tick();
  assert.deepEqual(h.submit(withChangedInput([...next, assistant("done"), user("again")])).submitted, ok(undefined));
  await tick();
  assert.equal(h.peers.length, 1);
  assert.equal(p.prompts[1]?.text, "again");
});

for (const difference of ["an unknown call ID", "an unknown call ID in history only", "the call ID of another chat",
  "another tool name", "other earlier text", "another earlier result"] as const) {
  it(`does not continue a held chat for a changed tool input with ${difference}`, async () => {
    const h = rig();
    const first = await held(h);
    const next = [...first.history, user([result(first.id)])];
    const resumed = h.submit(next);
    await tick();
    assert.ok(first.peer.call().ok);
    h.advance(10);
    await tick();
    const [call] = resumed.calls;
    assert.ok(call);
    const other = await begin(h, {}, "other chat");
    assert.ok(other.peer.call().ok);
    h.advance(10);
    await tick();
    const [foreign] = other.reply.calls;
    assert.ok(foreign);
    let earlier: readonly object[] = next;
    let waiting = call;
    let answered = call.id;
    switch (difference) {
      case "an unknown call ID": waiting = { ...call, id: `${toolIdPrefix}unknown` }; answered = waiting.id; break;
      case "an unknown call ID in history only": waiting = { ...call, id: `${toolIdPrefix}unknown` }; break;
      case "the call ID of another chat": waiting = foreign; answered = foreign.id; break;
      case "another tool name": waiting = { ...call, name: "Other" }; break;
      case "other earlier text": earlier = [user("edited"), ...next.slice(1)]; break;
      case "another earlier result": earlier = [...first.history, user([result(first.id, "edited")])]; break;
    }
    const refused = h.submit(withChangedInput([...earlier, assistant([waiting]), user([result(answered)])]));
    assert.deepEqual(refused.submitted, err("result_not_used"));
    assert.deepEqual([first.peer.answers, other.peer.answers], [[[1, "answer"]], []]);
    assert.equal(h.peers.length, 2);
  });
}

it("refuses a second HTTP call over the turn call limit", async () => {
  const h = rig({ maxTurnCalls: 1 });
  const { peer: p } = await begin(h);
  assert.ok(p.call().ok);
  assert.deepEqual(p.call(), err("too_many_tool_calls"));
});

it("keeps free list calls out of the window and caps them separately", async () => {
  const h = rig({ freeCalls: { identify: ({ name }) => name === "list" ? name : undefined, max: 2 }, maxTurnCalls: 1 });
  const { peer: p, reply } = await held(h, (p) => {
    p.update("read", tool.name);
    p.update("list-1", "list");
    p.update("list-2", "list");
  });
  assert.equal(reply.calls.length, 1);
  p.update("list-3", "list");
  assert.deepEqual(h.reports, ["too_many_tool_calls"]);
});

it("charges a list report with late input only to the free call limit", async () => {
  const h = rig({ ...waitsForInput, maxTurnCalls: 1,
    freeCalls: { identify: ({ name, rawInput }) => name === "list" && rawInput !== undefined ? name : undefined, max: 1 } });
  const { peer: p, reply } = await begin(h);
  p.update("first", "list");
  p.context.onUpdate({ sessionUpdate: "tool_call_update", toolCallId: "first", rawInput: {}, status: "completed" });
  p.context.onUpdate({ sessionUpdate: "tool_call", toolCallId: "second", name: tool.name, rawInput: {} });
  assert.deepEqual(reply.errors, []);
  p.context.onUpdate({ sessionUpdate: "tool_call", toolCallId: "third", name: "list", rawInput: {} });
  assert.deepEqual(reply.errors, [["too_many_tool_calls", undefined]]);
});

it("refuses a list call not offered or defined as free", async () => {
  const h = rig();
  const { peer: p, reply } = await begin(h);
  p.update("list-1", "list");
  assert.deepEqual(reply.errors, [["builtin_tool_blocked", undefined]]);
});

for (const count of [true, false]) {
  it(`waits for another report only when the profile counts it: ${count}`, async () => {
    const h = rig({ countsAsReportedCall: () => count });
    const { peer: p, reply } = await begin(h);
    p.update("first", tool.name);
    p.update("second", tool.name);
    assert.ok(p.call().ok);
    h.advance(10);
    await tick();
    assert.equal(reply.calls.length, count ? 0 : 1);
  });
}

for (const stop of [true, false]) {
  it(`uses the profile to decide whether a failed report ends a held call: ${stop}`, async () => {
    const h = rig({ finalStatus: (_update, open, held) => stop && open < held });
    const { peer: p } = await held(h, (p) => p.update("read", tool.name));
    p.update("read", undefined, "failed", "tool_call_update");
    assert.deepEqual(h.reports, stop ? ["result_not_used"] : []);
  });
}

for (const scope of ["prompt", "record_only"] as const) {
  it(`handles a large cumulative count in usage mode ${scope}`, async () => {
    const h = rig({ usageScope: scope });
    const { peer: p, reply } = await begin(h);
    p.usage(1001);
    p.text("one more word");
    p.end();
    await tick();
    assert.deepEqual(reply.ends, [scope === "prompt" ? "max_tokens" : "end_turn"]);
    assert.deepEqual(h.usage, [{ model: "sample", source: "acp", inputTokens: 2, outputTokens: 1001,
      outcome: scope === "prompt" ? "max_tokens" : "end_turn" }]);
  });
}

for (const finishedCalls of ["prompt", "conversation"] as const) {
  it(`sets the lifetime of completed call IDs to ${finishedCalls}`, async () => {
    const h = rig({ finishedCalls });
    const { history, peer: p } = await begin(h);
    p.update("read", tool.name, "completed");
    p.text("first reply");
    p.end();
    await tick();
    const next = h.submit([...history, assistant("first reply"), user("next")]);
    assert.ok(next.submitted.ok);
    await tick();
    assert.equal(p.context.admitPermission(tool.name, "fresh"), true);
    assert.equal(p.context.admitPermission(tool.name, "read"), finishedCalls === "prompt");
    p.update("read", undefined, "completed", "tool_call_update");
    assert.deepEqual(next.errors, finishedCalls === "prompt" ? [["builtin_tool_blocked", undefined]] : []);
  });
}

it("accepts only verified names after the window if the profile allows held tools", async () => {
  const h = rig({ admitPermission: ({ tool, tools, held }) => tools?.has(tool) === true || held.some(({ name }) => name === tool) });
  const { peer: p } = await held(h);
  assert.equal(p.context.admitPermission(tool.name, "same"), true);
  assert.equal(p.context.admitPermission("other", "other"), false);
});

it("does not admit a held tool outside the open window by default", async () => {
  const h = rig();
  const { peer: p } = await held(h);
  assert.equal(p.context.admitPermission(tool.name, "same"), false);
});

for (const reuseAfterCancel of [true, false]) {
  it(`reuses a clean cancel only when enabled: ${reuseAfterCancel}`, async () => {
    const h = rig({ reuseAfterCancel });
    const { peer: p, reply, history } = await begin(h);
    reply.abort.abort();
    assert.deepEqual(p.operations, ["cancel"]);
    p.end("cancelled");
    await tick();
    assert.ok(h.submit([...history, user("next")]).submitted.ok);
    await tick();
    assert.equal(h.peers.length, reuseAfterCancel ? 1 : 2);
  });
}

for (const classify of [true, false]) {
  it(`classifies an empty end as configured: ${classify}`, async () => {
    const h = rig(classify ? { classifyEnd: (end, { textBytes, calls }) =>
      textBytes === 0 && calls === 0 ? err("sample_error") : ok(end) } : {});
    const { peer: p, reply } = await begin(h);
    p.end();
    await tick();
    assert.deepEqual(reply.errors, classify ? [["sample_error", undefined]] : []);
    assert.deepEqual(reply.ends, classify ? [] : ["end_turn"]);
  });
}

for (const keep of [true, false]) {
  it(`keeps start failure detail only when the profile keeps the fault: ${keep}`, async () => {
    const h = rig({ keepStartFault: () => keep }, {}, { start: async (context) => {
      context.onFailure("sample_error", "fixed detail");
      return err("sample_error");
    } });
    const first = h.submit([user("first")]);
    await tick();
    assert.deepEqual(first.errors, [["sample_error", "fixed detail"]]);
    const next = h.submit([user("next")]);
    assert.deepEqual(next.submitted, keep ? { ...err("sample_error"), detail: "fixed detail" } : ok(undefined));
  });
}

for (const repeat of ["non_stream", "any"] as const) {
  it(`keeps the first stream failure according to repeat mode ${repeat}`, async () => {
    const h = rig({ repeat });
    const body = [user("same")];
    const { peer: p } = await begin(h, { stream: true }, "same");
    p.text("open");
    p.context.onFailure("sample_error", "fixed detail");
    await tick();
    const failure = { ...err("sample_error"), detail: "fixed detail", repeat: true };
    assert.deepEqual(h.submit(body).submitted, failure);
    const stream = h.submit(body, { stream: true });
    assert.deepEqual(stream.submitted, repeat === "any" ? failure : ok(undefined));
    await tick();
    assert.equal(h.peers.length, repeat === "any" ? 1 : 2);
  });
}

it("bounds the failure store and expires it at sixty seconds", async () => {
  const h = rig();
  for (const text of ["one", "two", "three"]) {
    const { peer: p } = await begin(h, { stream: true }, text);
    p.text("open");
    p.context.onFailure("sample_error");
    await tick();
  }
  assert.equal(h.submit([user("two")]).submitted.ok, false);
  assert.equal(h.submit([user("one")]).submitted.ok, true);
  await tick();
  h.advance(60_000);
  await tick();
  assert.equal(h.submit([user("three")]).submitted.ok, true);
});

for (const allow of [true, false]) {
  it(`applies the lost-result policy before a start: ${allow}`, async () => {
    const h = rig({ lostResults: ({ lostIds }) => allow && lostIds.length === 1 ? "restart" : "refuse" });
    const lost = [user([result(`${toolIdPrefix}lost`), { type: "text", text: "new" }])];
    assert.deepEqual(h.submit(lost).submitted, allow ? ok(undefined) : err("result_not_used"));
    await tick();
    assert.equal(h.peers.length, allow ? 1 : 0);
  });
}

it("restarts a stopped chat with full history only if the late result adds new user text", async () => {
  const h = rig({ lostResults });
  const round = await held(h);
  round.peer.lose();
  await tick();
  assert.deepEqual(h.submit([...round.history, user([result(round.id)])]).submitted, err("result_not_used"));
  const next = h.submit([...round.history, user([result(round.id), { type: "text", text: "new" }])]);
  assert.deepEqual(next.submitted, ok(undefined));
  await tick();
  const prompt = h.getPeer(1).prompts[0]?.text ?? "";
  assert.match(prompt, /"role":"user","type":"text","text":"start"/u);
  assert.match(prompt, /"type":"tool_use".*"name":"Read"/u);
  assert.match(prompt, /"type":"tool_result".*"answer"/u);
  assert.match(prompt, /"role":"user","type":"text","text":"new"/u);
});

const yieldPolicy = { yieldHeldAfterMs: 120, restartKeepsLimits: true, lostResults };
const limited = { maxConversations: 4, maxActivePrompts: 1, maxLiveProcesses: 1 };
const returned = (round: Awaited<ReturnType<typeof held>>, ...extra: object[]) =>
  [...round.history, user([result(round.id), ...extra])];

it("stops the oldest wait, not the process that started first", async () => {
  const h = rig(yieldPolicy, { maxConversations: 4 });
  const first = await begin(h, {}, "starts first");
  const oldest = await hold(h, await begin(h, {}, "waits first"));
  await hold(h, first);
  h.advance(120);
  assert.deepEqual(h.submit([user("next")]).submitted, ok(undefined));
  assert.deepEqual(oldest.peer.operations, ["stop"]);
  assert.deepEqual(first.peer.operations, []);
  assert.deepEqual(h.yields, [[]]);
  assert.deepEqual(h.reports, []);
  assert.deepEqual(h.usage.map(object).map(sample => sample?.outcome), ["cancelled"]);
});

for (const [label, policy, time, cap, expected] of [
  ["below the process wait limit", yieldPolicy, 119, limited, "process_cap"],
  ["below the active wait limit", yieldPolicy, 119, { ...limited, maxLiveProcesses: 2 }, "busy"],
  ["without the policy", {}, 120, limited, "process_cap"],
] as const) {
  it(`keeps the held chat ${label}`, async () => {
    const h = rig(policy, cap);
    const round = await held(h);
    h.advance(time);
    assert.deepEqual(h.submit([user("next")]).submitted, err(expected));
    assert.deepEqual(round.peer.operations, []);
  });
}

it("gives up an idle process before an eligible held process", async () => {
  const h = rig(yieldPolicy, { maxConversations: 4 });
  const round = await held(h);
  const idle = await begin(h, {}, "idle");
  idle.peer.text("done");
  idle.peer.end();
  await tick();
  h.advance(120);
  assert.deepEqual(h.submit([user("next")]).submitted, ok(undefined));
  assert.deepEqual(idle.peer.operations, ["stop"]);
  assert.deepEqual(round.peer.operations, []);
  assert.deepEqual(h.yields, []);
});

it("shares one process place until the yielded process stops", async () => {
  const cleanup = deferred<void>();
  const h = rig(yieldPolicy, limited, {}, { beforeStop: i => i === 0 ? cleanup.promise : undefined });
  const round = await held(h);
  h.advance(120);
  const next = h.submit([user("next")]);
  assert.deepEqual(next.submitted, ok(undefined));
  await tick();
  assert.equal(h.peers.length, 1);
  assert.deepEqual(h.submit([user("third")]).submitted, err("process_cap"));
  assert.deepEqual(round.peer.operations, ["stop"]);
  cleanup.resolve();
  await tick();
  assert.equal(h.peers.length, 2);
  assert.equal(h.getPeer(1).prompts.length, 1);
});

it("restarts a returned result while the yielded process closes and keeps its call and time limits", async () => {
  const cleanup = deferred<void>();
  const h = rig({ ...yieldPolicy, maxTurnCalls: 1 }, { ...limited, maxLiveProcesses: 3 }, {},
    { beforeStop: i => i === 1 ? cleanup.promise : undefined });
  const idle = await begin(h, {}, "idle");
  idle.peer.text("done");
  idle.peer.end();
  await tick();
  const round = await held(h);
  h.advance(120);
  const resume = h.submit([...idle.history, assistant("done"), user("again")]);
  assert.deepEqual(resume.submitted, ok(undefined));
  assert.deepEqual(round.peer.operations, ["stop"]);
  await tick();
  idle.peer.text("done again");
  idle.peer.end();
  await tick();
  const next = h.submit(returned(round));
  assert.deepEqual(next.submitted, ok(undefined));
  await tick();
  cleanup.resolve();
  const p = h.getPeer(2);
  assert.equal(p.prompts[0]?.timeout, 770);
  assert.match(p.prompts[0]?.text ?? "", /"role":"user","type":"text","text":"start"/u);
  assert.match(p.prompts[0]?.text ?? "", /"type":"tool_use".*"name":"Read"/u);
  assert.match(p.prompts[0]?.text ?? "", /"type":"tool_result".*"answer"/u);
  assert.deepEqual(p.call(), err("too_many_tool_calls"));
  assert.deepEqual(h.submit(returned(round)).submitted, err("result_not_used"));
});

it("refuses mixed and unknown results without loss of the valid return", async () => {
  const h = rig(yieldPolicy, limited);
  const round = await held(h);
  h.advance(120);
  assert.deepEqual(h.submit([user("next")]).submitted, ok(undefined));
  await tick();
  const unknown = `${toolIdPrefix}unknown`;
  assert.deepEqual(h.submit(returned(round, result(unknown))).submitted, err("result_not_used"));
  assert.deepEqual(h.submit(returned(round, result("other_tool_id"))).submitted, err("result_not_used"));
  assert.deepEqual(h.submit([...round.history, user([result(unknown)])]).submitted, err("result_not_used"));
  assert.deepEqual(h.submit(returned(round, result(round.id))).submitted, err("result_not_used"));
  const next = h.getPeer(1);
  next.text("done");
  next.end();
  await tick();
  assert.deepEqual(h.submit(returned(round)).submitted, ok(undefined));
});

it("stops no held chat for a bad request or a large prompt", async () => {
  const h = rig(yieldPolicy, { ...limited, maxPromptBytes: 200 });
  const round = await held(h);
  h.advance(120);
  assert.deepEqual(h.submit([]).submitted, err("invalid_request"));
  assert.deepEqual(h.submit([user("x".repeat(200))]).submitted, err("prompt_too_large"));
  assert.deepEqual(round.peer.operations, []);
});

it("stops no held chat for a kept start fault", async () => {
  const start = deferred<void>();
  const h = rig(yieldPolicy, { maxConversations: 4 }, {}, { beforeStart: i => i === 1 ? start.promise : undefined });
  const round = await held(h);
  const fault = await begin(h, {}, "start fault");
  fault.peer.context.onFailure("sample_error");
  h.advance(120);
  assert.deepEqual(h.submit([user("next")]).submitted, err("sample_error"));
  assert.deepEqual(round.peer.operations, []);
  start.resolve();
  await tick();
});

it("stops a held chat at the active cap even if a new process can start", async () => {
  const h = rig(yieldPolicy, { ...limited, maxLiveProcesses: 2 });
  const round = await held(h);
  h.advance(120);
  assert.deepEqual(h.submit([user("next")]).submitted, ok(undefined));
  assert.deepEqual(round.peer.operations, ["stop"]);
  await tick();
  assert.equal(h.getPeer(1).prompts.length, 1);
});

it("counts the first prompt guide before it stops a held chat", async () => {
  const h = rig({ ...yieldPolicy, toolGuide: () => "x".repeat(200) }, { ...limited, maxPromptBytes: 512 });
  const round = await held(h);
  h.advance(120);
  assert.deepEqual(h.submit([user("x".repeat(300))]).submitted, err("prompt_too_large"));
  assert.deepEqual(round.peer.operations, []);
});

const dropPolicy = { ...yieldPolicy, resumeDroppedCalls: true };
const messageLimit = { requestTimeoutMs: 500, holdTimeoutMs: 10_000 };
for (const [label, giveUpPlace] of [
  ["the agent dropped its call", async (_h: ReturnType<typeof rig>, round: Awaited<ReturnType<typeof held>>) => { round.peer.lose(); }],
  ["it gave its place", async (h: ReturnType<typeof rig>) => { h.advance(120); assert.ok(h.submit([user("next")]).submitted.ok); }],
] as const) {
  it(`starts a new message after the message limit of a chat, if ${label}`, async () => {
    const h = rig(dropPolicy, { ...messageLimit, maxLiveProcesses: 1, maxConversations: 4 });
    const round = await held(h);
    await giveUpPlace(h, round);
    await tick();
    h.advance(500);
    await tick();
    assert.deepEqual(h.submit(returned(round)).submitted, err("turn_timeout"));
    assert.deepEqual(h.submit(returned(round, { type: "text", text: "go on" })).submitted, ok(undefined));
  });
}

for (const [label, end] of [
  ["ends its prompt", (p: Peer) => { p.end(); }],
  ["exits", (p: Peer) => { p.context.onFailure("process_exited"); }],
] as const) {
  it(`gives a late result to a new chat, if the agent ${label} while a call waits`, async () => {
    const h = rig(dropPolicy, { holdTimeoutMs: 10_000 });
    const round = await held(h);
    end(round.peer);
    await tick();
    assert.deepEqual(h.submit(returned(round)).submitted, ok(undefined));
    await tick();
    assert.equal((h.getPeer(1).prompts[0]?.text ?? "").split('"answer"').length - 1, 1);
  });
}

for (const [label, giveUp] of [
  ["dropped its call", (_h, p) => { p.lose(); }],
  ["exited", (_h, p) => { p.context.onFailure("process_exited"); }],
  ["gave its place", (h) => { h.advance(120); assert.ok(h.submit([user("next")]).submitted.ok); }],
] as const satisfies readonly (readonly [string, (h: ReturnType<typeof rig>, p: Peer) => void])[]) {
  it(`refuses a late result if a tool of the agent possibly ran before the agent ${label}`, async () => {
    const h = rig(dropPolicy, { ...limited, holdTimeoutMs: 10_000 }, {}, { checkOwnCalls: () => false });
    const round = await held(h);
    giveUp(h, round.peer);
    await tick();
    const started = h.peers.length;
    assert.deepEqual([h.reports, h.sources], [["builtin_tool_blocked"], ["controls_check"]]);
    assert.deepEqual(h.submit(returned(round)).submitted, err("result_not_used"));
    assert.equal(h.peers.length, started);
  });
}

for (const reason of ["refusal", "max_tokens", "max_turn_requests", "cancelled"] as const) {
  it(`refuses a late result if the prompt ended with ${reason} while a call waits`, async () => {
    const h = rig(dropPolicy, { holdTimeoutMs: 10_000 });
    const round = await held(h);
    round.peer.end(reason);
    await tick();
    assert.deepEqual(h.reports, ["result_not_used"]);
    assert.deepEqual(h.submit(returned(round)).submitted, err("result_not_used"));
    assert.equal(h.peers.length, 1);
  });
}

it("never resumes a chat that stopped for a different fault while a call waits", async () => {
  const h = rig(dropPolicy, { holdTimeoutMs: 10_000 });
  const round = await held(h);
  round.peer.context.onFailure("acp_protocol");
  await tick();
  assert.notDeepEqual(h.submit(returned(round)).submitted, ok(undefined));
  assert.equal(h.peers.length, 1);
});

it("does not stop a held chat at the conversation cap", async () => {
  const h = rig(yieldPolicy, { ...limited, maxConversations: 1 });
  const round = await held(h);
  h.advance(120);
  assert.deepEqual(h.submit([user("next")]).submitted, err("conversation_cap"));
  assert.deepEqual(round.peer.operations, []);
});

for (const [name, policy, expired, wanted] of [
  ["expired, with an error for it", { expiredHoldError: "sample_error" }, true, "sample_error"],
  ["expired, with no error for it", {}, true, "result_not_used"],
  ["closed, with an error for an expired call", { expiredHoldError: "sample_error" }, false, "result_not_used"],
] as const) {
  it(`gives the reason for a late result: ${name}`, async () => {
    const h = rig(policy);
    const { reply, peer: p } = await begin(h);
    assert.ok(p.call().ok);
    assert.ok(p.call().ok);
    h.advance(10);
    await tick();
    assert.equal(reply.calls.length, 2);
    p.lose(expired);
    await tick();
    assert.deepEqual(h.reports, [wanted]);
    for (const { id } of reply.calls) assert.deepEqual(h.submit([user([result(id)])]).submitted, err(wanted));
  });
}

it("gives the reason for a call that expires during a control check, also for a second try", async () => {
  const check = deferred<void>();
  const h = rig({ expiredHoldError: "sample_error" }, {}, {}, { beforeAnswer: () => check.promise });
  const round = await held(h);
  const messages = [...round.history, user([result(round.id)])];
  const reply = h.submit(messages);
  assert.ok(reply.submitted.ok);
  round.peer.lose(true);
  check.resolve();
  await tick();
  assert.deepEqual(reply.errors, [["sample_error", undefined]]);
  assert.deepEqual(round.peer.answers, []);
  assert.deepEqual(h.submit([user([result(round.id)])]).submitted, err("sample_error"));
});

it("gives no expiry reason for a request that also has a live call of a different conversation", async () => {
  const h = rig({ expiredHoldError: "sample_error" });
  const old = await held(h);
  old.peer.lose(true);
  await tick();
  const live = await held(h);
  assert.deepEqual(h.submit([user([result(old.id), result(live.id)])]).submitted, err("result_not_used"));
});

it("gives no expiry reason for a request that also has a held call of the same conversation", async () => {
  const h = rig({ expiredHoldError: "sample_error" });
  const old = await held(h);
  old.peer.lose(true);
  await tick();
  const live = await held(h);
  assert.deepEqual(h.submit([...live.history, user([result(old.id), result(live.id)])]).submitted, err("result_not_used"));
});

it("keeps the late call error for a rejected permission", async () => {
  const h = rig();
  const { peer: p, reply } = await begin(h);
  p.context.onPermissionRejected("late", "late_tool_call");
  assert.deepEqual(reply.errors, [["late_tool_call", undefined]]);
  assert.deepEqual(p.operations, ["cancel", "stop"]);
});

for (const wait of [true, false]) {
  it(`keeps the refusal stop order with wait enabled: ${wait}`, async () => {
    const gate = deferred<void>();
    const h = rig({}, {}, wait ? { awaitRefusal: () => gate.promise } : {});
    const { peer: p } = await begin(h);
    p.update("bad", "unknown");
    assert.deepEqual(p.operations, wait ? ["revoke"] : ["cancel", "stop"]);
    gate.resolve();
    await tick();
    assert.deepEqual(p.operations, wait ? ["revoke", "stop"] : ["cancel", "stop"]);
  });
}

it("retains at most 4096 completed call IDs", async () => {
  const h = rig({ finishedCalls: "conversation", maxTurnCalls: 4_097 });
  const { history, peer: p } = await begin(h);
  for (let i = 0; i < 4_097; i++) p.update(`call-${i}`, tool.name, "completed");
  p.text("first reply");
  p.end();
  await tick();
  const next = h.submit([...history, assistant("first reply"), user("next")]);
  assert.ok(next.submitted.ok);
  await tick();
  p.update("call-1", undefined, "completed", "tool_call_update");
  assert.deepEqual(next.errors, []);
  p.update("call-0", undefined, "completed", "tool_call_update");
  assert.deepEqual(next.errors, [["builtin_tool_blocked", undefined]]);
});

it("uses a repeat record before it checks the now-lost result", async () => {
  const h = rig();
  const { id, history, peer: p } = await held(h);
  const messages = [...history, user([result(id)])];
  const reply = h.submit(messages, { stream: true });
  assert.ok(reply.submitted.ok);
  await tick();
  p.text("open");
  p.context.onFailure("sample_error");
  await tick();
  assert.deepEqual(h.submit(messages).submitted, { ...err("sample_error"), repeat: true });
});

const search = async (h: ReturnType<typeof rig>, before?: (p: Peer) => void) => {
  const first = await begin(h, { tools: CLIENT_TOOLS });
  before?.(first.peer);
  assert.ok(first.peer.call("ToolSearch").ok);
  h.advance(10);
  await tick();
  const call = first.reply.calls[0];
  assert.ok(call);
  const history = [...first.history, assistant([...first.reply.text.map((text) => ({ type: "text", text })), call]),
    user([searchResult(call.id, "WebFetch")])];
  return { ...first, replace: () => h.submit(history, { tools: FOUND_TOOLS }) };
};

it("keeps earlier output out of the replacement prompt outcome and usage estimate", async () => {
  const h = rig({ restartKeepsLimits: true, classifyEnd: (end, { textBytes, calls }) =>
    textBytes === 0 && calls === 0 ? err("sample_error") : ok(end) });
  const { replace } = await search(h, p => p.text("abcdefgh"));
  const next = replace();
  assert.ok(next.submitted.ok);
  await tick();
  h.getPeer(1).end();
  await tick();
  assert.partialDeepStrictEqual(h.usage, [{ outputTokens: 2 }, { outputTokens: 0, outcome: "error" }]);
  assert.deepEqual(next.errors, [["sample_error", undefined]]);
});

it("starts no replacement after a tool search if a tool of the agent possibly ran", async () => {
  const h = rig({}, {}, {}, { checkOwnCalls: () => false });
  const { replace } = await search(h);
  assert.deepEqual(replace().submitted, err("builtin_tool_blocked"));
  await tick();
  assert.deepEqual([h.reports, h.sources, h.peers.length], [["builtin_tool_blocked"], ["controls_check"], 1]);
  assert.deepEqual(replace().submitted, err("result_not_used"));
});

it("starts a new text allowance after a replacement", async () => {
  const h = rig({ maxTurnCalls: 1 }, { maxRunOutputTokens: 3 });
  const { replace } = await search(h, (p) => {
    p.text("abcdefgh");
    p.update("search", "ToolSearch");
  });
  const next = replace();
  assert.ok(next.submitted.ok);
  await tick();
  h.getPeer(1).text("ijklmn");
  assert.deepEqual(next.text, ["ijklmn"]);
  assert.deepEqual(next.ends, []);
});

for (const kind of ["reported", "held"] as const) {
  it(`starts a new ${kind} call count without retaining protocol IDs`, async () => {
    const h = rig({ maxTurnCalls: 2 });
    const { replace } = await search(h, kind === "reported" ? (p) => p.update("same-id", "ToolSearch") : undefined);
    const next = replace();
    assert.ok(next.submitted.ok);
    await tick();
    const p = h.getPeer(1);
    if (kind === "held") {
      assert.ok(p.call().ok);
      assert.ok(p.call().ok);
    } else {
      p.update("same-id", tool.name);
      assert.deepEqual(next.errors, []);
      p.update("another-id", tool.name);
    }
    assert.deepEqual(next.errors, []);
  });
}

it("starts one replacement with full history and the remaining time budget", async () => {
  const cleanup = deferred<void>();
  const startup = deferred<void>();
  const h = rig({ restartKeepsLimits: true }, {}, {}, { beforeStop: (i) => i === 0 ? cleanup.promise : undefined,
    beforeStart: (i) => i === 1 ? startup.promise : undefined });
  const { replace } = await search(h);
  h.advance(390);
  const next = replace();
  assert.ok(next.submitted.ok);
  await tick();
  assert.equal(h.peers.length, 1);
  h.advance(100);
  cleanup.resolve();
  await tick();
  assert.equal(h.peers.length, 2);
  h.advance(100);
  startup.resolve();
  await tick();
  const p = h.getPeer(1);
  assert.equal(p.prompts.length, 1);
  assert.equal(p.prompts[0]?.timeout, 300);
  assert.match(p.prompts[0]?.text ?? "", /"role":"user","type":"text","text":"start"/u);
  assert.match(p.prompts[0]?.text ?? "", /"type":"tool_use".*"name":"ToolSearch"/u);
  assert.match(p.prompts[0]?.text ?? "", /"type":"tool_result".*WebFetch/u);
  h.advance(300);
  assert.deepEqual(next.errors, [["turn_timeout", undefined]]);
});

for (const phase of ["cleanup", "startup"] as const) {
  it(`times out during replacement ${phase} without a start fault`, async () => {
    const gate = deferred<void>();
    const h = rig({ restartKeepsLimits: true }, {}, {}, phase === "cleanup"
      ? { beforeStop: (i) => i === 0 ? gate.promise : undefined } : { beforeStart: (i) => i === 1 ? gate.promise : undefined });
    const { replace } = await search(h);
    h.advance(890 - 10);
    const next = replace();
    assert.ok(next.submitted.ok);
    await tick();
    h.advance(10);
    assert.deepEqual(next.errors, [["turn_timeout", undefined]]);
    const replacement = h.peers[1];
    if (phase === "startup") assert.equal(replacement?.context.signal.aborted, true);
    gate.resolve();
    await tick();
    assert.equal(h.peers.length, phase === "cleanup" ? 1 : 2);
    assert.equal(replacement?.prompts.length ?? 0, 0);
    assert.ok(h.submit([user("fresh request")]).submitted.ok);
  });
}

it("does not keep a start fault when the shorter turn timer loses a fraction of a millisecond", async () => {
  const startup = deferred<void>();
  const h = rig({ restartKeepsLimits: true }, {}, {}, { beforeStart: (i) => i === 1 ? startup.promise : undefined });
  const { replace } = await search(h);
  h.advance(880.5);
  const next = replace();
  assert.ok(next.submitted.ok);
  await tick();
  h.advance(9);
  assert.deepEqual(next.errors, [["turn_timeout", undefined]]);
  assert.equal(h.getPeer(1).context.signal.aborted, true);
  startup.resolve();
  await tick();
  assert.ok(h.submit([user("fresh request")]).submitted.ok);
});

it("carries the bridge, agent and text limits when enabled", async () => {
  const h = rig({ restartKeepsLimits: true, maxTurnCalls: 1 },
    { maxRunOutputTokens: 3 });
  const { replace } = await search(h, (p) => {
    p.text("abcdefgh");
    p.update("search", "ToolSearch");
    const agent = p.context.agentBudget?.();
    if (agent !== undefined) agent.agentBytes += 99;
    const bridge = p.context.currentTurn()?.callBudget;
    if (bridge !== undefined) bridge.bridgeCalls++;
  });
  const next = replace();
  assert.ok(next.submitted.ok);
  await tick();
  const p = h.getPeer(1);
  assert.equal(p.context.agentBudget?.()?.agentBytes, 99);
  assert.equal(p.context.currentTurn()?.callBudget?.bridgeCalls, 1);
  p.text("ijklmn");
  assert.deepEqual(next.text, ["ijkl"]);
  assert.deepEqual(next.ends, ["max_tokens"]);
});

for (const kind of ["reported", "held"] as const) {
  it(`sets the replacement ${kind} count without retaining protocol IDs`, async () => {
    const h = rig({ restartKeepsLimits: true, maxTurnCalls: 2 });
    const { replace } = await search(h, (p) => {
      if (kind === "reported") p.update("same-id", "ToolSearch");
    });
    const next = replace();
    assert.ok(next.submitted.ok);
    await tick();
    const p = h.getPeer(1);
    if (kind === "held") {
      assert.ok(p.call().ok);
      assert.deepEqual(p.call(), err("too_many_tool_calls"));
    } else {
      const name = tool.name;
      p.update("same-id", name);
      assert.deepEqual(next.errors, []);
      p.update("another-id", name);
    }
    assert.deepEqual(next.errors, [["too_many_tool_calls", undefined]]);
  });
}

for (const restartKeepsLimits of [true, false]) {
  it(`sets the replacement free count without retaining protocol IDs: ${restartKeepsLimits}`, async () => {
    const h = rig({ restartKeepsLimits, maxTurnCalls: 2, freeCalls: { identify: ({ name }) => name === "list" ? name : undefined, max: 2 } });
    const { replace } = await search(h, (p) => p.update("same-id", "list"));
    const next = replace();
    assert.ok(next.submitted.ok);
    await tick();
    const p = h.getPeer(1);
    p.update("same-id", "list");
    assert.deepEqual(next.errors, []);
    p.update("another-id", "list");
    assert.deepEqual(next.errors, restartKeepsLimits ? [["too_many_tool_calls", undefined]] : []);
  });
}

it("starts a new time and call budget when an idle conversation adds a found tool", async () => {
  const h = rig({ restartKeepsLimits: true, maxTurnCalls: 1 });
  const pastCall = { type: "tool_use", id: "past-search", name: "ToolSearch", input: {} };
  const history = [user("search before this message"), assistant([pastCall]), user([searchResult(pastCall.id, "WebFetch")])];
  const idle = await begin(h, { tools: CLIENT_TOOLS, messages: history });
  idle.peer.update("same-id", tool.name, "completed");
  h.advance(800);
  idle.peer.end();
  await tick();
  const next = h.submit([...history, assistant([]), user("new")], { tools: FOUND_TOOLS });
  assert.ok(next.submitted.ok);
  await tick();
  assert.deepEqual(idle.peer.operations, ["stop"]);
  assert.equal(h.peers.length, 2);
  const p = h.getPeer(1);
  assert.equal(p.prompts[0]?.timeout, 900);
  p.update("same-id", tool.name);
  assert.deepEqual(next.errors, []);
});

for (const media of ["image", "document"] as const) {
  for (const passRequestErrors of [false, true]) {
    const error = passRequestErrors ? `${media}_unsupported` as const : "tool_results_mismatch";
    it(`refuses a held tool result with ${media} content as ${error}`, async () => {
      const h = rig(passRequestErrors ? { passRequestErrors } : {});
      const { history, id, peer: p } = await held(h);
      assert.deepEqual(h.submit([...history, user([result(id, [{ type: media }])])]).submitted, err(error));
      await tick();
      assert.ok(p.operations.includes("stop"));
      assert.deepEqual(p.answers, []);
    });
  }
}
