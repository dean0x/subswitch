import assert from "node:assert/strict";
import { it } from "node:test";
import { createFakeHost, settle } from "../helpers/cursor-fake-host.js";
import { assistant, count, EDIT, engineRig, holdCalls, MINUTE_MS, READ, toolCall, toolResult, user } from "../helpers/cursor-session-rig.js";

const END = { kind: "run_end", outcome: "completed" };
const ids = (calls: readonly { readonly id: string }[]): string[] => calls.map(({ id }) => id);

it("gives serial calls as one tool message each, and closes the window of step 2 after 150 ms", async () => {
  const rig = engineRig();
  const { reply, history } = await holdCalls(rig, { kind: "text_delta", text: "I read." }, toolCall(1, 1, { path: "a" }));
  assert.deepEqual(reply.text, ["I read."]);
  assert.deepEqual(reply.calls.map(({ name, input }) => [name, input]), [["Read", { path: "a" }]]);
  assert.match(reply.calls[0]?.id ?? "", /^toolu_[0-9a-f]{32}$/u);

  const first = [user("start"), assistant([{ type: "text", text: "I read." }, ...reply.calls])];
  assert.equal(history.length, first.length);
  const next = await rig.submit([...first, user([toolResult(ids(reply.calls)[0] ?? "", "text of a", true)])]);
  assert.equal(next.submitted, "ok");
  const { call, result } = rig.child().last("answer");
  assert.deepEqual([call, result], [1, { content: [{ type: "text", text: "text of a" }], isError: true }]);

  await rig.emit(count(1, 100, 10), toolCall(2, 2, { path: "b" }, "Edit"));
  await rig.advance(149);
  assert.equal(next.calls.length, 0);
  await rig.advance(1);
  assert.deepEqual(next.calls.map(({ name, input }) => [name, input]), [["Edit", { path: "b" }]]);

  const last = await rig.submit([...first, user([toolResult(ids(reply.calls)[0] ?? "", "text of a", true)]),
    assistant(next.calls), user([toolResult(ids(next.calls)[0] ?? "")])]);
  await rig.emit(count(2, 200, 20), { kind: "text_delta", text: "Done." }, count(3, 230, 5), END);
  assert.deepEqual([last.text, last.ends, last.errors], [["Done."], ["end_turn"], []]);
  assert.deepEqual([rig.kinds("create"), rig.kinds("send"), rig.kinds("answer"), rig.kinds("cancel")], [1, 1, 2, 0]);
  assert.deepEqual(rig.records, [{ model: "grok", inputTokens: 530, outputTokens: 35, cacheReadTokens: 0, cacheWriteTokens: 0,
    source: "acp", outcome: "end_turn" }]);
});

it("gives parallel calls in one message and matches their results by id, and step 2 still closes after 150 ms", async () => {
  const rig = engineRig();
  const { reply, history } = await holdCalls(rig, toolCall(1, 1, { path: "a" }), toolCall(2, 1, { path: "b" }), toolCall(3, 1, {}, "Edit"));
  assert.equal(reply.calls.length, 3);
  const [a = "", b = "", c = ""] = ids(reply.calls);
  const next = await rig.submit([...history, user([toolResult(c, "C"), toolResult(a, "A"), toolResult(b, "B"),
    { type: "text", text: "More." }])]);
  assert.equal(next.submitted, "ok");
  const answers = rig.child().commands.flatMap((command) => command.kind === "answer"
    ? [[command.call, command.result.content.map(({ text }) => text).join("|")]] : []);
  assert.deepEqual(answers, [[1, "A"], [2, "B"], [3, "C|Additional user text follows:\nMore."]]);
  await rig.emit(toolCall(4, 2), toolCall(5, 2));
  await rig.advance(149);
  assert.equal(next.calls.length, 0);
  await rig.advance(1);
  assert.equal(next.calls.length, 2);
});

