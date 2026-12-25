import assert from "node:assert/strict";
import { it } from "node:test";
import { agyHookRefusal } from "../../src/agy-controls.js";
import { createAgyConversations, type AgyConversationDeps, type AgyConversationReply, type AgySession } from "../../src/agy-conversation.js";
import type { AgyToolUse } from "../../src/agy-history.js";
import type { AgyMcpCall, AgyMcpToolResult } from "../../src/agy-mcp.js";
import type { AnthropicMessage } from "../../src/anthropic-wire-types.js";
import { err, ok } from "../../src/result.js";
import { AGY_FIXED_LIMITS } from "../../src/agy-limits.js";
import { CLIENT_TOOLS, clientTool, FOUND_TOOLS, searchResult } from "../fixtures/tool-search.js";

const tools = [{ name: "Read", input_schema: { type: "object" } }];
const user = (content: AnthropicMessage["content"]): AnthropicMessage => ({ role: "user", content });
const assistant = (content: AnthropicMessage["content"]): AnthropicMessage => ({ role: "assistant", content });
const result = (id: string, content: unknown = "answer", is_error = false) => ({ type: "tool_result", tool_use_id: id, content, is_error });
const deferred = <T>() => {
  let resolve = (_value: T): void => {};
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const options = { maxConversations: 4, maxLiveProcesses: 2, maxActivePrompts: 2, maxHeldCalls: 4,
  conversationIdleMs: 100, toolCallWindowMs: 10, startTimeoutMs: 500, requestTimeoutMs: 1000,
  streamIdleTimeoutMs: 200, maxPromptBytes: 4096, maxRunOutputTokens: 32_000 };

type Check = (phase: "prompt" | "answer" | readonly string[]) => Promise<ReturnType<typeof ok<void>>>;
const rig = (limits: Partial<typeof options> = {}, ids: readonly string[] = [], beforeStart?: (index: number) => Promise<void>,
  check?: Check, afterStop?: (index: number, context: Parameters<AgyConversationDeps["start"]>[0]) => Promise<void>) => {
  let now = 0;
  let draws = 0;
  const timers = new Map<() => void, number>();
  const processes: ReturnType<typeof fakeProcess>[] = [];
  const events: string[] = [];
  const usage: unknown[] = [];
  const deps: AgyConversationDeps = {
    now: () => now,
    schedule: (ms, call) => { timers.set(call, now + ms); return () => { timers.delete(call); }; },
    randomToolId: () => ids[draws++] ?? draws.toString(16).padStart(32, "0"),
    report: (error) => { events.push(error); },
    reportPrevention: (result: string) => { events.push(result); },
    recordUsage: (sample: unknown) => { usage.push(sample); },
    start: async (context) => {
      const index = processes.length;
      const peer = fakeProcess(context, check, () => afterStop?.(index, context));
      processes.push(peer);
      if (beforeStart !== undefined) await beforeStart(index);
      return ok(peer.session);
    },
  };
  const manager = createAgyConversations({ ...options, ...limits }, deps);
  const submit = (messages: AnthropicMessage[], fields: object = {}) => {
    const res = response();
    const admitted = manager.submit("neon", { model: "agy:neon", max_tokens: 100, messages, tools, ...fields }, res.reply);
    return { ...res, admitted };
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [call, deadline] of [...timers.entries()].sort((a, b) => a[1] - b[1])) {
      if (deadline <= now && timers.delete(call)) call();
    }
  };
  const process = (slot = 0) => { const peer = processes[slot]; assert.ok(peer); return peer; };
  return { submit, advance, process, processes, manager, events, usage };
};

const fakeProcess = (ctx: Parameters<AgyConversationDeps["start"]>[0], checkControls: Check = async () => ok(undefined),
  afterStop?: () => Promise<void> | undefined) => {
  const prompts: string[] = [];
  const operations: string[] = [];
  const sessionOwner = {};
  const turns: ReturnType<typeof deferred<Awaited<ReturnType<AgySession["prompt"]>>>>[] = [];
  let reqId = 0;
  const session: AgySession & { checkControls: Check } = {
    checkControls,
    bridgeName: "ssabcdefghijklmnop",
    prompt: (prompt) => { prompts.push(prompt); const run = deferred<Awaited<ReturnType<AgySession["prompt"]>>>(); turns.push(run); return run.promise; },
    cancel: () => { operations.push("cancel"); return ok(undefined); },
    revoke: () => {},
    stop: async () => { operations.push("stop"); await afterStop?.(); },
  };
  const call = (opts: { closeOnAnswer?: boolean; name?: string } = {}) => {
    const answers: AgyMcpToolResult[] = [];
    let open = true;
    const post: AgyMcpCall = { name: opts.name ?? "Read", input: {}, session: sessionOwner, requestId: ++reqId, isOpen: () => open,
      answer: (item) => { if (!open || opts.closeOnAnswer === true) return false; open = false; answers.push(item); return true; } };
    const turn = ctx.currentTurn();
    assert.ok(turn);
    const held = turn.hold(post);
    return { held, answers, lose: () => { open = false; turn.lost(post, false); }, close: () => { open = false; }, post };
  };
  const updateText = (text: string) => ctx.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  const end = (reason: "end_turn" | "cancelled" = "end_turn", usage?: Record<string, unknown>) =>
    turns.at(-1)?.resolve(ok({ stopReason: reason, ...(usage === undefined ? {} : { usage }) }));
  return { ctx, session, prompts, operations, call, updateText, end,
    fail: () => turns.at(-1)?.resolve(err("agy_error")) };
};

const response = () => {
  const future = new AbortController();
  const deltas: string[] = [];
  const uses: AgyToolUse[] = [];
  const ends: string[] = [];
  const failures: string[] = [];
  const details: (string | undefined)[] = [];
  let open = false;
  const reply: AgyConversationReply = { signal: future.signal, streamOpen: () => open, text: (text) => { open = true; deltas.push(text); },
    tools: (items) => { uses.push(...items); }, end: (reply) => { ends.push(reply.stopReason); },
    fail: (error, detail) => { failures.push(error); details.push(detail); } };
  return { reply, deltas, uses, ends, failures, details, disconnect: () => future.abort() };
};

const begin = async (r: ReturnType<typeof rig>) => {
  const input = [user("read these files")];
  const res = r.submit(input);
  assert.ok(res.admitted.ok);
  await tick();
  return { input, res, peer: r.process() };
};

const holdTwo = async (r: ReturnType<typeof rig>) => {
  const start = await begin(r);
  const first = start.peer.call();
  const second = start.peer.call();
  r.advance(10);
  await tick();
  const ids = start.res.uses.map(({ id }) => id);
  assert.equal(ids.length, 2);
  const [a, b] = ids;
  assert.ok(a && b && a !== b);
  return { ...start, first, second, a, b, history: [...start.input, assistant(start.res.uses)] };
};

it("does not send a prompt after the client leaves during its control check", async () => {
  const gate = deferred<ReturnType<typeof ok<void>>>();
  const r = rig({}, [], undefined, () => gate.promise);
  const { peer, res } = await begin(r);
  res.disconnect();
  gate.resolve(ok(undefined));
  await tick();
  assert.deepEqual(peer.prompts, []);
  assert.ok(peer.operations.includes("stop"));
});

it("stops the process if the client leaves while the tool window is open", async () => {
  const r = rig();
  const { peer, res } = await begin(r);
  assert.ok(peer.call().held.ok);

  res.disconnect();
  r.advance(10);
  await tick();

  assert.deepEqual(peer.operations, ["cancel", "stop"]);
  assert.deepEqual(res.uses, []);
});

it("does not send tool calls after the client leaves during their control check", async () => {
  const gate = deferred<ReturnType<typeof ok<void>>>();
  const r = rig({}, [], undefined, (phase) => typeof phase === "string" ? Promise.resolve(ok(undefined)) : gate.promise);
  const { peer, res } = await begin(r);
  assert.ok(peer.call().held.ok);
  r.advance(10);

  res.disconnect();
  gate.resolve(ok(undefined));
  await tick();

  assert.deepEqual(peer.operations, ["cancel", "stop"]);
  assert.deepEqual(res.uses, []);
});

