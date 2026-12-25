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
  usageScope: "prompt", limitScope: "prompt", fullSlots: "refuse", rotation: false, usageSource: "engine", maxTurnCalls: 8,
  lostResults: () => "refuse", unmatchedResults: "keep", rememberFailure: () => false,
  reuseAfterCancel: true, repeat: "non_stream", restartKeepsLimits: false,
  countsAsReportedCall: (_name, free) => !free,
  finishedCalls: "prompt",
  classifyEnd: (end) => ok(end), keepStartFault: () => true,
};

type Carry = { readonly tokens: number };
type Deps = AcpConversationDeps<"sample_error", never, Carry>;
type Peer = ReturnType<typeof peer>;
const peer = (context: Parameters<Deps["start"]>[0], beforeStop: (() => Promise<void>) | undefined,
  beforeAnswer?: () => Promise<void>) => {
  const operations: string[] = [];
  const prompts: { text: string; timeout: number | undefined }[] = [];
  const sessionId = {};
  let requestId = 0;
  let pending = deferred<Awaited<ReturnType<AcpSession<"sample_error">["prompt"]>>>();
  let cleanup = Promise.resolve();
  let rotationDue = false;
  let promptCheck: "sample_error" | undefined;
  let carry = { tokens: 0 };
  const rotation = { due: () => rotationDue, carry: () => carry };
  type Usage = NonNullable<AcpSession["usage"]>;
  let final: Usage["final"] = () => ({ inputTokens: 20, outputTokens: 7, cacheReadTokens: 9, cacheWriteTokens: 4, source: "acp" });
  const usage: Usage = {
    reply: () => ({ inputTokens: 30, outputTokens: 6, source: "estimate" }),
    final: (estimate) => final(estimate),
  };
  const session: AcpSession<"sample_error", never, Carry> = {
    rotation, usage,
    bridgeName: "ssabcdefghijklmnop", checkControls: async phase => {
      if (phase === "answer") await beforeAnswer?.();
      return phase === "prompt" && promptCheck !== undefined ? err(promptCheck) : ok(undefined);
    },
    prompt: (text, timeout) => { prompts.push({ text, timeout }); pending = deferred(); return pending.promise; },
    cancel: () => { operations.push("cancel"); return ok(undefined); }, revoke: () => { operations.push("revoke"); },
    stop: async () => { operations.push("stop"); await cleanup; await beforeStop?.(); },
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
    setRotation: (due: boolean, next: Carry) => { rotationDue = due; carry = next; },
    setCleanup: (promise: Promise<void>) => { cleanup = promise; },
    refusePromptCheck: () => { promptCheck = "sample_error"; },
    setFinal: (next: Usage["final"]) => { final = next; },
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
  const skips: string[] = [];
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
    report: (error, stop) => { reports.push(error); sources.push(stop?.stopSource); }, reportSkip: source => { skips.push(source); }, recordUsage: (sample) => { usage.push(sample); }, ...deps,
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
    const counts: { readonly inputTokens: number }[] = [];
    const errors: [string, string | undefined][] = [];
    const ends: string[] = [];
    const text: string[] = [];
    const reply: AcpConversationReply<"sample_error"> = {
      signal: abort.signal, streamOpen: () => fields.stream === true && text.length > 0,
      usage: (sample) => { counts.push(sample); },
      text: (delta) => { text.push(delta); }, tools: (batch) => { calls.push(...batch); },
      end: ({ stopReason }) => { ends.push(stopReason); }, fail: (code, detail) => { errors.push([code, detail]); },
    };
    return { calls, counts, errors, ends, text, abort,
      submitted: manager.submit(model, { model, max_tokens: 100, messages, tools: [tool], ...fields }, reply) };
  };
  return { submit, endHeldBy: manager.endHeldBy, advance, getPeer, peers, reports, sources, skips, usage };
};