for (const answered of [false, true]) {
  it(`ends the run at a call of a finished step ${answered ? "after" : "before"} the answer`, async () => {
    const rig = engineRig();
    const { reply, history } = await holdCalls(rig, toolCall(1, 1));
    const next = answered ? await rig.submit([...history, user([toolResult(ids(reply.calls)[0] ?? "")])]) : undefined;
    await rig.emit(toolCall(2, 1));
    await rig.advance(150);
    assert.deepEqual(rig.reports, ["late_tool_call"]);
    if (next !== undefined) assert.deepEqual([next.errors, next.calls.length], [["late_tool_call"], 0]);
    // The host settles the late call with its fixed error at the cancel.
    assert.deepEqual([rig.kinds("answer"), rig.kinds("cancel"), rig.kinds("close")], [answered ? 1 : 0, 1, 1]);
    assert.equal(rig.records.length, 1);
  });
}

for (const windowOpen of [true, false]) {
  it(`keeps a call of a new step for the next reply when the window is ${windowOpen ? "open" : "closed"}`, async () => {
    const rig = engineRig();
    const { reply, history } = await holdCalls(rig, toolCall(1, 1), ...(windowOpen ? [toolCall(2, 2, { path: "next" })] : []));
    if (!windowOpen) await rig.emit(toolCall(2, 2, { path: "next" }));
    assert.deepEqual(reply.calls.map(({ input }) => input), [{}]);
    const next = await rig.submit([...history, user([toolResult(ids(reply.calls)[0] ?? "")])]);
    await rig.advance(150);
    assert.deepEqual(next.calls.map(({ input }) => input), [{ path: "next" }]);
    assert.deepEqual(rig.reports, []);
  });
}

it("releases waiting calls one step at a time, the lowest step first", async () => {
  const rig = engineRig();
  const { reply, history } = await holdCalls(rig, toolCall(1, 1), toolCall(2, 3, { step: 3 }), toolCall(3, 2, { step: 2 }), toolCall(4, 3, { step: 3 }));
  const second = await rig.submit([...history, user([toolResult(ids(reply.calls)[0] ?? "")])]);
  await rig.advance(150);
  assert.deepEqual(second.calls.map(({ input }) => input), [{ step: 2 }]);
  const third = await rig.submit([...history, user([toolResult(ids(reply.calls)[0] ?? "")]),
    assistant(second.calls), user([toolResult(ids(second.calls)[0] ?? "")])]);
  await rig.advance(150);
  assert.deepEqual(third.calls.map(({ input }) => input), [{ step: 3 }, { step: 3 }]);
});

it("cancels a run at a client close, records its counts and uses the chat again", async () => {
  const rig = engineRig();
  const first = await rig.submit([user("start")]);
  await rig.emit({ kind: "text_delta", text: "Partial" }, { kind: "hidden_usage", bytes: 40 });
  first.abort.abort();
  await settle();
  assert.deepEqual(rig.records, [{ model: "grok", inputTokens: 55, outputTokens: 10, cacheReadTokens: 40, cacheWriteTokens: 5,
    source: "acp", outcome: "cancelled" }]);
  const next = await rig.submit([user("start"), assistant("Partial"), user("again")]);
  assert.deepEqual([next.submitted, next.errors, next.counts[0]?.outputTokens], ["ok", [], 0]);
  assert.deepEqual([rig.kinds("create"), rig.kinds("send"), rig.kinds("cancel"), rig.kinds("close")], [1, 2, 1, 0]);
  assert.equal(rig.child().last("send").prompt, "again");
  await rig.emit({ kind: "text_delta", text: "Yes" }, END);
  assert.deepEqual([next.text, next.ends], [["Yes"], ["end_turn"]]);
});

it("waits for the end of a cancelled run before it is free, and uses counts that come before the end", async () => {
  const rig = engineRig({}, createFakeHost({ mute: ["cancel"] }));
  const first = await rig.submit([user("start")]);
  first.abort.abort();
  await settle();
  const cancel = rig.child().last("cancel");
  rig.child().reply(cancel, { kind: "ack" });
  await rig.emit(count(1, 50, 7, 20, 0));
  assert.deepEqual(rig.records, []);
  assert.equal((await rig.submit([user("start")])).submitted, "conversation_busy");
  await rig.emit({ kind: "run_end", outcome: "cancelled" });
  // No total came, and the stop can hide a last model call. So the record is an estimate.
  assert.deepEqual(rig.records, [{ model: "grok", inputTokens: 30, outputTokens: 7, cacheReadTokens: 20, cacheWriteTokens: 0,
    source: "estimate", outcome: "cancelled" }]);
});