it("does not answer tool calls after the client leaves during the result control check", async () => {
  const gate = deferred<ReturnType<typeof ok<void>>>();
  const r = rig({}, [], undefined, (phase) => phase === "answer" ? gate.promise : Promise.resolve(ok(undefined)));
  const h = await holdTwo(r);
  const next = r.submit([...h.history, user([result(h.a), result(h.b)])]);
  assert.ok(next.admitted.ok);

  next.disconnect();
  gate.resolve(ok(undefined));
  await tick();

  assert.deepEqual(h.peer.operations, ["cancel", "stop"]);
  assert.deepEqual([h.first.answers, h.second.answers], [[], []]);
});

it("retains the text sent during a release check in the held history", async () => {
  const gate = deferred<ReturnType<typeof ok<void>>>();
  const r = rig({}, [], undefined, (phase) => typeof phase === "string" ? Promise.resolve(ok(undefined)) : gate.promise);
  const { peer, res, input } = await begin(r);
  assert.ok(peer.call().held.ok);
  r.advance(10);
  peer.updateText("text between release and check");
  assert.equal(res.uses.length, 0);
  gate.resolve(ok(undefined));
  await tick();
  const id = res.uses[0]?.id;
  assert.ok(id);
  assert.deepEqual(res.deltas, ["text between release and check"]);
  const next = r.submit([...input, assistant([{ type: "text", text: res.deltas.join("") }, ...res.uses]), user([result(id)])]);
  assert.ok(next.admitted.ok);
});

it("consumes admitted results and refuses the same request while their check waits", async () => {
  const gate = deferred<ReturnType<typeof ok<void>>>();
  const r = rig({}, [], undefined, (phase) => phase === "answer" ? gate.promise : Promise.resolve(ok(undefined)));
  const h = await holdTwo(r);
  const messages = [...h.history, user([result(h.a), result(h.b)])];
  const next = r.submit(messages);
  assert.ok(next.admitted.ok);
  assert.deepEqual(h.first.answers, []);
  assert.deepEqual(r.submit(messages).admitted, err("conversation_busy"));
  h.first.lose();
  gate.resolve(ok(undefined));
  await tick();
  assert.deepEqual(h.second.answers, []);
  assert.deepEqual(next.failures, ["result_not_used"]);
});

it("gives agy a full silence interval after Claude Code returns held results", async () => {
  const r = rig({ streamIdleTimeoutMs: 300_000, requestTimeoutMs: 600_000 });
  const h = await holdTwo(r);
  r.advance(145_000);
  const next = r.submit([...h.history, user([result(h.a), result(h.b)])]);
  assert.ok(next.admitted.ok);
  await tick();
  r.advance(155_000);
  assert.deepEqual(next.failures, []);
  r.advance(144_999);
  assert.deepEqual(next.failures, []);
  r.advance(1);
  assert.deepEqual(next.failures, ["stream_idle"]);
});

it("does not restart the silence timer on an update while held", async () => {
  const r = rig();
  const h = await holdTwo(r);
  h.peer.updateText("held text");
  r.advance(201);
  const next = r.submit([...h.history, user([result(h.a), result(h.b)])]);
  assert.ok(next.admitted.ok);
  await tick();
  h.peer.end();
  await tick();
  assert.deepEqual(next.deltas, ["held text"]);
  assert.deepEqual(next.ends, ["end_turn"]);
  assert.deepEqual(r.events, []);
});

for (const blocked of ["prompt", "release", "answer"] as const) {
  it(`enforces the turn deadline while the ${blocked} control check waits`, async () => {
    const gate = deferred<ReturnType<typeof ok<void>>>();
    const check: Check = (phase) => (typeof phase === "string" ? phase : "release") === blocked
      ? gate.promise : Promise.resolve(ok(undefined));
    const r = rig({ requestTimeoutMs: 100, streamIdleTimeoutMs: 400 }, [], undefined, check);
    const { peer, res, input } = await begin(r);
    const call = blocked === "prompt" ? undefined : peer.call();
    if (call !== undefined) { assert.ok(call.held.ok); r.advance(10); await tick(); }
    let reply = res;
    if (blocked === "answer") {
      const id = res.uses[0]?.id;
      assert.ok(id);
      reply = r.submit([...input, assistant(res.uses), user([result(id)])]);
    }
    assert.ok(reply.admitted.ok);
    r.advance(100);
    assert.deepEqual(reply.failures, ["turn_timeout"]);
    gate.resolve(ok(undefined));
    await tick();
    assert.deepEqual(reply.uses, []);
    assert.deepEqual(call?.answers ?? [], []);
    assert.equal(peer.prompts.length, blocked === "prompt" ? 0 : 1);
    assert.deepEqual(peer.operations, ["cancel", "stop"]);
  });
}

it("answers a whole ordered batch once and resumes the same prompt", async () => {
  const r = rig();
  const h = await holdTwo(r);
  assert.match(h.a, /^toolu_agy_[0-9a-f]{32}$/);
  assert.deepEqual(r.submit(h.input).admitted, err("conversation_busy"));
  h.peer.updateText("buffered");
  const next = [...h.history, user([result(h.a), result(h.b, [{ type: "text", text: "failed" }], true)]), user("separate reminder")];
  const res = r.submit(next);
  assert.ok(res.admitted.ok);
  await tick();
  assert.deepEqual(h.first.answers, [{ isError: false, content: [{ type: "text", text: "answer" }] }]);
  assert.deepEqual(h.second.answers, [{ isError: true, content: [{ type: "text", text: "failed" },
    { type: "text", text: "Additional user text follows:\nseparate reminder" }] }]);
  assert.equal(h.peer.prompts.length, 1);
  assert.deepEqual(r.submit(h.input).admitted, err("conversation_busy"));
  assert.deepEqual(res.deltas, ["buffered"]);
  assert.deepEqual(r.submit(next).admitted, err("result_not_used"));
  h.peer.end();
  await tick();
  assert.deepEqual(res.ends, ["end_turn"]);
});

it("gives each result to its own call when Claude Code sends the results in the order in which the tools end", async () => {
  const r = rig();
  const h = await holdTwo(r);
  const res = r.submit([...h.history, user([result(h.b, "second"), result(h.a, "first")]), user("separate reminder")]);
  assert.ok(res.admitted.ok);
  await tick();
  assert.deepEqual(h.first.answers, [{ isError: false, content: [{ type: "text", text: "first" }] }]);
  assert.deepEqual(h.second.answers, [{ isError: false, content: [{ type: "text", text: "second" },
    { type: "text", text: "Additional user text follows:\nseparate reminder" }] }]);
  h.peer.end();
  await tick();
  assert.deepEqual(res.ends, ["end_turn"]);
});

const changedInputs = [
  ["tool list", { tools: [...tools, { name: "Grep", input_schema: { type: "object" } }] }, "tool_list_changed"],
  ["system text", { system: "different" }, "system_text_changed"],
] as const;

for (const scenario of ["missing", "duplicate", "extra", "foreign", "extra foreign", "shape", "media", "size", "closed", "tools", "tool list", "system"] as const) {
  it(`answers no POST when the batch has a ${scenario} failure`, async () => {
    const r = rig();
    const h = await holdTwo(r);
    let blocks = [result(h.a), result(h.b)];
    let fields: object = {};
    let code = "tool_results_mismatch";
    switch (scenario) {
      case "missing": blocks.pop(); break;
      case "duplicate": blocks = [result(h.a), result(h.a)]; break;
      case "extra": blocks.push(result(h.a)); break;
      case "foreign": blocks = [result(h.a), result("toolu_agy_foreign")]; code = "result_not_used"; break;
      case "extra foreign": blocks.push(result("toolu_agy_foreign")); code = "result_not_used"; break;
      case "shape": blocks = [result(h.a), result(h.b, 19)]; break;
      case "media": blocks = [result(h.a), result(h.b, [{ type: "document" }])]; break;
      case "size": blocks = [result(h.a), result(h.b, "x".repeat(1_048_576))]; code = "tool_result_too_large"; break;
      case "closed": h.second.close(); code = "result_not_used"; break;
      case "tools": fields = { tool_choice: { type: "none" } }; code = "tool_list_changed"; break;
      case "tool list": [, fields, code] = changedInputs[0]; break;
      case "system": [, fields, code] = changedInputs[1]; break;
    }
    assert.deepEqual(r.submit([...h.history, user(blocks), user("another message")], fields).admitted, err(code));
    assert.deepEqual([h.first.answers, h.second.answers, h.peer.operations], [[], [], ["cancel", "stop"]]);
    assert.deepEqual(r.submit([...h.history, user([result(h.a), result(h.b)])]).admitted, err("result_not_used"));
  });
}