const begin = async (h: ReturnType<typeof rig>, fields: ObjectValue = {}, text = "start") => {
  const history = [user(text)];
  const reply = h.submit(history, fields);
  assert.ok(reply.submitted.ok);
  await tick();
  return { history, reply, peer: h.getPeer(h.peers.length - 1) };
};
const held = async (h: ReturnType<typeof rig>, before?: (p: Peer) => void, prompt?: string) => {
  const start = await begin(h, {}, prompt);
  before?.(start.peer);
  assert.ok(start.peer.call().ok);
  h.advance(10);
  await tick();
  const call = start.reply.calls[0];
  assert.ok(call);
  const text = start.reply.text.join("");
  const blocks = text === "" ? [call] : [{ type: "text", text }, call];
  return { ...start, id: call.id, history: [...start.history, assistant(blocks)] };
};

it("returns a prompt check fault for a session with no replacement option", async () => {
  const h = rig();
  const first = await begin(h);
  first.peer.text("answer");
  first.peer.end();
  await tick();
  first.peer.refusePromptCheck();

  const next = h.submit([...first.history, assistant("answer"), user("next")]);
  assert.ok(next.submitted.ok);
  await tick();

  assert.deepEqual(next.errors, [["sample_error", undefined]]);
  assert.deepEqual([h.peers.length, first.peer.prompts.length], [1, 1]);
});

const oneSlot = { maxConversations: 1, maxActivePrompts: 1 };

for (const limitScope of ["prompt", "reply"] as const) {
  it(`counts held time only with a prompt deadline: ${limitScope}`, async () => {
    const h = rig({ limitScope }, { ...oneSlot, requestTimeoutMs: 100 });
    const { id, history, peer: p } = await held(h);
    h.advance(100);
    assert.deepEqual(p.operations, limitScope === "prompt" ? ["cancel", "stop"] : []);
    assert.deepEqual(p.prompts.map(({ timeout }) => timeout), [limitScope === "prompt" ? 100 : undefined]);
    if (limitScope === "prompt") return;
    const resumed = h.submit([...history, user([result(id)])]);
    assert.ok(resumed.submitted.ok);
    h.advance(99);
    assert.deepEqual(resumed.errors, []);
    h.advance(1);
    assert.deepEqual(resumed.errors, [["turn_timeout", undefined]]);
  });

  it(`gives each reply a new output cap and ends at equality: ${limitScope}`, async () => {
    const h = rig({ limitScope }, { ...oneSlot, maxRunOutputTokens: 3 });
    const { id, history, peer: p } = await held(h, (p) => p.text("12345678"));
    const resumed = h.submit([...history, user([result(id)])]);
    assert.ok(resumed.submitted.ok);
    await tick();
    p.text("abcdefghijkl");
    assert.deepEqual(resumed.text, [limitScope === "prompt" ? "abcd" : "abcdefghijkl"]);
    assert.deepEqual(resumed.ends, ["max_tokens"]);
  });

  it(`charges hidden text and tool input only with reply limits: ${limitScope}`, async () => {
    const h = rig({ limitScope }, { ...oneSlot, maxRunOutputTokens: 2 });
    const { peer: p, reply } = await begin(h);
    p.context.onUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "123456" } });
    p.call();
    h.advance(10);
    await tick();
    assert.deepEqual(reply.text, []);
    assert.deepEqual(reply.ends, limitScope === "prompt" ? [] : ["max_tokens"]);
    assert.equal(reply.calls.length, limitScope === "prompt" ? 1 : 0);
  });
}

for (const fullSlots of ["refuse", "release_oldest_held"] as const) {
  it(`frees a held slot only when configured: ${fullSlots}`, async () => {
    const h = rig({ fullSlots }, oneSlot);
    const first = await held(h);
    const gate = deferred<void>();
    first.peer.setCleanup(gate.promise);
    const next = h.submit([user("new chat")]);
    assert.deepEqual(next.submitted, fullSlots === "refuse" ? err("busy") : ok(undefined));
    await tick();
    assert.equal(h.peers.length, 1);
    assert.deepEqual(first.peer.operations, fullSlots === "refuse" ? [] : ["cancel", "stop"]);
    gate.resolve();
    await tick();
    assert.equal(h.peers.length, fullSlots === "refuse" ? 1 : 2);
    assert.deepEqual(next.errors, []);
  });

  it(`provides an idle chat slot only when configured: ${fullSlots}`, async () => {
    const h = rig({ fullSlots }, oneSlot);
    const first = await begin(h);
    first.peer.end();
    await tick();
    const next = h.submit([user("new chat")]);
    assert.deepEqual(next.submitted, fullSlots === "refuse" ? err("conversation_cap") : ok(undefined));
    await tick();
    assert.deepEqual(first.peer.operations, fullSlots === "refuse" ? [] : ["stop"]);
  });
}