it("moves a chat with 32 parallel calls at step 199 to a new run with the full history and its token total", async () => {
  const rig = engineRig({ maxConversationTokens: 10_000 });
  let { reply, history } = await holdCalls(rig, toolCall(1, 1));
  for (let step = 2; step <= 199; step++) {
    history = [...history, user([toolResult(ids(reply.calls)[0] ?? "")])];
    reply = await rig.submit(history);
    const calls = step < 199 ? [toolCall(step, step)] : Array.from({ length: 32 }, (_, i) => toolCall(step + i, step));
    await rig.emit(count(step - 1, 20, 5), ...calls);
    await rig.advance(150);
    history = [...history, assistant(reply.calls)];
  }
  assert.deepEqual([reply.calls.length, rig.kinds("create"), rig.kinds("send")], [32, 1, 1]);
  const answers = rig.kinds("answer");
  const moved = await rig.submit([...history, user(ids(reply.calls).map((id, i) => toolResult(id, `result ${i}.`)))]);
  assert.deepEqual([moved.submitted, moved.errors, rig.reports], ["ok", [], []]);
  assert.deepEqual([rig.kinds("create"), rig.kinds("send"), rig.kinds("answer"), rig.kinds("cancel")], [2, 2, answers, 1]);
  const { prompt } = rig.child().last("send");
  assert.ok(Array.from({ length: 32 }, (_, i) => `result ${i}.`).every((text) => prompt.includes(text)));
  // The fake host gives one total for the old run. It replaces the sum of 198 counts.
  assert.deepEqual(rig.records, [{ model: "grok", inputTokens: 55, outputTokens: 10, cacheReadTokens: 40, cacheWriteTokens: 5,
    source: "acp", outcome: "cancelled" }]);
  await rig.emit({ kind: "text_delta", text: "Done." }, END);
  assert.deepEqual(moved.ends, ["end_turn"]);
});

it("ends a held run at 30 minutes and starts a new chat with the full history", async () => {
  const rig = engineRig();
  const { reply, history } = await holdCalls(rig, toolCall(1, 1));
  await rig.advance(30 * MINUTE_MS - 151);
  assert.equal(rig.kinds("cancel"), 0);
  await rig.advance(151);
  assert.deepEqual([rig.kinds("cancel"), rig.kinds("close"), rig.reports], [1, 1, ["result_not_used"]]);
  assert.equal(rig.records.length, 1);
  const next = await rig.submit([...history, user([toolResult(ids(reply.calls)[0] ?? "", "late result")])]);
  assert.deepEqual([next.submitted, rig.kinds("create"), rig.kinds("answer")], ["ok", 2, 0]);
  assert.match(rig.child().last("send").prompt, /late result/u);
});

it("uses conversationIdleMs as the hold limit when it is shorter", async () => {
  const rig = engineRig({ conversationIdleMs: 10_000 });
  await holdCalls(rig, toolCall(1, 1));
  await rig.advance(9_849);
  assert.equal(rig.kinds("cancel"), 0);
  await rig.advance(1);
  assert.equal(rig.kinds("cancel"), 1);
});

it("ends a reply when hidden thinking reaches its output limit, and shows no text of it", async () => {
  const rig = engineRig();
  const reply = await rig.submit([user("start")], { max_tokens: 100 });
  await rig.emit({ kind: "hidden_usage", bytes: 396 });
  assert.deepEqual([reply.ends, reply.counts.at(-1)?.outputTokens], [[], 99]);
  await rig.emit({ kind: "hidden_usage", bytes: 4 });
  assert.deepEqual([reply.ends, reply.text, reply.counts.at(-1)?.outputTokens], [["max_tokens"], [], 100]);
  assert.equal(rig.kinds("cancel"), 1);
});