for (const [label, fields, code] of changedInputs) {
  it(`refuses to reuse an idle session after a change to the ${label}`, async () => {
    const r = rig();
    const { peer, input, res } = await begin(r);
    peer.updateText("first reply");
    peer.end();
    await tick();
    assert.deepEqual(res.ends, ["end_turn"]);
    const followUp = [...input, assistant("first reply"), user("next question")];
    assert.deepEqual(r.submit(followUp, fields).admitted, err(code));
    assert.equal(peer.prompts.length, 1);
    assert.equal(r.processes.length, 1);
    assert.deepEqual(peer.operations, ["stop"]);
  });
}

it("refuses an orphan result anywhere in the new turn, even after a restart", async () => {
  const r = rig();
  const orphan = result("toolu_agy_missing");
  assert.deepEqual(r.submit([user([orphan]), user("reminder")]).admitted, err("result_not_used"));
  assert.deepEqual(r.submit([{ role: "system", content: [orphan] }, user("reminder")]).admitted, err("result_not_used"));
  assert.equal(r.processes.length, 0);
  assert.ok(r.submit([user([orphan]), assistant("old reply"), user("new request")]).admitted.ok);
  await tick();
  assert.equal(r.processes.length, 1);
});

it("does not answer a live call from a different history", async () => {
  const r = rig();
  const h = await holdTwo(r);
  assert.deepEqual(r.submit([user("other history"), ...h.history.slice(1), user([result(h.a), result(h.b)])]).admitted, err("result_not_used"));
  assert.deepEqual(h.first.answers, []);
  assert.ok(r.submit([...h.history, user([result(h.a), result(h.b)])]).admitted.ok);
});

it("fails closed on the second outgoing id collision", async () => {
  const r = rig({}, Array(3).fill("0".repeat(32)));
  const { peer, res } = await begin(r);
  peer.call();
  assert.deepEqual(peer.call().held, err("tool_id_collision"));
  assert.deepEqual(res.failures, ["tool_id_collision"]);
  assert.deepEqual(res.uses, []);
});

it("stops a conversation on a lost POST or late parallel call", async () => {
  const r = rig();
  const h = await holdTwo(r);
  h.first.lose();
  assert.deepEqual(h.peer.operations, ["cancel", "stop"]);
  assert.deepEqual(h.res.failures, []);
  assert.deepEqual(r.submit([...h.history, user([result(h.a), result(h.b)])]).admitted, err("result_not_used"));
  const second = rig();
  const next = await holdTwo(second);
  assert.deepEqual(next.peer.call().held, err("late_tool_call"));
  assert.deepEqual(next.peer.operations, ["cancel", "stop"]);
});

it("logs an exit while held without another reply error", async () => {
  const r = rig();
  const h = await holdTwo(r);
  h.peer.ctx.onFailure("process_exited");
  assert.deepEqual(r.events, ["process_exited"]);
  assert.deepEqual(h.res.failures, []);
  assert.deepEqual(r.submit([...h.history, user([result(h.a), result(h.b)])]).admitted, err("result_not_used"));
});

it("reuses a clean cancel only with the exact prior history and streamed text", async () => {
  const r = rig();
  const { res, input, peer } = await begin(r);
  peer.updateText("partial");
  res.disconnect();
  assert.deepEqual(peer.operations, ["cancel"]);
  peer.end("cancelled");
  await tick();
  assert.ok(r.submit([...input, assistant("partial"), user("next"), user("reminder")]).admitted.ok);
  await tick();
  assert.equal(peer.prompts[1], "next\nreminder");
  assert.equal(r.processes.length, 1);
});

it("locks the resumed history without blocking another conversation after a clean cancel", async () => {
  const r = rig();
  const { res, input, peer } = await begin(r);
  peer.updateText("partial");
  res.disconnect();
  peer.end("cancelled");
  await tick();
  assert.ok(r.submit([...input, user("next")]).admitted.ok);
  assert.deepEqual(r.submit(input).admitted, err("conversation_busy"));
  assert.deepEqual(r.submit([...input, assistant("partial"), user("retry")]).admitted, err("conversation_busy"));
  assert.ok(r.submit([user("independent question")]).admitted.ok);
  await tick();
  assert.equal(peer.prompts[1], "next");
  assert.equal(r.processes.length, 2);
});

it("starts a new process if a cancel follow-up contains more than user text", async () => {
  const r = rig();
  const { res, input, peer } = await begin(r);
  res.disconnect();
  peer.end("cancelled");
  await tick();
  assert.ok(r.submit([...input, { role: "system", content: "new system message" }, user("next")]).admitted.ok);
  await tick();
  assert.equal(peer.prompts.length, 1);
  assert.equal(r.processes.length, 2);
});

it("does not trust an old bridge ID when an update names a different tool", async () => {
  const r = rig();
  const { peer, res } = await begin(r);
  const update = { toolCallId: "peer-id", status: "in_progress" };
  peer.ctx.onUpdate({ ...update, sessionUpdate: "tool_call", name: "mcp_ssabcdefghijklmnop_Read" });
  peer.ctx.onUpdate({ ...update, sessionUpdate: "tool_call_update", name: "not-the-bridge" });
  assert.deepEqual(res.failures, ["builtin_tool_blocked"]);
});

it("stops when ACP reports a failed bridge call while its POST is open", async () => {
  const r = rig();
  const h = await holdTwo(r);
  h.peer.ctx.onUpdate({ sessionUpdate: "tool_call", toolCallId: "peer-id", name: "mcp_ssabcdefghijklmnop_Read" });
  h.peer.ctx.onUpdate({ sessionUpdate: "tool_call_update", toolCallId: "peer-id", status: "failed" });
  assert.deepEqual(h.peer.operations, ["cancel", "stop"]);
  assert.deepEqual(h.first.answers, []);
});

it("does not replay a consumed call when an MCP write or ACP prompt fails", async () => {
  const r = rig();
  const { peer, res, input } = await begin(r);
  peer.call({ closeOnAnswer: true });
  r.advance(10);
  await tick();
  const id = res.uses[0]?.id;
  assert.ok(id);
  const continuation = [...input, assistant(res.uses), user([result(id)])];
  const next = r.submit(continuation);
  await tick();
  assert.deepEqual(next.failures, ["process_exited"]);
  assert.deepEqual(r.submit(continuation).admitted, err("result_not_used"));

  const other = rig();
  const h = await holdTwo(other);
  const accepted = other.submit([...h.history, user([result(h.a), result(h.b)])]);
  h.peer.fail();
  await tick();
  assert.deepEqual(accepted.failures, ["agy_error"]);
  assert.deepEqual(other.submit([...h.history, user([result(h.a), result(h.b)])]).admitted, err("result_not_used"));
});

it("stops a process when cancel grace expires", async () => {
  const r = rig();
  const { res, peer } = await begin(r);
  res.disconnect();
  r.advance(4999);
  assert.deepEqual(peer.operations, ["cancel"]);
  r.advance(1);
  assert.deepEqual(peer.operations, ["cancel", "stop"]);
});

it("evicts the oldest of two idle processes", async () => {
  const r = rig();
  for (const [index, name] of ["one", "two"].entries()) {
    assert.ok(r.submit([user(name)]).admitted.ok);
    await tick();
    r.process(index).end();
    await tick();
    r.advance(10);
  }
  assert.ok(r.submit([user("three")]).admitted.ok);
  await tick();
  assert.deepEqual([r.process(0).operations, r.process(1).operations], [["stop"], []]);
});