it("bounds a wait for an evicted session at five seconds", async () => {
  const h = rig({ fullSlots: "release_oldest_held" }, oneSlot);
  const first = await held(h);
  const gate = deferred<void>();
  first.peer.setCleanup(gate.promise);
  const next = h.submit([user("new chat")]);
  assert.ok(next.submitted.ok);
  h.advance(4_999);
  assert.deepEqual(next.errors, []);
  h.advance(1);
  assert.deepEqual(next.errors, [["eviction_pending", undefined]]);
  gate.resolve();
  await tick();
  assert.equal(h.peers.length, 1);
  assert.deepEqual(next.errors, [["eviction_pending", undefined]]);
});

it("releases a held slot before a new prompt on an idle session", async () => {
  const h = rig({ fullSlots: "release_oldest_held" }, { maxActivePrompts: 1 });
  const idle = await begin(h, {}, "first");
  idle.peer.text("done");
  idle.peer.end();
  await tick();
  const busy = await held(h);
  const next = h.submit([...idle.history, assistant("done"), user("same chat")]);
  assert.ok(next.submitted.ok);
  await tick();
  assert.deepEqual(busy.peer.operations, ["cancel", "stop"]);
  assert.equal(idle.peer.prompts.length, 2);
});

for (const rotation of [false, true]) {
  it(`rotates a held run and passes its closed carry only when enabled: ${rotation}`, async () => {
    const h = rig({ rotation }, oneSlot);
    const first = await held(h);
    first.peer.setRotation(true, { tokens: 42 });
    const next = h.submit([...first.history, user([result(first.id, "carry this result")])]);
    assert.ok(next.submitted.ok);
    await tick();
    assert.equal(h.peers.length, rotation ? 2 : 1);
    if (rotation) {
      const replacement = h.getPeer(1);
      assert.deepEqual(replacement.context.carry, { tokens: 42 });
      assert.match(replacement.prompts[0]?.text ?? "", /carry this result/u);
      assert.deepEqual(first.peer.answers, []);
    } else assert.deepEqual(first.peer.answers, [[1, "carry this result"]]);
  });
}

for (const usageSource of ["engine", "session"] as const) {
  it(`uses counts from the configured source at the end of a run: ${usageSource}`, async () => {
    const h = rig({ usageSource }, oneSlot);
    const { peer: p, reply } = await begin(h);
    p.usage(5);
    assert.deepEqual(h.usage, []);
    p.end();
    await tick();
    assert.deepEqual(reply.ends, ["end_turn"]);
    assert.deepEqual(p.operations, []);
    assert.equal(reply.counts.at(-1)?.inputTokens, usageSource === "engine" ? 2 : 30);
    assert.deepEqual(h.usage, [usageSource === "engine"
      ? { model: "sample", inputTokens: 2, outputTokens: 5, source: "acp", outcome: "end_turn" }
      : { model: "sample", inputTokens: 20, outputTokens: 7, cacheReadTokens: 9, cacheWriteTokens: 4,
        source: "acp", outcome: "end_turn" }]);
  });
}

it("records a cancelled run once after cleanup even if the reply cannot write", async () => {
  const h = rig({ usageSource: "session", reuseAfterCancel: false }, oneSlot);
  const { peer: p, reply } = await begin(h);
  const gate = deferred<void>();
  p.setCleanup(gate.promise);
  reply.abort.abort();
  p.end("cancelled");
  await tick();
  assert.deepEqual(h.usage, []);
  gate.resolve();
  await tick();
  assert.deepEqual(h.usage, [{ model: "sample", inputTokens: 20, outputTokens: 7, cacheReadTokens: 9,
    cacheWriteTokens: 4, source: "acp", outcome: "cancelled" }]);
  assert.deepEqual(p.operations, ["cancel", "stop"]);
});