it("starts the hidden count at zero for each reply", async () => {
  const rig = engineRig();
  const first = await rig.submit([user("start")], { max_tokens: 100 });
  await rig.emit({ kind: "hidden_usage", bytes: 300 }, toolCall(1, 1));
  await rig.advance(150);
  assert.equal(first.counts.at(-1)?.outputTokens, 76);
  const next = await rig.submit([user("start"), assistant(first.calls), user([toolResult(ids(first.calls)[0] ?? "")])], { max_tokens: 100 });
  assert.equal(next.counts[0]?.outputTokens, 0);
  await rig.emit({ kind: "hidden_usage", bytes: 300 });
  assert.deepEqual([next.ends, next.counts.at(-1)?.outputTokens], [[], 75]);
});

it("shows the full context in each reply, cached tokens included", async () => {
  const rig = engineRig();
  const { reply, history } = await holdCalls(rig, toolCall(1, 1));
  const toolBytes = Buffer.byteLength(JSON.stringify([READ, EDIT].map(({ name, input_schema }) => ({ name, inputSchema: input_schema }))));
  const promptBytes = Buffer.byteLength(rig.child().last("send").prompt);
  assert.equal(reply.counts[0]?.inputTokens, Math.ceil(toolBytes / 4) + Math.ceil(promptBytes / 4));
  const next = await rig.submit([...history, user([toolResult(ids(reply.calls)[0] ?? "", "x".repeat(4_000))])]);
  const begin = next.counts[0]?.inputTokens ?? 0;
  assert.ok(begin > 1_000 && begin < 1_100);
  await rig.emit(count(1, 50_000, 100, 45_000, 1_000));
  const counted = next.counts.at(-1)?.inputTokens ?? 0;
  assert.ok(counted > 51_100 && counted < 51_150);
  await rig.emit({ kind: "text_delta", text: "Done." }, count(2, 51_200, 60, 50_000, 500), END);
  assert.deepEqual(next.counts.at(-1), { inputTokens: 51_260, outputTokens: 60, source: "acp" });
  assert.deepEqual(rig.records, [{ model: "grok", inputTokens: 4_700, outputTokens: 160, cacheReadTokens: 95_000, cacheWriteTokens: 1_500,
    source: "acp", outcome: "end_turn" }]);
});

for (const [code, expected] of [["provider_refusal", "provider_refused"], ["tool_event_timeout", "tool_event_timeout"],
  ["foreign_tool", "foreign_tool"], ["tool_call_lost", "tool_call_lost"], ["too_many_tool_calls", "too_many_tool_calls"]] as const) {
  it(`gives one closed code for the run fault ${code}`, async () => {
    const rig = engineRig();
    const reply = await rig.submit([user("start")]);
    await rig.emit({ kind: "run_fault", code });
    assert.deepEqual([reply.errors, rig.reports], [[expected], [expected]]);
    assert.deepEqual([rig.kinds("cancel"), rig.kinds("close"), rig.records.length], [0, 1, 1]);
  });
}

it("frees the slot when the run of a held call ends in the host", async () => {
  const rig = engineRig({ maxActivePrompts: 1 });
  const { reply, history } = await holdCalls(rig, toolCall(1, 1));
  await rig.emit({ kind: "run_fault", code: "tool_call_lost" });
  assert.deepEqual(rig.reports, ["tool_call_lost"]);
  const pending = rig.pending();
  const next = await rig.submit([...history, user([toolResult(ids(reply.calls)[0] ?? "")])]);
  assert.deepEqual([next.submitted, rig.kinds("answer"), rig.kinds("create")], ["ok", 0, 2]);
  assert.ok(pending <= 2, "only the two timers of the host remain");
});

it("settles all chats when the host stops", async () => {
  const rig = engineRig();
  const reply = await rig.submit([user("start")]);
  rig.child().close();
  await settle();
  assert.deepEqual([reply.errors, rig.pending()], [["host_stopped"], 0]);
});