for (const cleanCancel of [false, true]) {
  it(`refuses ambiguous history after two ${cleanCancel ? "clean cancels" : "completed turns"}`, async () => {
    const r = rig();
    const input = [user("start")];
    for (const index of [0, 1]) {
      const res = r.submit(input);
      assert.ok(res.admitted.ok);
      await tick();
      const peer = r.process(index);
      peer.updateText("same reply");
      if (cleanCancel) res.disconnect();
      peer.end(cleanCancel ? "cancelled" : "end_turn");
      await tick();
    }
    const followUp = [...input, assistant("same reply"), user("next")];
    assert.deepEqual(r.submit(followUp).admitted, err("conversation_busy"));
    const operations = cleanCancel ? ["cancel", "stop"] : ["stop"];
    assert.deepEqual(r.processes.map((peer) => peer.operations), [operations, operations]);
    await tick();
    assert.ok(r.submit(followUp).admitted.ok);
    await tick();
    assert.equal(r.processes.length, 3);
    assert.match(r.process(2).prompts.join(""), /same reply/);
  });
}

it("evicts an idle process but never a held one", async () => {
  const r = rig({ maxLiveProcesses: 1 });
  const h = await holdTwo(r);
  assert.deepEqual(r.submit([user("other conversation")]).admitted, err("process_cap"));
  assert.ok(r.submit([...h.history, user([result(h.a), result(h.b)])]).admitted.ok);
  h.peer.end();
  await tick();
  assert.ok(r.submit([user("other conversation")]).admitted.ok);
  await tick();
  assert.deepEqual(h.peer.operations, ["stop"]);
  assert.equal(r.processes.length, 2);
});

it("checks new IDs against recently consumed IDs", async () => {
  const first = "0".repeat(32);
  const second = "1".repeat(32);
  const r = rig({}, [first, second, first, second]);
  const h = await holdTwo(r);
  const res = r.submit([...h.history, user([result(h.a), result(h.b)])]);
  assert.ok(res.admitted.ok);
  await tick();
  assert.deepEqual(h.peer.call().held, err("tool_id_collision"));
  assert.deepEqual(res.failures, ["tool_id_collision"]);
  assert.deepEqual(res.uses, []);
});

it("keeps a held prompt in the active cap and enforces its total deadline", async () => {
  const r = rig({ maxActivePrompts: 1, requestTimeoutMs: 50 });
  const h = await holdTwo(r);
  assert.deepEqual(r.submit([user("other conversation")]).admitted, err("busy"));
  r.advance(40);
  assert.deepEqual(r.events, ["turn_timeout"]);
  assert.deepEqual(h.res.failures, []);
  assert.deepEqual(r.submit([...h.history, user([result(h.a), result(h.b)])]).admitted, err("result_not_used"));
});

it("starts distinct conversations in parallel within the active prompt limit", async () => {
  const gate = deferred<void>();
  const r = rig({ maxLiveProcesses: 3 }, [], () => gate.promise);
  assert.ok(r.submit([user("first conversation")]).admitted.ok);
  assert.ok(r.submit([user("second conversation")]).admitted.ok);
  assert.deepEqual(r.submit([user("third conversation")]).admitted, err("busy"));
  await tick();
  assert.deepEqual(r.processes.map((peer) => peer.prompts.length), [0, 0]);
  gate.resolve(undefined);
  await tick();
  assert.deepEqual(r.processes.map((peer) => peer.prompts.length), [1, 1]);
});

it("refuses a parallel start with the same history", async () => {
  const r = rig();
  const input = [user("same conversation")];
  assert.ok(r.submit(input).admitted.ok);
  assert.deepEqual(r.submit(input).admitted, err("conversation_busy"));
  await tick();
  assert.equal(r.processes.length, 1);
});

it("reserves distinct idle processes before two same-tick starts wait for cleanup", async () => {
  const cleanups = [deferred<void>(), deferred<void>()];
  const r = rig({ maxActivePrompts: 3, maxConversations: 5 }, [], undefined, undefined, (index) =>
    cleanups[index]?.promise ?? Promise.resolve());
  const first = await begin(r);
  assert.ok(r.submit([user("second conversation")]).admitted.ok);
  await tick();
  for (const peer of r.processes) { peer.updateText("done"); peer.end(); }
  await tick();

  assert.ok(r.submit([user("replace first")]).admitted.ok);
  assert.ok(r.submit([user("replace second")]).admitted.ok);
  assert.deepEqual(r.submit([...first.input, assistant("done"), user("next")]).admitted, err("process_cap"));
  await tick();
  assert.deepEqual(r.processes.map((peer) => peer.operations), [["stop"], ["stop"]]);
  cleanups[1]?.resolve(undefined);
  await tick();
  assert.equal(r.processes.length, 3);
  assert.match(r.process(2).prompts.join(""), /replace second/);
  cleanups[0]?.resolve(undefined);
  await tick();
  assert.equal(r.processes.length, 4);
  assert.match(r.process(3).prompts.join(""), /replace first/);
});

it("counts a stopped slot against the process cap until its group is gone", async () => {
  const released = deferred<void>();
  const r = rig({ maxLiveProcesses: 1 }, [], undefined, undefined, async (_index, context) => {
    context.retainUntil(released.promise);
  });
  const { peer } = await begin(r);
  peer.ctx.onFailure("turn_timeout");
  await tick();
  const input = [user("new conversation")];
  assert.deepEqual(r.submit(input).admitted, err("process_cap"));
  released.resolve(undefined);
  await tick();
  assert.ok(r.submit(input).admitted.ok);
  await tick();
  assert.equal(r.processes.length, 2);
});

it("refuses an eviction that retains its slot and closes without waiting for release", async () => {
  const released = deferred<void>();
  const r = rig({ maxLiveProcesses: 1 }, [], undefined, undefined, async (_index, context) => {
    context.retainUntil(released.promise);
  });
  const { peer } = await begin(r);
  peer.end();
  await tick();
  const replacement = r.submit([user("replacement")]);
  assert.ok(replacement.admitted.ok);
  await tick();
  assert.deepEqual(replacement.failures, ["eviction_pending"]);
  assert.equal(r.processes.length, 1);
  let closed = false;
  void r.manager.close().then(() => { closed = true; });
  await tick();
  assert.equal(closed, true);
});

it("does not start a replacement when eviction cleanup fails", async () => {
  const r = rig({ maxLiveProcesses: 1 }, [], undefined, undefined, () => Promise.reject(new Error("cleanup failed")));
  const { peer } = await begin(r);
  peer.end();
  await tick();
  const replacement = r.submit([user("replacement")]);
  assert.ok(replacement.admitted.ok);
  await tick();
  assert.equal(r.processes.length, 1);
  assert.deepEqual(replacement.failures, ["eviction_pending"]);
});

it("ends an eviction wait at the start deadline and only retries after cleanup", async () => {
  const cleanup = deferred<void>();
  const r = rig({ maxLiveProcesses: 1 }, [], undefined, undefined, () => cleanup.promise);
  const { peer } = await begin(r);
  peer.end();
  await tick();
  const input = [user("replacement")];
  const replacement = r.submit(input);
  assert.ok(replacement.admitted.ok);
  await tick();
  r.advance(499);
  assert.deepEqual(replacement.failures, []);
  r.advance(1);
  assert.deepEqual(replacement.failures, ["eviction_pending"]);
  r.advance(30_000);
  assert.deepEqual(r.submit(input).admitted, err("process_cap"));
  cleanup.resolve(undefined);
  await tick();
  assert.equal(r.processes.length, 1);
  assert.ok(r.submit(input).admitted.ok);
  await tick();
  assert.equal(r.processes.length, 2);
});