it("records the counts that the session has if the cleanup passes its bound", async () => {
  const h = rig({ usageSource: "session" }, oneSlot);
  const { peer: p } = await begin(h);
  const gate = deferred<void>();
  p.setCleanup(gate.promise);
  p.setFinal((estimate) => ({ ...estimate, inputTokens: estimate.inputTokens + 100 }));
  p.context.onFailure("sample_error");
  h.advance(4_999);
  assert.deepEqual(h.usage, []);
  h.advance(1);
  assert.deepEqual(h.usage, [{ model: "sample", inputTokens: 128, outputTokens: 0, source: "estimate", outcome: "error" }]);
  assert.deepEqual(h.submit([user("new chat")]).submitted, err("conversation_cap"));
  gate.resolve();
  await tick();
  assert.equal(h.usage.length, 1);
  assert.ok(h.submit([user("new chat")]).submitted.ok);
});

for (const [label, policy] of [["input by default", {}], ["input", { callKey: "input" }], ["id", { callKey: "id" }]] as const) {
  it(`compares a held call by its ${label} when the client changes the input in its history`, async () => {
    const h = rig({ ...policy, lostResults: () => "refuse" }, oneSlot);
    const { history, id } = await held(h);
    const changed = (name: string) => [history[0] ?? user(""), assistant([{ type: "tool_use", id, name, input: { added: false } }]), user([result(id)])];
    assert.equal(h.submit(changed("other")).submitted.ok, false);
    assert.equal(h.submit(changed(tool.name)).submitted.ok, label === "id");
  });
}

for (const unmatchedResults of ["keep", "end"] as const) {
  it(`handles a user message without results after a held call: ${unmatchedResults}`, async () => {
    const h = rig({ unmatchedResults }, oneSlot);
    const { history, peer: p } = await held(h);
    const next = h.submit([...history, user("no result")]);
    assert.deepEqual(next.submitted, err(unmatchedResults === "keep" ? "conversation_busy" : "tool_results_mismatch"));
    assert.deepEqual(p.operations, unmatchedResults === "keep" ? [] : ["cancel", "stop"]);
  });

  it(`checks lost results against the last assistant message only in strict mode: ${unmatchedResults}`, async () => {
    const h = rig({ unmatchedResults, lostResults: () => "restart" }, oneSlot);
    const one = { type: "tool_use", id: `${toolIdPrefix}one`, name: tool.name, input: {} };
    const two = { ...one, id: `${toolIdPrefix}two` };
    const history = [user("start"), assistant([one, two])];
    const duplicate = h.submit([...history, user([result(one.id), result(one.id)])]);
    assert.deepEqual(duplicate.submitted, unmatchedResults === "keep" ? ok(undefined) : err("tool_results_mismatch"));
    if (unmatchedResults === "keep") return;
    assert.deepEqual(h.submit([...history, user([result(one.id)])]).submitted, err("tool_results_mismatch"));
    assert.deepEqual(h.submit([...history, user([result(one.id), result("toolu_unknown")])]).submitted, err("tool_results_mismatch"));
    assert.deepEqual(h.submit([...history, user("no result")]).submitted, err("tool_results_mismatch"));
    assert.ok(h.submit([...history, user([result(two.id), result(one.id)])]).submitted.ok);
    await tick();
    assert.equal(h.peers.length, 1);
  });
}

it("rejects an unknown result and stops the held run in strict mode", async () => {
  const h = rig({ unmatchedResults: "end" }, oneSlot);
  const { history, peer: p } = await held(h);
  const next = h.submit([...history, user([result(`${toolIdPrefix}unknown`)])]);
  assert.deepEqual(next.submitted, err("tool_results_mismatch"));
  assert.deepEqual(p.operations, ["cancel", "stop"]);
});

for (const remember of [false, true]) {
  it(`remembers a selected refusal before headers only when configured: ${remember}`, async () => {
    const h = rig({ repeat: "any", rememberFailure: (error: string) => remember && error === "sample_error" }, oneSlot);
    const { peer: p, reply, history } = await begin(h, { stream: true });
    p.context.onFailure("sample_error", "fixed refusal");
    assert.deepEqual(reply.errors, [["sample_error", "fixed refusal"]]);
    await tick();
    const expected = { ...err("sample_error"), detail: "fixed refusal", repeat: true };
    assert.deepEqual(h.submit(history).submitted, remember ? expected : ok(undefined));
    if (remember) assert.deepEqual(h.submit(history, { stream: true }).submitted, expected);
    await tick();
    assert.equal(h.peers.length, remember ? 1 : 2);
  });
}

