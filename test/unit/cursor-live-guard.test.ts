import assert from "node:assert/strict";
import { it } from "node:test";
import { checkPrompt, checkText, createBudget, guardHost, type StopCode } from "../../e2e/gates/cursor-live-guard.js";
import { GROK_4_7, type Scenario } from "../../e2e/gates/cursor-live-scenarios.js";
import { ACP_TRAILING_TEXT_PREFACE, HISTORY_PREFACE } from "../../src/acp-history.js";
import type { CursorHost } from "../../src/cursor-host.js";
import type { CursorChatOptions } from "../../src/cursor-host-connection.js";
import type { CursorHostEvent, CursorHostRunEnd } from "../../src/cursor-host-run.js";
import { err, ok } from "../../src/result.js";

const rules = "Denied tool calls:\n- Bash(sample-only)";
const ask = "Give the two samples.";
const laterAsk = "Add the last word.";
const words = ["fixture-person", "sample.name"];
const scenario: Scenario = {
  id: "L1", work: "/fixture", model: GROK_4_7, flow: "later_text", allowed: ["Read"], tools: new Set(["Read"]), ruleText: rules, args: [], needed: ["Read"], ask, laterAsk, answer: [],
  results: (name, input) => name === "Read" && (input === "a" || input === "b") ? [`file ${input}`] : [],
};
const prompt = (...rows: object[]) => [HISTORY_PREFACE, ...rows.map((row) => JSON.stringify(row))].join("\n");
const text = (value: string, role = "user") => ({ type: "text", role, text: value });
const call = (id: number, input: unknown, name = "Read") => ({ type: "tool_use", id, name, input });
const result = (id: number, content: unknown, isError = false) => ({ type: "tool_result", tool_use_id: id, content, is_error: isError });
const item = (value: string) => ({ type: "text" as const, text: value });
const tool = (name: string, description = "Read a sample") => ({ name, description, inputSchema: { type: "object" } });
const LOW = { model: { id: "grok-4.7", params: [{ id: "reasoning_effort", value: "low" }] }, tools: [tool("Read")] };
const COUNTS = { input: 4, output: 2, cacheRead: 1, cacheWrite: 0 };
const complete = { kind: "run_end", outcome: "completed", counts: COUNTS } as const;
const usage = (step: number): CursorHostEvent => ({ kind: "usage", generation: 1, operationId: 1, event: step,
  chat: 1, modelStep: step, counts: COUNTS });
const liveCall = (id: number, input: string, name = "Read"): CursorHostEvent => ({ kind: "tool_call", generation: 1,
  operationId: 1, event: id, chat: 1, modelStep: 1, call: id, name, input: { path: input } });

function fixture(events: readonly CursorHostEvent[] = [], end: CursorHostRunEnd = complete, budget = createBudget(), overrides: Partial<CursorHost> = {}) {
  const seen = { create: 0, limits: [] as unknown[], answers: [] as number[], cancels: [] as number[], first: 0, stop: 0 };
  const nothing = async () => {};
  const ack = async () => ok(undefined);
  const inner: CursorHost = {
    create: async () => { seen.create++; return ok(1); }, check: ack, close: nothing, stop: nothing,
    signInState: async () => ok({ source: "env" }), modelList: async () => ok([]), login: async () => err("run_failed"),
    cancel: async (chat) => { seen.cancels.push(chat); },
    send: async (_chat, _prompt, limits) => {
      seen.limits.push(limits);
      let i = 0;
      return ok({ ended: Promise.resolve(end), next: async () => events[i++] ?? end });
    },
    answer: async (_chat, id) => { seen.answers.push(id); return ok(undefined); }, ...overrides,
  };
  const guard = guardHost({ inner, scenario: { ...scenario, results: (name, input) => scenario.results(name,
    typeof input === "object" && input !== null && "path" in input ? input.path : input) }, budget, words,
  onFirstSend: () => { seen.first++; }, onStop: () => { seen.stop++; } });
  const send = (value = prompt(text(ask))) => guard.host.send(1, value, { maxSteps: 256, maxOutputTokens: 1 });
  const open = async () => { const sent = await send(); assert.ok(sent.ok); return sent.value; };
  const answer = (id: number, content: string | ReturnType<typeof item>[], isError = false) =>
    guard.host.answer(1, id, { content: typeof content === "string" ? [item(content)] : content, isError });
  return { ...guard, send, open, answer, seen, budget };
}

async function stopped(s: ReturnType<typeof fixture>, code: StopCode) {
  assert.equal(s.facts().stopped, code);
  assert.equal(s.seen.stop, 1);
  const before = [s.seen.create, s.seen.limits.length, s.seen.answers.length];
  assert.deepEqual(await s.host.create(LOW), err("run_failed"));
  assert.deepEqual(await s.send(), err("run_failed"));
  assert.deepEqual(await s.answer(1, "file a"), err("run_failed"));
  assert.deepEqual([s.seen.create, s.seen.limits.length, s.seen.answers.length], before);
  assert.equal(s.facts().stopped, code);
  assert.equal(s.seen.stop, 1);
}