it("delays new starts after a failed start without stopping a concurrent start", async () => {
  const fail = deferred<void>();
  const ready = deferred<void>();
  const r = rig({ maxLiveProcesses: 3, maxActivePrompts: 3 }, [], (index) => [fail.promise, ready.promise][index] ?? Promise.resolve());
  const first = r.submit([user("fails")]);
  const second = r.submit([user("works")]);
  assert.ok(first.admitted.ok && second.admitted.ok);
  await tick();
  r.process(0).ctx.onFailure("start_failed");
  assert.equal(r.process(0).ctx.signal.aborted, true);
  assert.equal(r.process(1).ctx.signal.aborted, false);
  fail.resolve(undefined);
  ready.resolve(undefined);
  await tick();
  assert.deepEqual(r.process(0).operations, ["stop"]);
  assert.deepEqual(first.failures, ["start_failed"]);
  assert.deepEqual(second.failures, []);
  assert.equal(r.process(1).prompts.length, 1);
  assert.deepEqual(r.submit([user("waits")]).admitted, err("start_failed"));
});

for (const shutdown of [true, false]) {
  it(`stops ${shutdown ? "both pending starts on shutdown" : "only the disconnected pending start"}`, async () => {
    const gate = deferred<void>();
    const r = rig({}, [], () => gate.promise);
    const first = r.submit([user("first")]);
    const second = r.submit([user("second")]);
    assert.ok(first.admitted.ok && second.admitted.ok);
    await tick();
    const closed = shutdown ? r.manager.close() : undefined;
    if (!shutdown) first.disconnect();
    assert.deepEqual(r.processes.map((peer) => peer.ctx.signal.aborted), [true, shutdown]);
    gate.resolve(undefined);
    await tick();
    assert.deepEqual(r.processes.map((peer) => peer.operations), [["stop"], shutdown ? ["stop"] : []]);
    assert.deepEqual(r.processes.map((peer) => peer.prompts.length), [0, shutdown ? 0 : 1]);
    await closed;
  });
}

it("refuses a start at its deadline before dispatch and bounds the retry delay", async () => {
  const r = rig();
  const input = [user("start")];
  const res = r.submit(input);
  r.advance(500);
  await tick();
  assert.deepEqual(res.failures, ["start_timeout"]);
  assert.equal(r.processes.length, 0);
  r.advance(29_999);
  assert.deepEqual(r.submit(input).admitted, err("start_timeout"));
  r.advance(1);
  assert.ok(r.submit(input).admitted.ok);
  await tick();
  assert.equal(r.processes.length, 1);
});

it("reclaims a conversation slot after idle expiry without an error", async () => {
  const r = rig({ maxConversations: 1 });
  const { peer } = await begin(r);
  peer.end();
  await tick();
  r.advance(99);
  assert.deepEqual(r.submit([user("another prompt")]).admitted, err("conversation_cap"));
  r.advance(1);
  await tick();
  assert.deepEqual(peer.operations, ["stop"]);
  assert.deepEqual(r.events, []);
  assert.ok(r.submit([user("another prompt")]).admitted.ok);
  await tick();
  assert.equal(r.processes.length, 2);
});

it("fails a full parallel call window before it sends any tools", async () => {
  const r = rig({ maxHeldCalls: 1 });
  const { peer, res } = await begin(r);
  const first = peer.call();
  assert.ok(first.held.ok);
  assert.deepEqual(peer.call().held, err("too_many_tool_calls"));
  r.advance(10);
  assert.deepEqual(first.answers, []);
  assert.deepEqual(res.uses, []);
  assert.deepEqual(res.failures, ["too_many_tool_calls"]);
  assert.deepEqual(peer.operations, ["cancel", "stop"]);
});

it("enforces the silence limit and shuts down without accepting new work", async () => {
  const r = rig();
  const { peer, res } = await begin(r);
  r.advance(199);
  peer.ctx.onUpdate({ sessionUpdate: "plan" });
  r.advance(199);
  assert.deepEqual(res.failures, []);
  r.advance(1);
  assert.deepEqual(res.failures, ["stream_idle"]);
  await r.manager.close();
  assert.deepEqual(r.submit([user("after close")]).admitted, err("relay_shutting_down"));
});

it("stops the process and ends normally when output crosses the token cap", async () => {
  const r = rig();
  const res = r.submit([user("short reply")], { max_tokens: 2 });
  await tick();
  const peer = r.process();
  peer.updateText("ééééé");
  assert.deepEqual(res.deltas, ["éééé"]);
  assert.deepEqual(res.ends, ["max_tokens"]);
  assert.deepEqual(res.failures, []);
  assert.deepEqual(peer.operations, ["cancel", "stop"]);
});

it("ends with max_tokens when reported output exceeds max_tokens", async () => {
  const r = rig();
  const res = r.submit([user("report usage")], { max_tokens: 100 });
  assert.ok(res.admitted.ok);
  await tick();
  const peer = r.process();

  peer.ctx.onUpdate({ sessionUpdate: "usage_update", usage: { inputTokens: 1, outputTokens: 100 } });
  assert.deepEqual(res.ends, []);
  peer.ctx.onUpdate({ sessionUpdate: "usage_update", usage: { inputTokens: 1, outputTokens: 101 } });

  assert.deepEqual(res.ends, ["max_tokens"]);
  assert.deepEqual(res.failures, []);
  assert.deepEqual(peer.operations, ["cancel", "stop"]);
});

it("stops when the text buffer exceeds 64 KiB during a held call", async () => {
  const r = rig();
  const h = await holdTwo(r);

  h.peer.updateText("é".repeat(32_768));
  assert.deepEqual(h.peer.operations, []);
  h.peer.updateText("x");

  assert.deepEqual(r.events, ["acp_protocol"]);
  assert.deepEqual(h.peer.operations, ["cancel", "stop"]);
});

it("stops a held call when buffered text exceeds the remaining run output cap", async () => {
  const r = rig({ maxRunOutputTokens: 3 });
  const { peer, res, input } = await begin(r);
  peer.updateText("12345678");
  assert.ok(peer.call().held.ok);
  r.advance(10);
  await tick();
  const id = res.uses[0]?.id;
  assert.ok(id);

  peer.updateText("abcd");
  assert.deepEqual(peer.operations, []);
  peer.updateText("e");

  assert.deepEqual(peer.operations, ["cancel", "stop"]);
  assert.deepEqual(r.submit([...input, assistant([{ type: "text", text: "12345678" }, ...res.uses]),
    user([result(id)])]).admitted, err("result_not_used"));
});

it("gives the reply after a tool result only the remaining run output", async () => {
  const r = rig({ maxRunOutputTokens: 3 });
  const { peer, res, input } = await begin(r);
  peer.updateText("12345678");
  assert.ok(peer.call().held.ok);
  r.advance(10);
  await tick();
  const id = res.uses[0]?.id;
  assert.ok(id);
  const next = r.submit([...input, assistant([{ type: "text", text: "12345678" }, ...res.uses]), user([result(id)])]);
  assert.ok(next.admitted.ok);
  await tick();

  peer.updateText("abcdefgh");

  assert.deepEqual(res.deltas, ["12345678"]);
  assert.deepEqual(next.deltas, ["abcd"]);
  assert.deepEqual(next.ends, ["max_tokens"]);
});

it("keeps a complete reply when the counts at its end exceed max_tokens", async () => {
  const r = rig();
  const res = r.submit([user("short reply")], { max_tokens: 100 });
  await tick();
  const peer = r.process();
  peer.updateText("ready");
  peer.end("end_turn", { inputTokens: 10_733, outputTokens: 272, thoughtTokens: 266 });
  await tick();
  assert.deepEqual([res.deltas, res.ends, res.failures, peer.operations], [["ready"], ["end_turn"], [], []]);
});

for (const status of ["failed", "completed"]) {
  it(`continues the turn when agy reports a ${status} bridge call after its result`, async () => {
    const r = rig();
    const h = await holdTwo(r);
    const next = r.submit([...h.history, user([result(h.a, "no such file", true), result(h.b)])]);
    assert.ok(next.admitted.ok);
    await tick();
    h.peer.ctx.onUpdate({ sessionUpdate: "tool_call_update", toolCallId: "peer-id", name: "mcp_ssabcdefghijklmnop_Read", status });
    h.peer.updateText("done");
    h.peer.end();
    await tick();
    assert.deepEqual([next.ends, next.failures, h.peer.operations], [["end_turn"], [], []]);
  });
}