it("only remembers selected failures from a non-stream reply", async () => {
  const h = rig({ repeat: "any", rememberFailure: (error: string) => error === "sample_error" }, oneSlot);
  const first = await begin(h, {}, "first");
  first.peer.context.onFailure("sample_error");
  await tick();
  assert.deepEqual(h.submit(first.history).submitted, { ...err("sample_error"), repeat: true });
  const other = await begin(h, {}, "other");
  other.peer.context.onFailure("stream_idle");
  await tick();
  assert.ok(h.submit(other.history).submitted.ok);
});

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

it("counts result validation time in the reply deadline for a replacement", async () => {
  let validate = () => {};
  const h = rig({ limitScope: "reply" }, { ...oneSlot, requestTimeoutMs: 100 }, {
    admitResults: () => { validate(); return true; },
  });
  const { peer: p, replace } = await search(h);
  validate = () => { h.advance(100); };
  assert.deepEqual(replace().submitted, err("turn_timeout"));
  await tick();
  assert.deepEqual(p.operations, ["cancel", "stop"]);
  assert.equal(h.peers.length, 1);
});

it("keeps one reply deadline while a replacement waits for cleanup", async () => {
  const h = rig({ limitScope: "reply", fullSlots: "release_oldest_held" }, { ...oneSlot, requestTimeoutMs: 100 });
  const { peer: p, replace } = await search(h);
  const gate = deferred<void>();
  p.setCleanup(gate.promise);
  const next = replace();
  assert.ok(next.submitted.ok);
  h.advance(99);
  assert.deepEqual(next.errors, []);
  h.advance(1);
  assert.deepEqual(next.errors, [["turn_timeout", undefined]]);
  gate.resolve();
  await tick();
  assert.equal(h.peers.length, 1);
});

it("passes the stopped session carry on a tool-search replacement", async () => {
  const h = rig({ rotation: true }, oneSlot);
  const { peer: p, replace } = await search(h);
  const gate = deferred<void>();
  p.setCleanup(gate.promise);
  assert.ok(replace().submitted.ok);
  await tick();
  assert.equal(h.peers.length, 1);
  p.setRotation(false, { tokens: 75 });
  gate.resolve();
  await tick();
  assert.deepEqual(h.getPeer(1).context.carry, { tokens: 75 });
});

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

it("ends only the held run that owns a result of the refused body, one time, and frees its slot", async () => {
  const h = rig({ usageSource: "session" });
  const first = await held(h);
  const second = await held(h, undefined, "other");
  const body = { model: "sample", max_tokens: 100, tools: [tool], messages: [...first.history, user([result(first.id)])] };
  h.endHeldBy(body);
  h.endHeldBy(body);
  await tick();
  assert.deepEqual([first.peer.operations, second.peer.operations], [["cancel", "stop"], []]);
  assert.deepEqual([h.usage.map((sample) => object(sample)?.outcome), h.reports], [["cancelled"], []]);
  // Both slots were full. The next request starts at once and evicts nothing.
  await begin(h, {}, "next");
  assert.deepEqual([h.peers.length, second.peer.operations], [3, []]);
});

it("ends no held run for a body with no live result of it", async () => {
  const h = rig();
  const { history, id, peer: p } = await held(h);
  const answered = [...history, user([result(id)])];
  const bodies = [undefined, null, [], "text", 1, {}, { messages: null }, { messages: [null] },
    { model: "sample", max_tokens: 100, messages: [...answered, assistant("later"), user("text")] },
    { model: "sample", max_tokens: 100, messages: [...history, user("text")] },
    { model: "sample", max_tokens: 100, messages: [...history, user([result(`${toolIdPrefix}${"f".repeat(32)}`)])] }];
  for (const body of bodies) assert.doesNotThrow(() => h.endHeldBy(body));
  assert.deepEqual(p.operations, []);
  assert.ok(h.submit(answered).submitted.ok);
  h.endHeldBy({ model: "sample", max_tokens: 100, messages: answered });
  assert.deepEqual(p.operations, []);
});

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
