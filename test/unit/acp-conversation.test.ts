import assert from "node:assert/strict";
import { it } from "node:test";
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
  reuseAfterCancel: true, repeat: "non_stream",
  classifyEnd: (end) => ok(end), keepStartFault: () => true,
};

type Carry = { readonly tokens: number };
type Deps = AcpConversationDeps<"sample_error", never, Carry>;
type Peer = ReturnType<typeof peer>;
const peer = (context: Parameters<Deps["start"]>[0]) => {
  const operations: string[] = [];
  const prompts: { text: string; timeout: number | undefined }[] = [];
  const sessionId = {};
  let requestId = 0;
  let pending = deferred<Awaited<ReturnType<AcpSession<"sample_error">["prompt"]>>>();
  let cleanup = Promise.resolve();
  let rotationDue = false;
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
    bridgeName: "ssabcdefghijklmnop", checkControls: async () => ok(undefined),
    prompt: (text, timeout) => { prompts.push({ text, timeout }); pending = deferred(); return pending.promise; },
    cancel: () => { operations.push("cancel"); return ok(undefined); }, revoke: () => { operations.push("revoke"); },
    stop: async () => { operations.push("stop"); await cleanup; },
  };
  const update = (id: string, name: string | undefined, status = "pending", kind = "tool_call") =>
    context.onUpdate({ sessionUpdate: kind, toolCallId: id, name, status });
  const answers: [number, string | undefined][] = [];
  const call = (name = tool.name) => {
    const turn = context.currentTurn();
    assert.ok(turn);
    const id = ++requestId;
    return turn.hold({ name, input: {}, session: sessionId, requestId: id, isOpen: () => true,
      answer: ({ content }) => { answers.push([id, content[0]?.text]); return true; } });
  };
  return { session, context, operations, prompts, update, call, answers,
    setRotation: (due: boolean, next: Carry) => { rotationDue = due; carry = next; },
    setCleanup: (promise: Promise<void>) => { cleanup = promise; },
    setFinal: (next: Usage["final"]) => { final = next; },
    text: (text: string) => context.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }),
    usage: (outputTokens: number) => context.onUpdate({ sessionUpdate: "usage_update", inputTokens: 2, outputTokens }),
    end: (stopReason: "end_turn" | "cancelled" = "end_turn") => pending.resolve(ok({ stopReason })),
  };
};
const rig = (policy: Partial<typeof profile> = {}, options: Partial<AcpConversationLimits> = {}, deps: Partial<Deps> = {}) => {
  let time = 0;
  let ids = 0;
  const timers = new Map<() => void, number>();
  const peers: Peer[] = [];
  const reports: string[] = [];
  const usage: unknown[] = [];
  const manager = createAcpConversations({ ...limits, ...options }, {
    // Node discards the fractional part of a timer delay.
    now: () => time, schedule: (ms, call) => { timers.set(call, time + Math.trunc(ms)); return () => { timers.delete(call); }; },
    randomToolId: () => (++ids).toString(16).padStart(32, "0"),
    start: async (context) => {
      const started = peer(context);
      peers.push(started);
      return ok(started.session);
    },
    report: (error) => { reports.push(error); }, recordUsage: (sample) => { usage.push(sample); }, ...deps,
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
  return { submit, endHeldBy: manager.endHeldBy, advance, getPeer, peers, reports, usage };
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

it("forgets completed call IDs at the next prompt", async () => {
  const h = rig();
  const { history, peer: p } = await begin(h);
  p.update("read", tool.name, "completed");
  p.text("first reply");
  p.end();
  await tick();
  const next = h.submit([...history, assistant("first reply"), user("next")]);
  assert.ok(next.submitted.ok);
  await tick();
  p.update("read", undefined, "completed", "tool_call_update");
  assert.deepEqual(next.errors, [["builtin_tool_blocked", undefined]]);
});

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