it("continues the turn when agy itself refuses the arguments of a bridge call", async () => {
  const r = rig();
  const { peer, res } = await begin(r);
  peer.ctx.onUpdate({ sessionUpdate: "tool_call", toolCallId: "peer-id", name: "mcp_ssabcdefghijklmnop_Read", status: "failed",
    rawOutput: "invalid arguments" });
  peer.updateText("done");
  peer.end();
  await tick();
  assert.deepEqual([res.ends, res.failures, peer.operations], [["end_turn"], [], []]);
});

it("gives the model detail to the user and permits a different start at once", async () => {
  const r = rig({}, [], async (index) => {
    if (index === 0) r.process().ctx.onFailure("model_unavailable", "agy does not offer the model.");
  });
  const { res, input } = await begin(r);
  assert.deepEqual(res.failures, ["model_unavailable"]);
  assert.deepEqual(res.details, ["agy does not offer the model."]);
  assert.ok(r.submit(input).admitted.ok);
});

it("keeps a held call when agy refuses the arguments of a parallel call", async () => {
  const r = rig();
  const { peer, res } = await begin(r);
  const name = "mcp_ssabcdefghijklmnop_Read";
  peer.ctx.onUpdate({ sessionUpdate: "tool_call", toolCallId: "good", name, status: "in_progress" });
  assert.ok(peer.call().held.ok);
  peer.ctx.onUpdate({ sessionUpdate: "tool_call", toolCallId: "bad", name, status: "failed" });
  r.advance(10);
  await tick();
  assert.deepEqual([res.uses.length, res.failures, peer.operations], [1, [], []]);
});

it("waits a bounded time for a parallel call that agy reported before the window closed", async () => {
  const report = (peer: ReturnType<ReturnType<typeof rig>["process"]>, toolCallId: string, status = "in_progress") =>
    peer.ctx.onUpdate({ sessionUpdate: "tool_call_update", toolCallId, name: "mcp_ssabcdefghijklmnop_Read", status });
  const r = rig();
  const { peer, res } = await begin(r);
  report(peer, "one");
  report(peer, "two");
  assert.ok(peer.call().held.ok);
  r.advance(10);
  await tick();
  assert.equal(res.uses.length, 0);
  assert.deepEqual(peer.ctx.permissionTools(), new Set(["Read"]));
  assert.ok(peer.call().held.ok);
  r.advance(10);
  await tick();
  assert.equal(res.uses.length, 2);

  const late = rig({ streamIdleTimeoutMs: 5_000, requestTimeoutMs: 10_000 });
  const start = await begin(late);
  report(start.peer, "one");
  report(start.peer, "two");
  assert.ok(start.peer.call().held.ok);
  late.advance(1_999);
  await tick();
  assert.equal(start.res.uses.length, 0);
  late.advance(10);
  await tick();
  assert.equal(start.res.uses.length, 1);
});

it("stops at the fifth distinct bridge call ID when maxHeldCalls is one", async () => {
  const r = rig({ maxHeldCalls: 1 });
  const { peer, res } = await begin(r);
  const reportCall = (toolCallId: string) => peer.ctx.onUpdate({ sessionUpdate: "tool_call", toolCallId,
    name: "mcp_ssabcdefghijklmnop_Read" });

  for (const id of ["one", "two", "three", "four"]) reportCall(id);
  assert.deepEqual(peer.operations, []);
  reportCall("five");

  assert.deepEqual(res.failures, ["too_many_tool_calls"]);
  assert.deepEqual(peer.operations, ["cancel", "stop"]);
});

it("rejects an unexpected cancelled stop reason", async () => {
  const r = rig();
  const { peer, res } = await begin(r);

  peer.end("cancelled");
  await tick();

  assert.deepEqual(res.failures, ["acp_protocol"]);
  assert.deepEqual(res.ends, []);
});

it("does not offer tool permissions while a call is held", async () => {
  const r = rig();
  const { peer, res } = await begin(r);
  assert.deepEqual(peer.ctx.permissionTools(), new Set(["Read"]));
  assert.ok(peer.call().held.ok);
  r.advance(10);
  await tick();
  assert.equal(res.uses.length, 1);

  assert.equal(peer.ctx.permissionTools(), undefined);
});

it("stops at once and reports only correlated refusal evidence", async () => {
  const r = rig();
  const { peer, res } = await begin(r);
  const notice = "tool call denied by pre-tool hook: Subswitch refused this agy tool (bridge ssabcdefghijklmnop).";
  peer.ctx.onPermissionRejected("peer-call");
  assert.deepEqual(peer.operations, ["cancel", "stop"]);
  peer.ctx.onUpdate({ sessionUpdate: "tool_call_update", toolCallId: "other-call", status: "completed" });
  peer.ctx.onUpdate({ sessionUpdate: "tool_call_update", toolCallId: "peer-call", status: "failed", rawOutput: notice });
  await tick();
  assert.deepEqual(res.failures, ["builtin_tool_blocked"]);
  assert.deepEqual(r.events, ["builtin_tool_blocked", "refused_by_agy"]);
});

for (const kind of ["command", "unsandboxed", "read_url", "execute_url", "read", "write", "search_web", "generate_image",
  "invoke_subagent", "schedule", "manage_task", "ask_question", "send_message", "mcp_other_Read", "other"]) {
  it(`stops at the first ${kind} call and does not infer prevention from silence`, async () => {
    const r = rig();
    const { peer, res } = await begin(r);
    peer.ctx.onUpdate({ sessionUpdate: "tool_call", toolCallId: "call", kind, name: kind, rawInput: { toolName: "mcp_ssabcdefghijklmnop_Read" } });
    assert.deepEqual(peer.operations, ["cancel", "stop"]);
    assert.deepEqual(res.failures, ["builtin_tool_blocked"]);
    await tick();
    assert.deepEqual(r.events, ["builtin_tool_blocked", "prevention_unknown"]);
  });
}

const blockLate = (peer: ReturnType<typeof fakeProcess>): void => {
  peer.updateText("part");
  peer.ctx.onUpdate({ sessionUpdate: "tool_call", toolCallId: "late", name: "search_web" });
};
it("answers the repeat of a request that failed in an open stream without a new process", async () => {
  const r = rig();
  const { peer, res, input } = await begin(r);
  blockLate(peer);
  assert.deepEqual(res.failures, ["builtin_tool_blocked"]);
  for (const elapsed of [0, 59_999]) {
    r.advance(elapsed);
    assert.deepEqual(r.submit(input, { stream: false, max_tokens: 50 }).admitted, err("builtin_tool_blocked"));
  }
  assert.equal(r.processes.length, 1);
  assert.ok(r.submit([...input, user("next")], { stream: true }).admitted.ok);
  await tick();
  assert.equal(r.processes.length, 2);
});

it("gives the first reason to the repeat of a failed tool result request", async () => {
  const r = rig();
  const { peer, history, a, b } = await holdTwo(r);
  const messages = [...history, user([result(a), result(b)])];
  const res = r.submit(messages);
  assert.ok(res.admitted.ok);
  await tick();
  blockLate(peer);
  assert.deepEqual(res.failures, ["builtin_tool_blocked"]);
  assert.deepEqual(r.submit(messages, { stream: false }).admitted, err("builtin_tool_blocked"));
  assert.equal(r.processes.length, 1);
});

for (const [label, late, change, wait] of [
  ["a new stream request", true, { stream: true }, 0],
  ["different system text", true, { system: "other" }, 0],
  ["a different tool list", true, { tools: [] }, 0],
  ["a different model", true, {}, 0],
  ["a request after 60 s", true, {}, 60_000],
  ["a request that failed before its stream opened", false, {}, 0],
] as const) {
  it(`starts a new process for ${label}`, async () => {
    const r = rig();
    const { peer, input } = await begin(r);
    if (late) peer.updateText("part");
    peer.ctx.onUpdate({ sessionUpdate: "tool_call", toolCallId: "late", name: "search_web" });
    await tick();
    r.advance(wait);
    const repeat = { model: "agy:neon", max_tokens: 100, messages: input, tools, stream: false, ...change };
    assert.ok(r.manager.submit(label === "a different model" ? "carbon" : "neon", repeat, response().reply).ok);
    await tick();
    assert.equal(r.processes.length, 2);
  });
}