it("admits eight sends and does not admit the ninth", async () => {
  const s = fixture([usage(1)]);
  for (let i = 0; i < 8; i++) {
    const run = await s.open();
    await run.next();
    await run.next();
  }
  assert.deepEqual(await s.send(), err("run_failed"));
  await stopped(s, "send_cap");
  assert.equal(s.seen.limits.length, 8);
  assert.equal(s.seen.first, 1);
  assert.deepEqual(s.budget.totals(), { sends: 8, modelCallsReserved: 8, modelCallsCounted: 8 });
});

it("reserves at most twelve and at least four from forty model calls", async () => {
  const s = fixture();
  for (let i = 0; i < 4; i++) await s.open();
  assert.deepEqual(s.seen.limits, [12, 12, 12, 4].map((maxSteps) => ({ maxSteps, maxOutputTokens: 16_000 })));
  assert.deepEqual(await s.send(), err("run_failed"));
  await stopped(s, "model_call_cap");
  assert.deepEqual(s.budget.totals(), { sends: 4, modelCallsReserved: 40, modelCallsCounted: 0 });
  const nearly = createBudget({ sends: 8, modelCalls: 15 });
  assert.deepEqual(nearly.reserve(), ok(12));
  assert.deepEqual(nearly.reserve(), err("model_call_cap"));
});

for (const [name, events, end, reserved, counts] of [
  ["normal end with counts", [usage(1)], complete, 1, 1],
  ["normal end without final counts", [usage(1)], { kind: "run_end", outcome: "completed" }, 12, 1],
  ["normal end without usage updates", [], complete, 12, 0],
  ["cancelled end with counts", [usage(1)], { ...complete, outcome: "cancelled" }, 12, 1],
  ["fault with counts", [usage(1)], { kind: "run_fault", code: "provider_refusal", counts: COUNTS }, 12, 1],
] as const) {
  it(`settles the reservation once on ${name}`, async () => {
    const s = fixture(events, end);
    const run = await s.open();
    for (const _ of events) await run.next();
    assert.deepEqual(await run.next(), end);
    await run.next();
    assert.deepEqual(s.budget.totals(), { sends: 1, modelCallsReserved: reserved, modelCallsCounted: counts });
    if (end.kind === "run_fault") await stopped(s, "provider_refusal");
  });
}

it("stops if a run ends with more usage updates than its reservation", async () => {
  const s = fixture(Array.from({ length: 5 }, (_, i) => usage(i + 1)), complete, createBudget({ sends: 8, modelCalls: 4 }));
  const run = await s.open();
  for (let i = 0; i < 6; i++) await run.next();
  await stopped(s, "model_call_cap");
  assert.equal(s.facts().modelCalls, 5);
  assert.deepEqual(s.totals(), [COUNTS]);
});

for (const [name, value, code] of [
  ["home path", "/Users/sample-owner/test", "private_text"],
  ["Linux home path", "/home/sample-owner/test", "private_text"],
  ["private word", "Some FIXTURE-PERSON text", "private_text"],
  ["private word with punctuation", "This is sample.name.", "private_text"],
  ["e-mail", "sample@example.invalid", "private_text"],
  ["key form", ["sk", "abcdefghijklmnopqr"].join("-"), "private_text"],
  ["foreign rule", "Bash(example-only)", "rule_text"],
  ["rule heading", "Denied tool calls", "rule_text"],
] as const) {
  it(`refuses ${name} in a prompt before it reaches the SDK`, async () => {
    const s = fixture();
    assert.deepEqual(await s.send(prompt(text(ask), text(value, "system"))), err("run_failed"));
    await stopped(s, code);
    assert.equal(s.seen.limits.length, 0);
  });
}

it("permits the public address, the exact sample rules in both forms, and part of a private word", () => {
  for (const value of ["noreply@anthropic.com fixture-personal sampleXname", rules, JSON.stringify(rules)]) {
    assert.equal(checkText(value, words, rules), undefined);
  }
  assert.equal(checkText(`${rules}\nBash(other-sample)`, words, rules), "rule_text");
});

for (const [name, value, code] of [
  ["wrong preface", "plain prompt", "prompt_form"],
  ["invalid history row", `${prompt(text(ask))}\nnot json`, "prompt_form"],
  ["no exact user ask", prompt(text(ask, "system")), "prompt_form"],
  ["over the prompt byte limit", prompt(text(ask), text("é".repeat(128 * 1024))), "prompt_size"],
  ["foreign history tool", prompt(text(ask), call(1, "a", "Bash")), "tool_call"],
  ["wrong history argument", prompt(text(ask), call(1, "c")), "tool_call"],
  ["wrong history result", prompt(text(ask), call(1, "a"), result(1, "file b")), "tool_result"],
  ["unknown history ID", prompt(text(ask), call(1, "a"), result(2, "file a")), "tool_result"],
  ["history tool error", prompt(text(ask), call(1, "a"), result(1, "file a", true)), "tool_result"],
  ["extra history result text", prompt(text(ask), call(1, "a"), result(1, [item("file a"), item(ACP_TRAILING_TEXT_PREFACE)])), "tool_result"],
] as const) {
  it(`stops before a send for ${name}`, async () => {
    const s = fixture();
    assert.deepEqual(await s.send(value), err("run_failed"));
    await stopped(s, code);
    assert.equal(s.seen.limits.length, 0);
  });
}