it("cancels the oldest held run one time when a new chat needs its slot", async () => {
  const rig = engineRig({ maxActivePrompts: 1 });
  await holdCalls(rig, toolCall(1, 1), toolCall(2, 1), toolCall(3, 2));
  const next = await rig.submit([user("other")]);
  assert.deepEqual([next.submitted, next.errors, rig.kinds("cancel"), rig.kinds("close"), rig.kinds("send")], ["ok", [], 1, 1, 2]);
  await rig.emit({ kind: "text_delta", text: "ok" }, END);
  assert.deepEqual([next.ends, rig.records.length], [["end_turn"], 2]);
});

it("ends a held run one time at the shutdown", async () => {
  const rig = engineRig();
  await holdCalls(rig, toolCall(1, 1), toolCall(2, 2));
  await rig.engine.close();
  assert.deepEqual([rig.kinds("cancel"), rig.kinds("close"), rig.records.length], [1, 1, 1]);
});

it("refuses a prompt and an answer over the token limit of the chat, but not at the limit", async () => {
  const atLimit = engineRig({ maxConversationTokens: 70 });
  const first = await atLimit.submit([user("start")]);
  // Cache reads do not count: 100 input with 40 cache reads, and 10 output.
  await atLimit.emit({ kind: "text_delta", text: "One" }, { ...END, counts: { input: 100, output: 10, cacheRead: 40, cacheWrite: 5 } });
  assert.deepEqual(first.ends, ["end_turn"]);
  const history = [user("start"), assistant("One"), user("two")];
  const second = await atLimit.submit(history);
  assert.deepEqual([second.errors, atLimit.kinds("send")], [[], 2]);
  await atLimit.emit({ kind: "text_delta", text: "Two" }, { ...END, counts: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 } });
  const third = await atLimit.submit([...history, assistant("Two"), user("three")]);
  assert.deepEqual([third.errors, atLimit.kinds("send")], [["conversation_tokens_exceeded"], 2]);

  const answers = engineRig({ maxConversationTokens: 1_000 });
  const { reply, history: before } = await holdCalls(answers, count(1, 990, 10), toolCall(1, 2, { text: "x".repeat(40) }));
  const refused = await answers.submit([...before, user([toolResult(ids(reply.calls)[0] ?? "")])]);
  assert.deepEqual([refused.errors, answers.kinds("answer"), answers.kinds("cancel")], [["conversation_tokens_exceeded"], 0, 1]);
});

it("keeps the token total of a chat when a tool search adds a tool", async () => {
  const rig = engineRig({ maxConversationTokens: 70 });
  const found = { name: "mcp__found", input_schema: { type: "object" }, defer_loading: true };
  const search = { name: "ToolSearch", input_schema: { type: "object" } };
  const first = await rig.submit([user("start")], { tools: [search, found] });
  await rig.emit(toolCall(1, 1, {}, "ToolSearch"));
  await rig.advance(150);
  const [id = ""] = ids(first.calls);
  const next = await rig.submit([user("start"), assistant(first.calls),
    user([toolResult(id, [{ type: "tool_reference", tool_name: "mcp__found" }])])], { tools: [search, found] });
  assert.deepEqual([next.submitted, next.errors, rig.kinds("create")], ["ok", [], 2]);
  assert.deepEqual(rig.child().last("create").tools.map(({ name }) => name), ["ToolSearch", "mcp__found"]);
  // The old run used 70 tokens. The new run adds its prompt, so the next prompt is over the limit.
  await rig.emit({ kind: "text_delta", text: "One" }, { ...END, counts: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 } });
  assert.deepEqual(next.ends, ["end_turn"]);
  const last = await rig.submit([user("start"), assistant(first.calls),
    user([toolResult(id, [{ type: "tool_reference", tool_name: "mcp__found" }])]), assistant("One"), user("more")], { tools: [search, found] });
  assert.deepEqual(last.errors, ["conversation_tokens_exceeded"]);
});

it("logs one event with no text when the SDK shortens the history", async () => {
  const rig = engineRig();
  const reply = await rig.submit([user("start")]);
  await rig.emit({ kind: "summary_started" }, { kind: "text_delta", text: "ok" }, END);
  assert.deepEqual([rig.logs, reply.text, reply.ends], [[["info", "cursor_summary_started"]], ["ok"], ["end_turn"]]);
});