it("gives no old error after a new stream request starts the same work", async () => {
  const r = rig();
  const { peer, input } = await begin(r);
  blockLate(peer);
  await tick();
  assert.ok(r.submit(input, { stream: true }).admitted.ok);
  await tick();
  assert.deepEqual(r.submit(input, { stream: false }).admitted, err("conversation_busy"));
  r.process(1).end();
  await tick();
  assert.ok(r.submit(input, { stream: false }).admitted.ok);
  await tick();
  assert.equal(r.processes.length, 3);
});

it("keeps at most one failed request for each permitted conversation", async () => {
  const r = rig({ maxConversations: 1 });
  for (const [i, text] of ["first", "second"].entries()) {
    assert.ok(r.submit([user(text)]).admitted.ok);
    await tick();
    blockLate(r.process(i));
    await tick();
  }
  assert.deepEqual(r.submit([user("second")], { stream: false }).admitted, err("builtin_tool_blocked"));
  assert.ok(r.submit([user("first")], { stream: false }).admitted.ok);
});

const WRAPPER = { ServerName: "ssabcdefghijklmnop", ToolName: "Read", Arguments: {}, toolSummary: "Read" };
it("accepts the wrapper form of a bridge call and its later updates", async () => {
  const r = rig();
  const { peer, res } = await begin(r);
  const call = { toolCallId: "call", name: "call_mcp_tool", args: WRAPPER, rawInput: WRAPPER };
  for (const [sessionUpdate, status] of [["tool_call", "in_progress"], ["tool_call_update", "pending"], ["tool_call_update", "in_progress"]]) {
    peer.ctx.onUpdate({ ...call, sessionUpdate, status });
  }
  peer.ctx.onUpdate({ sessionUpdate: "tool_call_update", toolCallId: "call", status: "in_progress" });
  assert.deepEqual([peer.operations, res.failures], [[], []]);
});

for (const [label, args, rawInput] of [
  ["a different server", { ...WRAPPER, ServerName: "other" }, undefined],
  ["a tool that is not offered", { ...WRAPPER, ToolName: "Write" }, undefined],
  ["an extra field", { ...WRAPPER, CommandLine: "true" }, undefined],
  ["no input", undefined, undefined],
  ["two different inputs", WRAPPER, { ...WRAPPER, ServerName: "other" }],
] as const) it(`stops at the wrapper form with ${label}`, async () => {
  const r = rig();
  const { peer, res } = await begin(r);
  peer.ctx.onUpdate({ sessionUpdate: "tool_call", toolCallId: "call", name: "call_mcp_tool",
    ...(args === undefined ? {} : { args }), ...(rawInput === undefined ? {} : { rawInput }) });
  assert.deepEqual(peer.operations, ["cancel", "stop"]);
  assert.deepEqual(res.failures, ["builtin_tool_blocked"]);
});

const DENIED = "tool call denied by pre-tool hook: ";
const BRIDGE_NAME = "ssabcdefghijklmnop";
const contentOf = (text: string) => [{ type: "content", content: { type: "text", text } }];
for (const [label, output, result] of [
  ["a refusal in both recorded fields", { rawOutput: DENIED + agyHookRefusal("tool", BRIDGE_NAME), content: contentOf(DENIED + agyHookRefusal("tool", BRIDGE_NAME)) }, "refused_by_agy"],
  ["a refusal in the content only", { content: contentOf(DENIED + agyHookRefusal("tool", BRIDGE_NAME)) }, "refused_by_agy"],
  ["a refusal of a wrong session folder", { rawOutput: DENIED + agyHookRefusal("session", BRIDGE_NAME) }, "refused_by_agy"],
  ["the bridge of a different session", { rawOutput: DENIED + agyHookRefusal("tool", "sszzzzzzzzzzzzzzzz") }, "prevention_unknown"],
  ["no bridge name", { rawOutput: DENIED + agyHookRefusal("arguments") }, "prevention_unknown"],
  ["the text of a different hook", { rawOutput: `${DENIED}Not available.` }, "prevention_unknown"],
  ["a hook failure", { rawOutput: 'JSON hook "jsonhook__subswitch-deny-tools_PreToolUse_0_0" failed: command failed' }, "prevention_unknown"],
  ["a refusal with an item that is not text", { rawOutput: DENIED + agyHookRefusal("tool", BRIDGE_NAME),
    content: [{ type: "diff", path: "fixture", newText: "done" }] }, "prevention_unknown"],
  ["two different texts", { rawOutput: DENIED + agyHookRefusal("tool", BRIDGE_NAME), content: contentOf("done") }, "prevention_unknown"],
] as const) it(`reports ${result} for ${label}`, async () => {
  const r = rig();
  const { peer } = await begin(r);
  peer.ctx.onUpdate({ sessionUpdate: "tool_call", toolCallId: "x", name: "search_web", status: "in_progress" });
  peer.ctx.onUpdate({ sessionUpdate: "tool_call_update", toolCallId: "x", name: "search_web", status: "failed", ...output });
  await tick();
  assert.deepEqual(r.events, ["builtin_tool_blocked", result]);
});

it("reports prevention unknown when the refused call also completes", async () => {
  const r = rig();
  const { peer } = await begin(r);
  peer.ctx.onUpdate({ sessionUpdate: "tool_call", toolCallId: "x", status: "failed",
    rawOutput: "tool call denied by pre-tool hook: Subswitch refused this agy tool (bridge ssabcdefghijklmnop)." });
  peer.ctx.onUpdate({ sessionUpdate: "tool_call_update", toolCallId: "x", status: "completed" });
  await tick();
  assert.deepEqual(r.events, ["builtin_tool_blocked", "prevention_unknown"]);
});

it("stops on a non-bridge call after a clean prompt end", async () => {
  const r = rig();
  const { peer } = await begin(r);
  peer.end();
  await tick();
  peer.ctx.onUpdate({ sessionUpdate: "tool_call", toolCallId: "x", kind: "search_web" });
  assert.deepEqual(peer.operations, ["stop"]);
});

// Recorded on agy 1.5.21: 105, 200 and then 86 output tokens for the prompts of one process. The counts are per prompt.
it("records the usage of each prompt apart on the same process", async () => {
  const r = rig();
  const { peer, input } = await begin(r);
  peer.updateText("one");
  peer.end("end_turn", { inputTokens: 50, outputTokens: 11 });
  await tick();
  assert.ok(r.submit([...input, assistant("one"), user("next")]).admitted.ok);
  await tick();
  peer.end("end_turn", { inputTokens: 60, outputTokens: 13 });
  await tick();
  assert.deepEqual(r.usage, [
    { model: "neon", inputTokens: 50, outputTokens: 11, source: "acp", outcome: "end_turn" },
    { model: "neon", inputTokens: 60, outputTokens: 13, source: "acp", outcome: "end_turn" },
  ]);
});

it("records one estimated usage sample for an ACP prompt across a held reply", async () => {
  const r = rig();
  const h = await holdTwo(r);
  assert.deepEqual(r.usage, []);
  const next = r.submit([...h.input, assistant(h.res.uses), user(h.res.uses.map(({ id }) => result(id)))]);
  assert.ok(next.admitted.ok);
  h.peer.updateText("12345678");
  h.peer.end();
  await tick();
  assert.equal(r.usage.length, 1);
  assert.partialDeepStrictEqual(r.usage[0], { source: "estimate", outputTokens: 2, outcome: "end_turn" });
});

/** Hold one tool search. The history then needs only its result. */
const holdSearch = async (r: ReturnType<typeof rig>) => {
  const input = [user("find a tool")];
  const res = r.submit(input, { tools: CLIENT_TOOLS });
  assert.ok(res.admitted.ok);
  await tick();
  const peer = r.process();
  const search = peer.call({ name: "ToolSearch" });
  assert.ok(search.held.ok);
  r.advance(10);
  await tick();
  const id = res.uses[0]?.id;
  assert.ok(id);
  return { peer, search, id, history: [...input, assistant(res.uses)] };
};
const SMALLEST = { maxConversations: 1, maxLiveProcesses: 1, maxActivePrompts: 1 };