for (const order of [[1, 2], [2, 1]]) {
  it(`accepts history and live results in order ${order.join(",")}`, async () => {
    const history = prompt(text(ask), call(1, "a"), call(2, "b"), ...order.map((id) => result(id, `file ${id === 1 ? "a" : "b"}`)), text(laterAsk));
    assert.equal(checkPrompt(history, scenario, words), undefined);
    const s = fixture([liveCall(1, "a"), liveCall(2, "b")]);
    assert.deepEqual(await s.host.create(LOW), ok(1));
    assert.equal((await s.send(history)).ok, true);
    const run = await s.open();
    for (let i = 0; i < 2; i++) assert.equal((await run.next()).kind, "tool_call");
    for (const id of order) assert.deepEqual(await s.answer(id, [item(`file ${id === 1 ? "a" : "b"}`), item(`${ACP_TRAILING_TEXT_PREFACE}${laterAsk}`)]), ok(undefined));
    assert.deepEqual(s.seen.answers, order);
    assert.equal(s.facts().laterText, "after_result");
    assert.deepEqual(s.facts().toolsUsed, ["Read"]);
  });
}

const invalidChats: readonly [string, CursorChatOptions, StopCode][] = [
  ["model ID", { ...LOW, model: { ...LOW.model, id: "other" } }, "model_changed"],
  ["effort", { ...LOW, model: { ...LOW.model, params: [{ id: "reasoning_effort", value: "high" }] } }, "model_changed"],
  ["tool name", { ...LOW, tools: [tool("Foreign")] }, "tool_list"],
  ["tool bytes", { ...LOW, tools: [tool("Read", "é".repeat(64 * 1024))] }, "tool_list"],
  ["private tool description", { ...LOW, tools: [tool("Read", "fixture-person")] }, "private_text"],
];
for (const [name, options, code] of invalidChats) {
  it(`refuses the chat for ${name} before it reaches the SDK`, async () => {
    const s = fixture();
    assert.deepEqual(await s.host.create(options), err("run_failed"));
    await stopped(s, code);
    assert.equal(s.seen.create, 0);
  });
}

for (const [name, event] of [["foreign tool", liveCall(1, "a", "Foreign")], ["wrong argument", liveCall(1, "c")]] as const) {
  it(`does not forward a live tool call with ${name}`, async () => {
    const s = fixture([event]);
    const run = await s.open();
    assert.deepEqual(await run.next(), { kind: "run_fault", code: "foreign_tool" });
    await stopped(s, "tool_call");
    assert.deepEqual(s.seen.cancels, [1]);
    assert.deepEqual(s.facts().toolsUsed, []);
  });
}

for (const [name, id, content, isError, code] of [
  ["unknown ID", 2, "file a", false, "tool_result"],
  ["wrong text", 1, "file b", false, "tool_result"],
  ["error flag", 1, "file a", true, "tool_result"],
  ["bad trailing form", 1, [item("file a"), item("extra")], false, "tool_result"],
  ["extra result block", 1, [item("file a"), item(""), item("extra")], false, "tool_result"],
  ["too many trailing bytes", 1, [item("file a"), item(`${ACP_TRAILING_TEXT_PREFACE}${"é".repeat(8 * 1024)}`)], false, "tool_result"],
  ["private trailing text", 1, [item("file a"), item(`${ACP_TRAILING_TEXT_PREFACE}fixture-person`)], false, "private_text"],
  ["foreign trailing rule", 1, [item("file a"), item(`${ACP_TRAILING_TEXT_PREFACE}Bash(other-fixture)`)], false, "rule_text"],
] as const) {
  it(`refuses a live tool result with ${name}`, async () => {
    const s = fixture([liveCall(1, "a")]);
    const run = await s.open();
    await run.next();
    assert.deepEqual(await s.answer(id, typeof content === "string" ? content : [...content], isError), err("run_failed"));
    await stopped(s, code);
    assert.deepEqual(s.seen.answers, []);
    assert.deepEqual(s.seen.cancels, [1]);
  });
}

for (const stage of ["create", "send", "answer"] as const) {
  it(`stops on a closed host fault from ${stage}`, async () => {
    const s = fixture([liveCall(1, "a")], complete, createBudget(), { [stage]: async () => err("signed_out") });
    if (stage === "create") assert.deepEqual(await s.host.create(LOW), err("run_failed"));
    else if (stage === "send") assert.deepEqual(await s.send(), err("run_failed"));
    else {
      const run = await s.open();
      await run.next();
      assert.deepEqual(await s.answer(1, "file a"), err("run_failed"));
    }
    await stopped(s, "signed_out");
  });
}
