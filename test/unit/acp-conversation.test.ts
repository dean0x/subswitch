import assert from "node:assert/strict";
import { it } from "node:test";
import type { AcpBridgeCall } from "../../src/acp-bridge.js";
import { createAcpConversations, type AcpConversationDeps, type AcpConversationLimits,
  type AcpConversationPolicy, type AcpConversationReply, type AcpSession } from "../../src/acp-conversation.js";
import type { AcpToolUse } from "../../src/acp-history.js";
import { object, type ObjectValue } from "../../src/plain-object.js";
import { err, ok } from "../../src/result.js";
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
  beforeAnswer?: () => Promise<void>) => {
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
    end: (stopReason: "end_turn" | "cancelled" = "end_turn") => pending.resolve(ok({ stopReason })),
  };
};
const rig = (policy: Partial<typeof profile> = {}, options: Partial<AcpConversationLimits> = {}, deps: Partial<Deps> = {}, lifecycle: {
  readonly beforeStart?: (index: number) => Promise<void> | undefined;
  readonly beforeStop?: (index: number) => Promise<void> | undefined;
  readonly beforeAnswer?: () => Promise<void>;
} = {}) => {
  let time = 0;
  let ids = 0;
  const timers = new Map<() => void, number>();
  const peers: Peer[] = [];
  const reports: string[] = [];
  const sources: unknown[] = [];
  const usage: unknown[] = [];
  const manager = createAcpConversations({ ...limits, ...options }, {
    // Node discards the fractional part of a timer delay.
    now: () => time, schedule: (ms, call) => { timers.set(call, time + Math.trunc(ms)); return () => { timers.delete(call); }; },
    randomToolId: () => (++ids).toString(16).padStart(32, "0"),
    start: async (context) => {
      const index = peers.length;
      const started = peer(context, lifecycle.beforeStop === undefined ? undefined : async () => lifecycle.beforeStop?.(index),
        lifecycle.beforeAnswer);
      peers.push(started);
      await lifecycle.beforeStart?.(index);
      return ok(started.session);
    },
    report: (error, stop) => { reports.push(error); sources.push(stop?.stopSource); }, recordUsage: (sample) => { usage.push(sample); }, ...deps,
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
  return { submit, advance, getPeer, peers, reports, sources, usage };
};

const begin = async (h: ReturnType<typeof rig>, fields: ObjectValue = {}, text = "start") => {
  const history = [user(text)];
  const reply = h.submit(history, fields);
  assert.ok(reply.submitted.ok);
  await tick();
  return { history, reply, peer: h.getPeer(h.peers.length - 1) };
};
const held = async (h: ReturnType<typeof rig>, before?: (p: Peer) => void) => {
  const start = await begin(h);
  before?.(start.peer);
  assert.ok(start.peer.call().ok);
  h.advance(10);
  await tick();
  const call = start.reply.calls[0];
  assert.ok(call);
  return { ...start, id: call.id, history: [...start.history, assistant([call])] };
};

const waitsForInput = {
  bridgeTool: (call) => call?.rawInput !== undefined ? profile.bridgeTool(call, "") : undefined,
  partialCalls: {
    // As for Devin, a name that differs from an earlier one makes the call invalid.
    merge: (call, prior) => ({ name: call.name != null && prior?.name != null && call.name !== prior.name ? null : call.name ?? prior?.name, rawInput: call.rawInput ?? prior?.rawInput }),
    awaitsInput: (call) => typeof call.name === "string" && call.rawInput === undefined,
  },
} satisfies Partial<typeof profile>;

const unstartedPolicy = {
  ...waitsForInput, finishedCalls: "conversation",
  allowUnstartedFailure: call => typeof call.name === "string" ? { tool: call.name } : {},
} satisfies Partial<typeof profile>;
const failedReport = (p: Peer, id: string, name?: string) => p.update(id, name, "failed", "tool_call_update");
const answerHeld = async (h: ReturnType<typeof rig>, history: readonly object[], id: string) => {
  const reply = h.submit([...history, user([result(id)])]);
  assert.ok(reply.submitted.ok);
  await tick();
  return reply;
};

for (const name of [tool.name, undefined]) {
  it(`stops on a first failed update after an answer: ${name ?? "wrapper"}`, async () => {
    const h = rig(unstartedPolicy);
    const { history, id, peer: p } = await held(h);
    const reply = await answerHeld(h, history, id);
    assert.deepEqual(p.answers, [[1, "answer"]]);
    failedReport(p, "call", name);
    assert.deepEqual(reply.errors, [["builtin_tool_blocked", undefined]]);
  });
}

it("stops on the first failed update for a call ID granted in the prior turn", async () => {
  const h = rig(unstartedPolicy);
  const { history, id, peer: p } = await held(h, peer => {
    assert.equal(peer.context.admitPermission(tool.name, "call"), true);
  });
  const reply = await answerHeld(h, history, id);
  assert.deepEqual(p.answers, [[1, "answer"]]);
  p.text("done"); p.end();
  await tick();
  assert.deepEqual(reply.ends, ["end_turn"]);
  const next = h.submit([...history, user([result(id)]), assistant("done"), user("next")]);
  assert.ok(next.submitted.ok);
  await tick();
  failedReport(p, "call");
  assert.equal(h.peers.length, 1);
  assert.deepEqual(next.errors, [["builtin_tool_blocked", undefined]]);
});

it("still refuses a prior grant when no HTTP call came through", async () => {
  const h = rig(unstartedPolicy);
  const { history, reply, peer: p } = await begin(h);
  assert.equal(p.context.admitPermission(tool.name, "granted"), true);
  p.text("done"); p.end();
  await tick();
  assert.deepEqual(reply.ends, ["end_turn"]);
  const next = h.submit([...history, assistant("done"), user("next")]);
  assert.ok(next.submitted.ok);
  await tick();
  failedReport(p, "granted");
  assert.deepEqual(next.errors, [["builtin_tool_blocked", undefined]]);
});

it("accounts for an answer once, not again for the next answer of the same tool", async () => {
  const h = rig(unstartedPolicy);
  const { history, id, peer: p } = await held(h, peer => {
    peer.context.onUpdate({ sessionUpdate: "tool_call", toolCallId: "reported", name: tool.name, rawInput: {} });
  });
  const reply = await answerHeld(h, history, id);
  failedReport(p, "unstarted", tool.name);
  assert.deepEqual(reply.errors, []);
  assert.ok(p.call().ok);
  h.advance(10);
  await tick();
  const second = reply.calls[0];
  assert.ok(second);
  const next = await answerHeld(h, [...history, user([result(id)]), assistant([second])], second.id);
  assert.deepEqual(p.answers, [[1, "answer"], [2, "answer"]]);
  failedReport(p, "not-reported", tool.name);
  assert.deepEqual(next.errors, [["builtin_tool_blocked", undefined]]);
});

it("stops when two reports could account for one answered call of the same tool", async () => {
  const h = rig(unstartedPolicy);
  const { history, id, peer: p } = await held(h, peer => {
    for (const toolCallId of ["one", "two"]) peer.context.onUpdate({ sessionUpdate: "tool_call", toolCallId, name: tool.name, rawInput: {}, status: "completed" });
  });
  const reply = await answerHeld(h, history, id);
  assert.deepEqual(p.answers, [[1, "answer"]]);
  failedReport(p, "ambiguous", tool.name);
  assert.deepEqual(reply.errors, [["builtin_tool_blocked", undefined]]);
});

it("stops if the chat can no longer prove that it has never seen a report ID", async () => {
  const h = rig({ ...unstartedPolicy, maxTurnCalls: 4096 });
  const { history, reply, peer: p } = await begin(h);
  for (let i = 0; i < 4096; i++) {
    p.context.onUpdate({ sessionUpdate: "tool_call", toolCallId: `report-${i}`, name: tool.name, rawInput: {}, status: "completed" });
  }
  p.text("done"); p.end();
  await tick();
  assert.deepEqual(reply.ends, ["end_turn"]);
  const next = h.submit([...history, assistant("done"), user("next")]);
  assert.ok(next.submitted.ok);
  await tick();
  failedReport(p, "unknown");
  assert.deepEqual(next.errors, [["too_many_tool_calls", undefined]]);
});

it("grants calls after the limit of kept IDs, but then accepts no failed report", async () => {
  const h = rig(unstartedPolicy);
  const { peer: p, reply } = await begin(h);
  for (let i = 0; i <= 4096; i++) assert.equal(p.context.admitPermission(tool.name, `call-${i}`), true);
  assert.deepEqual(reply.errors, []);
  failedReport(p, "unknown");
  assert.deepEqual(reply.errors, [["too_many_tool_calls", undefined]]);
});

const reportCall = (p: Peer, toolCallId: string, name = tool.name) =>
  p.context.onUpdate({ sessionUpdate: "tool_call", toolCallId, name, rawInput: {} });

for (const name of [tool.name, undefined]) {
  it(`continues after a failed update when each parallel call has a report: ${name ?? "wrapper"}`, async () => {
    const h = rig(unstartedPolicy);
    const { history, reply, peer: p } = await begin(h);
    for (const id of ["one", "two"]) reportCall(p, id);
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
    for (const id of ["one", "two"]) failedReport(p, id);
    failedReport(p, "after-end", name);
    p.text("done"); p.end();
    await tick();
    assert.deepEqual([reply.errors, next.errors, next.ends], [[], [], ["end_turn"]]);
  });

  it(`stops on a failed update when one parallel call has no report: ${name ?? "wrapper"}`, async () => {
    const h = rig(unstartedPolicy);
    const { reply, peer: p } = await begin(h);
    reportCall(p, "one");
    for (let i = 0; i < 2; i++) assert.ok(p.call().ok);
    failedReport(p, "unstarted", name);
    assert.deepEqual([reply.errors, h.sources], [[["builtin_tool_blocked", undefined]], ["failed_call_unmatched"]]);
  });
}

it("does not account for a call with a report that ended before the answer", async () => {
  const h = rig(unstartedPolicy);
  const { reply, peer: p } = await begin(h);
  reportCall(p, "ended");
  failedReport(p, "ended");
  assert.ok(p.call().ok);
  failedReport(p, "unstarted");
  assert.deepEqual([reply.errors, h.sources], [[["builtin_tool_blocked", undefined]], ["failed_call_unmatched"]]);
});

it("does not account for a call with an open report of the prior turn", async () => {
  const h = rig(unstartedPolicy);
  const { history, peer: p } = await begin(h);
  reportCall(p, "open");
  p.text("done"); p.end();
  await tick();
  const next = h.submit([...history, assistant("done"), user("next")]);
  assert.ok(next.submitted.ok);
  await tick();
  assert.ok(p.call().ok);
  failedReport(p, "unstarted");
  assert.deepEqual(next.errors, [["builtin_tool_blocked", undefined]]);
});

it("does not use an answer of the prior turn for a report that ends in this turn", async () => {
  const h = rig(unstartedPolicy);
  const { history, id, peer: p } = await held(h, peer => reportCall(peer, "one"));
  await answerHeld(h, history, id);
  p.text("done"); p.end();
  await tick();
  const next = h.submit([...history, user([result(id)]), assistant("done"), user("next")]);
  assert.ok(next.submitted.ok);
  await tick();
  reportCall(p, "two");
  failedReport(p, "two");
  assert.ok(p.call().ok);
  failedReport(p, "unstarted");
  assert.deepEqual(next.errors, [["builtin_tool_blocked", undefined]]);
});

it("stops if a refused call ID comes back in a later turn", async () => {
  const h = rig(unstartedPolicy);
  const { history, reply, peer: p } = await begin(h);
  failedReport(p, "refused");
  p.text("done"); p.end();
  await tick();
  assert.deepEqual(reply.ends, ["end_turn"]);
  const next = h.submit([...history, assistant("done"), user("next")]);
  assert.ok(next.submitted.ok);
  await tick();
  assert.equal(p.context.admitPermission(tool.name, "refused"), false);
  reportCall(p, "refused");
  assert.deepEqual([next.errors, h.sources], [[["builtin_tool_blocked", undefined]], ["failed_call_reused"]]);
});

it("stops on a failed report after a start report with no input", async () => {
  const h = rig(unstartedPolicy);
  const { reply, peer: p } = await begin(h);
  p.update("call", tool.name);
  failedReport(p, "call");
  assert.deepEqual(reply.errors, [["builtin_tool_blocked", undefined]]);
});

it("does not let a later report account for an answered call", async () => {
  const h = rig(unstartedPolicy);
  const { history, id, peer: p } = await held(h);
  const reply = await answerHeld(h, history, id);
  reportCall(p, "later");
  failedReport(p, "unstarted");
  assert.deepEqual(reply.errors, [["builtin_tool_blocked", undefined]]);
});

it("ignores the calls of another tool when a failed update gives its tool", async () => {
  const h = rig(unstartedPolicy);
  const { reply, peer: p } = await begin(h);
  assert.ok(p.call().ok);
  failedReport(p, "unstarted", "Write");
  assert.deepEqual(reply.errors, []);
});

it("stops on a failed update after the client cancels", async () => {
  const h = rig(unstartedPolicy);
  const { reply, peer: p } = await begin(h);
  reply.abort.abort();
  assert.deepEqual(p.operations, ["cancel"]);
  failedReport(p, "unstarted");
  assert.deepEqual([h.reports, h.sources], [["builtin_tool_blocked"], ["failed_call_state"]]);
});

it("limits the failed updates of a message", async () => {
  const h = rig(unstartedPolicy);
  const { reply, peer: p } = await begin(h);
  for (let i = 0; i < profile.maxTurnCalls; i++) failedReport(p, `unstarted-${i}`);
  assert.deepEqual(reply.errors, []);
  failedReport(p, "over-limit");
  assert.deepEqual(reply.errors, [["too_many_tool_calls", undefined]]);
});

for (const [source, act] of [
  ["call_id", p => p.context.onUpdate({ sessionUpdate: "tool_call", name: tool.name, rawInput: {} })],
  ["call_not_offered", p => reportCall(p, "call", "Other")],
  ["call_form", p => p.context.onUpdate({ sessionUpdate: "tool_call", toolCallId: "call", rawInput: {} })],
  ["call_changed", p => { reportCall(p, "call"); reportCall(p, "call", "Other"); }],
  ["failed_call_reused", p => { failedReport(p, "call"); reportCall(p, "call"); }],
  ["failed_call_permitted", p => { p.context.admitPermission(tool.name, "call"); failedReport(p, "call"); }],
  ["permission_refused", p => p.context.onPermissionRejected("call")],
  ["text_form", p => p.context.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "image" } })],
  ["line_form", p => { p.context.onStop?.("line_form"); p.context.onFailure("acp_protocol"); }],
] as readonly (readonly [string, (p: Peer) => void])[]) {
  it(`records the source of a stop: ${source}`, async () => {
    const h = rig(unstartedPolicy);
    const { peer: p } = await begin(h);
    act(p);
    assert.deepEqual(h.sources, [source]);
  });
}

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
  const h = rig(waitsForInput);
  const { peer: p, reply } = await begin(h);
  p.context.onUpdate({ sessionUpdate: "tool_call", toolCallId: "one", status: "pending" });
  assert.deepEqual(reply.errors, [["builtin_tool_blocked", undefined]]);
  assert.ok(p.operations.includes("stop"));
});