it("moves a held tool search to a new process with the full text, and keeps that process", async () => {
  const r = rig(SMALLEST);
  const h = await holdSearch(r);
  const found = [...h.history, user([searchResult(h.id, "WebFetch")])];
  const res = r.submit(found, { tools: FOUND_TOOLS });
  assert.ok(res.admitted.ok);
  assert.deepEqual(r.submit(found, { tools: FOUND_TOOLS }).admitted, err("conversation_busy"));
  await tick();
  await tick();
  assert.deepEqual([h.search.answers, h.peer.operations, r.processes.length], [[], ["stop"], 2]);
  const peer = r.process(1);
  assert.deepEqual(peer.prompts, [["The following JSON lines contain the conversation history in order.",
    '{"role":"user","type":"text","text":"find a tool"}',
    `{"role":"assistant","type":"tool_use","id":"${h.id}","name":"ToolSearch","input":{}}`,
    `{"role":"user","type":"tool_result","tool_use_id":"${h.id}","is_error":false,"content":[{"type":"text","text":"Tool found: WebFetch"}]}`].join("\n")]);
  assert.deepEqual(peer.ctx.permissionTools(), new Set(["Read", "ToolSearch", "WebFetch"]));

  const fetch = peer.call({ name: "WebFetch" });
  assert.ok(fetch.held.ok);
  r.advance(10);
  await tick();
  const fetched = [...found, assistant(res.uses), user([result(res.uses[0]?.id ?? "", "page")])];
  const last = r.submit(fetched, { tools: FOUND_TOOLS });
  assert.ok(last.admitted.ok);
  await tick();
  assert.equal(fetch.answers.length, 1);
  peer.updateText("done");
  peer.end();
  await tick();
  assert.deepEqual(last.ends, ["end_turn"]);
  assert.ok(r.submit([...fetched, assistant("done"), user("next")], { tools: FOUND_TOOLS }).admitted.ok);
  await tick();
  assert.deepEqual([peer.prompts.length, peer.prompts[1], r.processes.length], [2, "next", 2]);
});

it("ends the old process also if the new process after a tool search does not start", async () => {
  const order: string[] = [];
  const r = rig(SMALLEST, [], async (index) => {
    order.push(`start ${index}`);
    if (index === 1) throw new Error("no start");
  }, undefined, async (index) => { order.push(`stop ${index}`); });
  const h = await holdSearch(r);
  const found = [...h.history, user([searchResult(h.id, "WebFetch")])];
  const res = r.submit(found, { tools: FOUND_TOOLS });
  assert.ok(res.admitted.ok);
  await tick();
  await tick();
  assert.deepEqual(order, ["start 0", "stop 0", "start 1"]);
  assert.deepEqual([res.failures, h.peer.operations, h.search.answers], [["start_failed"], ["stop"], []]);
  assert.deepEqual(r.submit(found, { tools: FOUND_TOOLS }).admitted, err("result_not_used"));
  r.advance(AGY_FIXED_LIMITS.startRetryDelayMs);
  const fresh = r.submit([user("a new conversation")], { tools: FOUND_TOOLS });
  assert.ok(fresh.admitted.ok);
});

it("moves two held tool searches at the same time within the conversation cap", async () => {
  const release = deferred<void>();
  const r = rig({ maxConversations: 2, maxLiveProcesses: 2, maxActivePrompts: 2 }, [], undefined, undefined, () => release.promise);
  const hold = async (index: number) => {
    const input = [user(`find tool ${index}`)];
    const res = r.submit(input, { tools: CLIENT_TOOLS });
    assert.ok(res.admitted.ok);
    await tick();
    assert.ok(r.process(index).call({ name: "ToolSearch" }).held.ok);
    r.advance(10);
    await tick();
    return [...input, assistant(res.uses), user([searchResult(res.uses[0]?.id ?? "", "WebFetch")])];
  };
  const requests = [await hold(0), await hold(1)];
  assert.deepEqual(requests.map((messages) => r.submit(messages, { tools: FOUND_TOOLS }).admitted.ok), [true, true]);
  assert.equal(r.submit([user("one more")], { tools: FOUND_TOOLS }).admitted.ok, false);
  release.resolve();
  await tick();
  await tick();
  assert.deepEqual([r.processes.length, r.process(2).prompts.length, r.process(3).prompts.length], [4, 1, 1]);
});

it("stops the held process if the full text after a tool search is over the prompt cap", async () => {
  const r = rig({ ...SMALLEST, maxPromptBytes: 200 });
  const h = await holdSearch(r);
  assert.deepEqual(r.submit([...h.history, user([searchResult(h.id, "WebFetch")])], { tools: FOUND_TOOLS }).admitted, err("prompt_too_large"));
  await tick();
  assert.deepEqual([h.peer.operations, r.processes.length], [["cancel", "stop"], 1]);
  assert.ok(r.submit([user("next")], { tools: CLIENT_TOOLS }).admitted.ok);
});

for (const label of ["a client disconnect", "a shutdown"] as const) {
  it(`starts no new process after ${label} during the restart for a tool search`, async () => {
    const release = deferred<void>();
    const r = rig(SMALLEST, [], undefined, undefined, () => release.promise);
    const h = await holdSearch(r);
    const res = r.submit([...h.history, user([searchResult(h.id, "WebFetch")])], { tools: FOUND_TOOLS });
    assert.ok(res.admitted.ok);
    const closed = label === "a shutdown" ? r.manager.close() : res.disconnect();
    release.resolve();
    await closed;
    await tick();
    assert.deepEqual([h.peer.operations, h.search.answers, r.processes.length], [["stop"], [], 1]);
  });
}

it("moves an idle conversation to a new process if the list grows only at a later prompt", async () => {
  const r = rig(SMALLEST);
  const h = await holdSearch(r);
  const found = [...h.history, user([searchResult(h.id, "WebFetch")])];
  const res = r.submit(found, { tools: CLIENT_TOOLS });
  assert.ok(res.admitted.ok);
  await tick();
  assert.deepEqual(h.search.answers, [{ isError: false,
    content: [{ type: "text", text: "Tool not available: WebFetch. It is not in the tool list." }] }]);
  h.peer.updateText("found it");
  h.peer.end();
  await tick();
  const later = r.submit([...found, assistant("found it"), user("next")], { tools: FOUND_TOOLS });
  assert.ok(later.admitted.ok);
  await tick();
  await tick();
  assert.deepEqual([h.peer.prompts.length, h.peer.operations, r.processes.length], [1, ["stop"], 2]);
  assert.match(r.process(1).prompts[0] ?? "", /Tool found: WebFetch.*\n.*found it.*\n.*next/);
});

for (const [label, blocks, fields, code] of [
  ["a new tool that no search found", (id: string) => [searchResult(id, "WebFetch")], { tools: [...FOUND_TOOLS, clientTool("Other")] }, "tool_list_changed"],
  ["a removed tool", (id: string) => [searchResult(id, "WebFetch")], { tools: FOUND_TOOLS.slice(1) }, "tool_list_changed"],
  ["a changed system text", (id: string) => [searchResult(id, "WebFetch")], { system: "different" }, "system_text_changed"],
  ["an extra result", (id: string) => [searchResult(id, "WebFetch"), searchResult("toolu_other", "WebFetch")], {}, "tool_results_mismatch"],
  ["a missing result", () => [searchResult("toolu_other", "WebFetch")], {}, "tool_results_mismatch"],
] as const) {
  it(`starts no new process after a tool search with ${label}`, async () => {
    const r = rig();
    const h = await holdSearch(r);
    assert.deepEqual(r.submit([...h.history, user(blocks(h.id))], { tools: FOUND_TOOLS, ...fields }).admitted, err(code));
    await tick();
    assert.deepEqual([h.search.answers, h.peer.operations, r.processes.length], [[], ["cancel", "stop"], 1]);
  });
}