for (const status of ["in_progress", "completed", "failed", undefined] as const) {
  it(`TP-137: blocks a named call with no input at ${status ?? "the deadline"}`, async () => {
    const h = rig(waitsForInput, { requestTimeoutMs: 5_000, streamIdleTimeoutMs: 5_000 });
    const { peer: p, reply } = await begin(h);
    p.update("one", tool.name);
    h.advance(1_999);
    assert.deepEqual(reply.errors, []);
    if (status === undefined) h.advance(1);
    else p.update("one", undefined, status, "tool_call_update");
    assert.deepEqual(reply.errors, [["builtin_tool_blocked", undefined]]);
  });
}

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
    const report = { cancel: [], end: ["builtin_tool_blocked"], failure: ["process_exited"] }[exit];
    if (exit === "end") {
      assert.deepEqual(reply.errors, [["builtin_tool_blocked", undefined]]);
      assert.ok(p.operations.includes("stop"));
    }
    h.advance(2_000);
    assert.deepEqual(h.reports, report);
  });
}

for (const [label, update, blocked] of [
  ["no status", {}, false], ["pending status", { status: "pending" }, false],
  ["failed status", { status: "failed" }, false], ["cancelled status", { status: "cancelled" }, false],
  ["failed status and the same name", { name: tool.name, status: "failed" }, false],
  ["completed status and the same name", { name: tool.name, status: "completed" }, true],
  ["start status", { status: "in_progress" }, true], ["completed status", { status: "completed" }, true],
  ["failed status and output", { status: "failed", rawOutput: {} }, true], ["content", { content: [] }, true],
  ["null status", { status: null }, true], ["unknown status", { status: "other" }, true],
  ["a tool that is not offered", { name: "Other" }, true],
] as const) {
  it(`a cancel before input arrives records ${blocked ? "a blocked tool" : "a cancel"} after an update with ${label}`, async () => {
    const h = rig({ ...waitsForInput, reuseAfterCancel: false });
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
